import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { appointments } from "../drizzle/schema";
import { getDb } from "./db";
import {
  IMMEDIATE_FULFILLMENT_TIMEOUT_MS,
  handleCheckoutSessionCompleted,
  processFulfillmentBestEffort,
} from "./appointmentPaymentWebhook";
import { hasDeliveriesLeftInQueue } from "./appointmentFulfillment";

/**
 * State shown on /booking/confirmation after Stripe's redirect:
 * - "confirmed": the appointment is paid and confirmed with this session;
 * - "processing": paid at Stripe but not confirmed yet (confirmation failed
 *   for now, or the session is complete without funds yet);
 * - "attention": paid, but it could not be attached to the slot (hold
 *   released, other session): to be refunded or rescheduled ("à régulariser");
 * - "refunded": this payment was refunded and the booking cancelled, or
 *   never confirmed (RES-2);
 * - "refunded_after_appointment": this payment was refunded after the
 *   appointment, whose status (completed, no-show) was kept: nothing was
 *   cancelled (RES-2);
 * - "not_paid": this session was not paid;
 * - "unknown": no appointment for this reference and session.
 */
export type PublicPaymentState =
  | "confirmed"
  | "processing"
  | "attention"
  | "refunded"
  | "refunded_after_appointment"
  | "not_paid"
  | "unknown";

/**
 * What the confirmation page recalls once the appointment is confirmed, and
 * nothing more: start (exact UTC instant), duration and amount paid (RES-05).
 */
export type PublicConfirmedAppointment = {
  appointmentDate: string;
  durationMinutes: number;
  amountEur: number;
};

export type PublicPaymentStatus =
  | { state: "confirmed"; appointment: PublicConfirmedAppointment }
  | { state: Exclude<PublicPaymentState, "confirmed"> };

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/**
 * How long the page waits for the post-payment emails it starts (EXPL-01):
 * the owner notification, sent first, and the patient's confirmation go out
 * within it even when the webhook never comes, through one passing rate limit
 * of Resend as well (a new try after its retry-after). The invoice usually
 * follows just after, in the same processing; an email that would have to
 * wait past it goes back to the queue, and a job whose turn comes after it
 * does not start: both stay due for the webhook, the scheduled job,
 * « Renvoyer » or a later visit of this page (relaunchQueuedEmails, at most
 * once per appointment every relaunchEveryMs). Tests shorten them.
 */
export const paymentStatusPageFulfillment = {
  timeoutMs: 3_000,
  relaunchEveryMs: 30_000,
};

/** When this page last sent again the emails of each confirmed appointment, in this instance. */
const lastRelaunchAt = new Map<number, number>();

/**
 * Once the appointment is confirmed, the page sends again, within the same
 * short budget, the emails of this appointment left due in the queue (ABUS-03):
 * the confirmation or invoice that a spent budget held back then leave at the
 * patient's next visit, not only with the webhook, the scheduled run or
 * « Renvoyer ». Only emails due for longer than the webhook's own budget: the
 * page answers at once while a webhook is still sending them, and does not
 * process them beside it from another instance, where the pause between two
 * sends would not hold. Through the same claim as every other processing, and
 * at most once per appointment every relaunchEveryMs in this instance, so a
 * page reloaded in a loop does not hammer the email service.
 */
async function relaunchQueuedEmails(appointmentId: number) {
  const now = Date.now();
  const last = lastRelaunchAt.get(appointmentId);
  if (
    last !== undefined &&
    now - last < paymentStatusPageFulfillment.relaunchEveryMs
  )
    return;
  const leftInQueue = await hasDeliveriesLeftInQueue(
    appointmentId,
    IMMEDIATE_FULFILLMENT_TIMEOUT_MS,
    new Date(now)
  ).catch(error => {
    console.error(
      "[AppointmentFulfillment] Queued emails check from the payment status page failed",
      error instanceof Error ? error.name : "UnknownError"
    );
    return false;
  });
  if (!leftInQueue) return;
  lastRelaunchAt.set(appointmentId, now);
  if (lastRelaunchAt.size > 1_000) {
    lastRelaunchAt.forEach((at, id) => {
      if (now - at >= paymentStatusPageFulfillment.relaunchEveryMs)
        lastRelaunchAt.delete(id);
    });
  }
  await processFulfillmentBestEffort(
    appointmentId,
    paymentStatusPageFulfillment.timeoutMs
  );
}

async function readAppointment(db: Database, trackingId: string) {
  const [appointment] = await db
    .select({
      id: appointments.id,
      trackingId: appointments.trackingId,
      paymentStatus: appointments.paymentStatus,
      appointmentStatus: appointments.appointmentStatus,
      stripeSessionId: appointments.stripeSessionId,
      stripePaymentIntentId: appointments.stripePaymentIntentId,
      appointmentDate: appointments.appointmentDate,
      duration: appointments.duration,
      finalPrice: appointments.finalPrice,
    })
    .from(appointments)
    .where(eq(appointments.trackingId, trackingId))
    .limit(1);
  return appointment;
}

function confirmedStatus(
  appointment: Awaited<ReturnType<typeof readAppointment>>,
  sessionId: string
): PublicPaymentStatus | null {
  if (!appointment || appointment.stripeSessionId !== sessionId) return null;
  if (
    appointment.paymentStatus !== "completed" ||
    !["confirmed", "completed", "no_show"].includes(
      appointment.appointmentStatus
    )
  )
    return null;
  return {
    state: "confirmed",
    appointment: {
      appointmentDate: appointment.appointmentDate.toISOString(),
      durationMinutes: appointment.duration,
      amountEur: Number(appointment.finalPrice),
    },
  };
}

/**
 * Keyed by the tracking reference AND the Checkout session id from the
 * success URL: a session that does not belong to the appointment reveals
 * nothing. Stripe is only asked when the database is not yet conclusive.
 */
export async function getPublicPaymentState(
  stripe: () => Stripe,
  input: { trackingId: string; sessionId: string }
): Promise<PublicPaymentStatus> {
  const db = await getDb();
  if (!db) return { state: "unknown" };
  const appointment = await readAppointment(db, input.trackingId);
  if (!appointment) return { state: "unknown" };

  const ownSession = appointment.stripeSessionId === input.sessionId;
  const confirmed = confirmedStatus(appointment, input.sessionId);
  if (confirmed) {
    await relaunchQueuedEmails(appointment.id);
    return confirmed;
  }
  // RES-2: once refunded, a payment Stripe still calls "paid" is no longer
  // "to be settled": the page says so, as the refund email does, and calls
  // the booking cancelled only when it was not kept after the appointment.
  const refunded = appointment.paymentStatus === "refunded";
  const refundedState =
    appointment.appointmentStatus === "completed" ||
    appointment.appointmentStatus === "no_show"
      ? ("refunded_after_appointment" as const)
      : ("refunded" as const);
  if (refunded && ownSession) return { state: refundedState };

  let session: Stripe.Checkout.Session;
  try {
    session = await stripe().checkout.sessions.retrieve(input.sessionId);
  } catch {
    return { state: ownSession ? "processing" : "unknown" };
  }
  if (session.metadata?.trackingId !== appointment.trackingId)
    return { state: "unknown" };

  if (session.payment_status === "paid") {
    // The refunded payment of another session, traced on the appointment.
    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;
    if (
      refunded &&
      paymentIntentId &&
      paymentIntentId === appointment.stripePaymentIntentId
    )
      return { state: refundedState };
    const stillHeld =
      appointment.paymentStatus === "pending" &&
      appointment.appointmentStatus === "held" &&
      (ownSession || !appointment.stripeSessionId);
    if (!stillHeld) return { state: "attention" };
    // Stripe has just said this session is paid: confirm the slot now instead
    // of waiting for the webhook (EXPL-01). Same conditional update as the
    // webhook, so whichever comes first confirms, once, and the confirmation
    // and invoice go through the same idempotent queue, stored before the
    // emails are tried. The page waits for them a few seconds only, not the
    // webhook's 15: whatever is left goes on with the webhook or the scheduled job.
    try {
      const completion = await handleCheckoutSessionCompleted(session, {
        fulfillmentTimeoutMs: paymentStatusPageFulfillment.timeoutMs,
      });
      if (completion.outcome === "unconfirmable") return { state: "attention" };
    } catch (error) {
      console.error(
        "Confirmation from the payment status page failed; left to the webhook",
        error instanceof Error ? error.name : "UnknownError"
      );
      return { state: "processing" };
    }
    return (
      confirmedStatus(
        await readAppointment(db, input.trackingId),
        input.sessionId
      ) ?? { state: "processing" }
    );
  }
  // Completed without funds yet (delayed payment methods): still processing.
  if (session.status === "complete") return { state: "processing" };
  return { state: "not_paid" };
}
