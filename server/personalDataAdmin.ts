import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgSelect, PgTable } from "drizzle-orm/pg-core";
import {
  appointments,
  candidateAccounts,
  clientBriefs,
  contactMessages,
  cvApplications,
  gdprRequests,
  medicalQuestionAuditLogs,
  medicalQuestions,
  recruitmentEmailEvents,
} from "../drizzle/schema";
import { HIPPOCAMPUS_LEGAL } from "../shared/legalIdentity";
import { getDb } from "./db";
import { isUnconfirmedPaidAppointment } from "./appointmentAdminActions";
import { closeErasedPatientFulfillment } from "./appointmentFulfillment";
import { logSecurityEvent, securityEventInsert } from "./candidateSecurity";
import { postgresErrorCode } from "./languageColumns";
import {
  handOffSourceRef,
  handOffValue,
  prospectionHandOffInsert,
  PROSPECTION_SCHEMA_MISSING_LOG,
  sealForHandOff,
  type ProspectionHandOff,
} from "./prospectionAdmin/handoff";
import {
  anonymisedAppointmentFields,
  anonymisedClientBriefContactFields,
} from "./personalDataRetention";

/**
 * GDPR requests of a patient or a contact (RGPD-12): everything the site
 * keeps under one email address (whatever its case) in the patient and
 * contact tables, with the delivery events of the emails sent to it (OPS-2)
 * and the employer missions whose contact it is (client_briefs), its JSON
 * export (access, portability) and its erasure.
 * Recruitment data has its own complete erasure (recruitmentErasure.ts): only
 * the dossiers found are listed here. See docs/PROCEDURE_DEMANDES_RGPD.md.
 */
/** Rows listed per table on screen (the most recent); the export and the erasure cover them all. */
export const PERSONAL_DATA_SEARCH_LIMIT = 200;

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** One row more than the screen shows, to know whether the table has more; every row for the export. */
function upToLimit<T extends PgSelect>(query: T, limit: number | null) {
  return limit === null ? query : query.limit(limit + 1);
}

export function normalizePersonEmail(email: string) {
  return email.trim().toLowerCase();
}

function sameEmail(column: PgColumn, email: string) {
  return sql`lower(${column}) = ${normalizePersonEmail(email)}`;
}

/**
 * Resend's events of the emails outside a recruitment dossier
 * (application_id NULL): a patient's confirmation, invoice, reminder or
 * refund (OPS-2). Those of an application go with its dossier
 * (recruitmentErasure.ts).
 */
function outsideRecruitment() {
  return isNull(recruitmentEmailEvents.applicationId);
}

/** Subject of the email an event is about, read from the event Resend sent; null when it has none. */
function resendEventSubject(payload: string | null) {
  if (!payload) return null;
  try {
    const event = JSON.parse(payload) as { data?: { subject?: unknown } };
    return typeof event?.data?.subject === "string" ? event.data.subject : null;
  } catch {
    return null;
  }
}

async function requireDb(): Promise<Database> {
  const db = await getDb();
  if (!db) throw new Error("Database connection failed");
  return db;
}

/**
 * What the site keeps under one address. On screen (`limit`, by default),
 * each list stops at its PERSONAL_DATA_SEARCH_LIMIT most recent rows and
 * `totals` gives every table's full count; the export reads with `limit: null`,
 * every row. `erasableRows` is what « Effacer / anonymiser » would delete or
 * anonymise now: 0 once only kept data is left (GDPR requests, active upcoming
 * bookings, recruitment dossiers). A mission is listed with its contact and
 * its requirements, never with the candidates of its shortlist, who are
 * third parties.
 */
export async function findPersonalData(
  email: string,
  options: { limit?: number | null; now?: Date } = {}
) {
  const db = await requireDb();
  const limit =
    options.limit === undefined ? PERSONAL_DATA_SEARCH_LIMIT : options.limit;
  const now = options.now ?? new Date();
  const countRows = async (table: PgTable, column: PgColumn, also?: SQL) => {
    const [row] = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(table)
      .where(and(sameEmail(column, email), also));
    return Number(row?.count ?? 0);
  };
  /** The rows to show, and the table's total when they had to be cut. */
  const listed = async <T>(
    rows: T[],
    table: PgTable,
    column: PgColumn,
    also?: SQL
  ) =>
    limit !== null && rows.length > limit
      ? {
          rows: rows.slice(0, limit),
          total: await countRows(table, column, also),
        }
      : { rows, total: rows.length };

  const contacts = await listed(
    await upToLimit(
      db
        .select({
          id: contactMessages.id,
          trackingId: contactMessages.trackingId,
          name: contactMessages.name,
          email: contactMessages.email,
          phone: contactMessages.phone,
          message: contactMessages.message,
          gdprConsent: contactMessages.gdprConsent,
          read: contactMessages.read,
          createdAt: contactMessages.createdAt,
        })
        .from(contactMessages)
        .where(sameEmail(contactMessages.email, email))
        .orderBy(desc(contactMessages.createdAt))
        .$dynamic(),
      limit
    ),
    contactMessages,
    contactMessages.email
  );
  const questions = await listed(
    await upToLimit(
      db
        .select({
          id: medicalQuestions.id,
          trackingId: medicalQuestions.trackingId,
          firstName: medicalQuestions.firstName,
          lastName: medicalQuestions.lastName,
          email: medicalQuestions.email,
          phone: medicalQuestions.phone,
          question: medicalQuestions.question,
          language: medicalQuestions.language,
          privacyConsent: medicalQuestions.privacyConsent,
          publicationConsent: medicalQuestions.publicationConsent,
          status: medicalQuestions.status,
          adminResponse: medicalQuestions.adminResponse,
          publicQuestion: medicalQuestions.publicQuestion,
          publicResponse: medicalQuestions.publicResponse,
          responseSentAt: medicalQuestions.responseSentAt,
          publishedAt: medicalQuestions.publishedAt,
          createdAt: medicalQuestions.createdAt,
        })
        .from(medicalQuestions)
        .where(sameEmail(medicalQuestions.email, email))
        .orderBy(desc(medicalQuestions.createdAt))
        .$dynamic(),
      limit
    ),
    medicalQuestions,
    medicalQuestions.email
  );
  const requests = await listed(
    await upToLimit(
      db
        .select({
          id: gdprRequests.id,
          trackingId: gdprRequests.trackingId,
          name: gdprRequests.name,
          email: gdprRequests.email,
          phone: gdprRequests.phone,
          requestType: gdprRequests.requestType,
          description: gdprRequests.description,
          status: gdprRequests.status,
          notes: gdprRequests.notes,
          responseDate: gdprRequests.responseDate,
          createdAt: gdprRequests.createdAt,
        })
        .from(gdprRequests)
        .where(sameEmail(gdprRequests.email, email))
        .orderBy(desc(gdprRequests.createdAt))
        .$dynamic(),
      limit
    ),
    gdprRequests,
    gdprRequests.email
  );
  // Every booking's state, to count them and those the erasure would anonymise.
  const bookingStates = await db
    .select({
      appointmentDate: appointments.appointmentDate,
      appointmentStatus: appointments.appointmentStatus,
      paymentStatus: appointments.paymentStatus,
      stripePaymentIntentId: appointments.stripePaymentIntentId,
    })
    .from(appointments)
    .where(sameEmail(appointments.customerEmail, email));
  const bookingRows = await upToLimit(
    db
      .select({
        id: appointments.id,
        trackingId: appointments.trackingId,
        customerName: appointments.customerName,
        customerEmail: appointments.customerEmail,
        customerPhone: appointments.customerPhone,
        consultationType: appointments.consultationType,
        requestDetails: appointments.requestDetails,
        appointmentDate: appointments.appointmentDate,
        duration: appointments.duration,
        finalPrice: appointments.finalPrice,
        paymentStatus: appointments.paymentStatus,
        appointmentStatus: appointments.appointmentStatus,
        refundAmount: appointments.refundAmount,
        refundedAt: appointments.refundedAt,
        cancellationReason: appointments.cancellationReason,
        cancelledAt: appointments.cancelledAt,
        language: appointments.language,
        createdAt: appointments.createdAt,
      })
      .from(appointments)
      .where(sameEmail(appointments.customerEmail, email))
      .orderBy(desc(appointments.appointmentDate))
      .$dynamic(),
    limit
  );
  const bookings = limit === null ? bookingRows : bookingRows.slice(0, limit);
  const { findAppointmentInvoices } = await import("./invoiceNumbering");
  const invoices = await findAppointmentInvoices(
    bookings.map(booking => booking.id)
  ).catch(error => {
    console.error(
      "[PersonalData] Issued invoices could not be read",
      error instanceof Error ? error.name : "UnknownError"
    );
    return new Map<number, { invoiceNumber: string }>();
  });
  const applications = await listed(
    await upToLimit(
      db
        .select({
          id: cvApplications.id,
          trackingId: cvApplications.trackingId,
          createdAt: cvApplications.createdAt,
        })
        .from(cvApplications)
        .where(sameEmail(cvApplications.email, email))
        .orderBy(desc(cvApplications.createdAt))
        .$dynamic(),
      limit
    ),
    cvApplications,
    cvApplications.email
  );
  const emailEvents = await listed(
    await upToLimit(
      db
        .select({
          id: recruitmentEmailEvents.id,
          eventType: recruitmentEmailEvents.eventType,
          recipientEmail: recruitmentEmailEvents.recipientEmail,
          payload: recruitmentEmailEvents.payload,
          occurredAt: recruitmentEmailEvents.occurredAt,
        })
        .from(recruitmentEmailEvents)
        .where(
          and(
            sameEmail(recruitmentEmailEvents.recipientEmail, email),
            outsideRecruitment()
          )
        )
        .orderBy(desc(recruitmentEmailEvents.occurredAt))
        .$dynamic(),
      limit
    ),
    recruitmentEmailEvents,
    recruitmentEmailEvents.recipientEmail,
    outsideRecruitment()
  );
  const briefs = await listed(
    await upToLimit(
      db
        .select({
          id: clientBriefs.id,
          briefId: clientBriefs.briefId,
          organizationName: clientBriefs.organizationName,
          contactName: clientBriefs.contactName,
          email: clientBriefs.email,
          phone: clientBriefs.phone,
          targetEnvironment: clientBriefs.targetEnvironment,
          specialtyNeeded: clientBriefs.specialtyNeeded,
          country: clientBriefs.country,
          requiredCertifications: clientBriefs.requiredCertifications,
          requiredLanguages: clientBriefs.requiredLanguages,
          minimumYearsExperience: clientBriefs.minimumYearsExperience,
          availabilityNeeded: clientBriefs.availabilityNeeded,
          jobDescription: clientBriefs.jobDescription,
          timeline: clientBriefs.timeline,
          notes: clientBriefs.notes,
          status: clientBriefs.status,
          acknowledgedAt: clientBriefs.acknowledgedAt,
          shortlistSentAt: clientBriefs.shortlistSentAt,
          createdAt: clientBriefs.createdAt,
        })
        .from(clientBriefs)
        .where(sameEmail(clientBriefs.email, email))
        .orderBy(desc(clientBriefs.createdAt))
        .$dynamic(),
      limit
    ),
    clientBriefs,
    clientBriefs.email
  );
  // Candidate accounts store the address normalised (trimmed, lower case).
  const accounts = await db
    .select({
      id: candidateAccounts.id,
      linkedApplicationId: candidateAccounts.linkedApplicationId,
    })
    .from(candidateAccounts)
    .where(eq(candidateAccounts.email, normalizePersonEmail(email)));
  const erasableBookings = bookingStates.filter(
    booking => !isActiveUpcomingBooking(booking, now)
  ).length;

  return {
    email: normalizePersonEmail(email),
    contactMessages: contacts.rows,
    medicalQuestions: questions.rows,
    gdprRequests: requests.rows,
    appointments: bookings.map(booking => ({
      ...booking,
      invoiceNumber: invoices.get(booking.id)?.invoiceNumber ?? null,
    })),
    emailEvents: emailEvents.rows.map(event => ({
      ...event,
      subject: resendEventSubject(event.payload),
    })),
    clientBriefs: briefs.rows,
    recruitment: {
      applications: applications.rows,
      candidateAccountWithoutApplication:
        accounts.some(account => account.linkedApplicationId === null) &&
        applications.total === 0,
    },
    totals: {
      contactMessages: contacts.total,
      medicalQuestions: questions.total,
      gdprRequests: requests.total,
      appointments: bookingStates.length,
      emailEvents: emailEvents.total,
      clientBriefs: briefs.total,
      recruitmentApplications: applications.total,
    },
    erasableRows:
      contacts.total +
      questions.total +
      erasableBookings +
      emailEvents.total +
      briefs.total,
  };
}

export type PersonalData = Awaited<ReturnType<typeof findPersonalData>>;

/**
 * JSON given to the person (access, portability): their data, without
 * internal identifiers. Their missions go without their shortlist
 * (client_brief_candidates): the candidates are third parties.
 */
export function buildPersonalDataExport(
  data: PersonalData,
  generatedAt = new Date()
) {
  const withoutId = <T extends { id: number }>({ id: _id, ...row }: T) => row;
  return {
    generatedAt: generatedAt.toISOString(),
    controller: HIPPOCAMPUS_LEGAL.name,
    email: data.email,
    contactMessages: data.contactMessages.map(withoutId),
    medicalQuestions: data.medicalQuestions.map(withoutId),
    gdprRequests: data.gdprRequests.map(withoutId),
    appointments: data.appointments.map(withoutId),
    emailEvents: data.emailEvents.map(withoutId),
    clientBriefs: data.clientBriefs.map(withoutId),
    recruitmentApplications: data.recruitment.applications.map(withoutId),
  };
}

/** Every row of the address, however many: the screen's limit does not apply to the export. */
export async function exportPersonalData(input: {
  email: string;
  actorOpenId: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const data = await findPersonalData(input.email, { limit: null, now });
  await logSecurityEvent({
    actorKind: "admin",
    actorReference: input.actorOpenId,
    category: "admin_personal_data_exported",
    outcome: "allowed",
    metadata: {
      contactMessages: data.contactMessages.length,
      medicalQuestions: data.medicalQuestions.length,
      gdprRequests: data.gdprRequests.length,
      appointments: data.appointments.length,
      emailEvents: data.emailEvents.length,
      clientBriefs: data.clientBriefs.length,
      recruitmentApplications: data.recruitment.applications.length,
    },
  });
  return {
    filename: `donnees-personnelles-${now.toISOString().slice(0, 10)}.json`,
    content: JSON.stringify(buildPersonalDataExport(data, now), null, 2),
  };
}

type BookingToErase = Pick<
  typeof appointments.$inferSelect,
  | "appointmentDate"
  | "appointmentStatus"
  | "paymentStatus"
  | "stripePaymentIntentId"
>;

/**
 * A booking the erasure leaves for the administrator to settle first: still to
 * take place and confirmed, or held while its payment may still arrive (an
 * expired hold stays held until Stripe says it can no longer be paid, then it
 * is cancelled), or paid after its slot was released and awaiting its refund.
 * Any other booking, past, cancelled or abandoned, is anonymised.
 */
function isActiveUpcomingBooking(booking: BookingToErase, now: Date) {
  if (booking.appointmentDate.getTime() < now.getTime()) return false;
  return (
    booking.appointmentStatus === "confirmed" ||
    booking.appointmentStatus === "held" ||
    isUnconfirmedPaidAppointment(booking)
  );
}

/**
 * Erasure for one address: contact messages and medical questions (with
 * their journal) are deleted; past, cancelled and abandoned bookings are
 * reduced to the accounting record, like after 3 years (the invoice and its
 * stored PDF stay), and their patient emails not sent yet are dropped; the
 * delivery events of the emails sent to the address outside a recruitment
 * dossier are deleted (OPS-2), which would otherwise tie the booking
 * reference kept for the accounting back to the address; the employer
 * missions whose contact it is lose that contact (name, email, phone, notes)
 * and keep the rest, their shortlist included
 * (anonymisedClientBriefContactFields); active upcoming bookings
 * (isActiveUpcomingBooking) are left for the administrator to cancel or
 * refund first. GDPR requests are kept as the record of the
 * handling (1 year after closure), and recruitment dossiers are erased from
 * their own routine. The trace holds no personal data.
 *
 * An address that is the contact of an employer mission is also handed off,
 * sealed, to the prospection robot (design § 7.5.2, OD-3), in the same batch,
 * unless it is also a patient's (a medical question or any booking: never
 * handed off automatically, OD-24). The robot's setup never blocks the
 * erasure: without a committed public key nothing is sealed, and without the
 * prospection schema (42P01) the batch runs again without the hand-off.
 * The address is sealed in the form the robot fingerprints
 * (shared/prospection/normalize); one it would refuse is not handed off
 * (`not_applicable`: no prospect can hold it).
 * `handoffPublicKey` replaces the committed key in tests only.
 */
export async function erasePersonalData(input: {
  email: string;
  actorOpenId: string;
  now?: Date;
  handoffPublicKey?: string | null;
}) {
  const db = await requireDb();
  const now = input.now ?? new Date();
  const messageIds = (
    await db
      .select({ id: contactMessages.id })
      .from(contactMessages)
      .where(sameEmail(contactMessages.email, input.email))
  ).map(row => row.id);
  const questionIds = (
    await db
      .select({ id: medicalQuestions.id })
      .from(medicalQuestions)
      .where(sameEmail(medicalQuestions.email, input.email))
  ).map(row => row.id);
  const emailEventIds = (
    await db
      .select({ id: recruitmentEmailEvents.id })
      .from(recruitmentEmailEvents)
      .where(
        and(
          sameEmail(recruitmentEmailEvents.recipientEmail, input.email),
          outsideRecruitment()
        )
      )
  ).map(row => row.id);
  const briefs = await db
    .select({ id: clientBriefs.id, reference: clientBriefs.briefId })
    .from(clientBriefs)
    .where(sameEmail(clientBriefs.email, input.email));
  const briefIds = briefs.map(row => row.id);
  const bookings = await db
    .select({
      id: appointments.id,
      trackingId: appointments.trackingId,
      appointmentDate: appointments.appointmentDate,
      appointmentStatus: appointments.appointmentStatus,
      paymentStatus: appointments.paymentStatus,
      stripePaymentIntentId: appointments.stripePaymentIntentId,
    })
    .from(appointments)
    .where(sameEmail(appointments.customerEmail, input.email));
  const upcoming = bookings.filter(booking =>
    isActiveUpcomingBooking(booking, now)
  );
  const ended = bookings.filter(
    booking => !isActiveUpcomingBooking(booking, now)
  );
  const endedIds = ended.map(booking => booking.id);
  const [gdprRequestsKept] = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(gdprRequests)
    .where(sameEmail(gdprRequests.email, input.email));
  const applications = await db
    .select({ id: cvApplications.id, trackingId: cvApplications.trackingId })
    .from(cvApplications)
    .where(sameEmail(cvApplications.email, input.email));
  // The trace of the erasure and the rows found, deleted or anonymised, in
  // one batch, all or none (DATA-01): when the database refuses the trace,
  // nothing is erased, as the screen then says.
  const counts = {
    contactMessagesDeleted: messageIds.length,
    medicalQuestionsDeleted: questionIds.length,
    appointmentsAnonymised: endedIds.length,
    emailEventsDeleted: emailEventIds.length,
    clientBriefsAnonymised: briefIds.length,
  };
  // The sealed hand-off to the prospection robot, for an employer contact
  // only: a patient's address is never handed off automatically.
  let prospectionHandOff: ProspectionHandOff | null = null;
  let handOffInsert: ReturnType<typeof prospectionHandOffInsert> | null = null;
  if (briefIds.length > 0) {
    const patient = questionIds.length > 0 || bookings.length > 0;
    // The form the robot will fingerprint; null for an address it would refuse.
    const value = patient ? null : handOffValue("email", input.email);
    const sealed =
      value === null
        ? null
        : sealForHandOff("email", value, input.handoffPublicKey);
    if (sealed !== null) {
      handOffInsert = prospectionHandOffInsert(db, {
        sealed,
        scope: "email",
        reason: "erasure",
        origin: "site_erasure",
        sourceRef: handOffSourceRef(briefs[0]?.reference),
        requestedBy: `admin:${input.actorOpenId}`,
      });
      prospectionHandOff = "queued";
    } else
      prospectionHandOff = patient
        ? "patient_address_manual"
        : value === null
          ? "not_applicable"
          : "not_configured";
  }
  const erasure = (withHandOff: boolean) =>
    db.batch([
      securityEventInsert(db, {
        actorKind: "admin",
        actorReference: input.actorOpenId,
        category: "admin_personal_data_erased",
        outcome: "allowed",
        metadata: {
          ...counts,
          upcomingAppointmentsKept: upcoming.length,
          recruitmentApplicationsLeft: applications.length,
        },
      }),
      ...(messageIds.length
        ? [
            db
              .delete(contactMessages)
              .where(inArray(contactMessages.id, messageIds)),
          ]
        : []),
      ...(questionIds.length
        ? [
            db
              .delete(medicalQuestionAuditLogs)
              .where(
                inArray(medicalQuestionAuditLogs.medicalQuestionId, questionIds)
              ),
            db
              .delete(medicalQuestions)
              .where(inArray(medicalQuestions.id, questionIds)),
          ]
        : []),
      ...(endedIds.length
        ? [
            db
              .update(appointments)
              .set(anonymisedAppointmentFields(now))
              .where(inArray(appointments.id, endedIds)),
          ]
        : []),
      ...(emailEventIds.length
        ? [
            // Still outside a dossier: an event linked to an application since stays with it.
            db
              .delete(recruitmentEmailEvents)
              .where(
                and(
                  inArray(recruitmentEmailEvents.id, emailEventIds),
                  outsideRecruitment()
                )
              ),
          ]
        : []),
      ...(briefIds.length
        ? [
            // Before the missions lose their contact, in the same transaction.
            ...(withHandOff && handOffInsert ? [handOffInsert] : []),
            // The contact only: the mission and its shortlist stay. Still this
            // address's: a mission given another contact since keeps them.
            db
              .update(clientBriefs)
              .set(anonymisedClientBriefContactFields())
              .where(
                and(
                  inArray(clientBriefs.id, briefIds),
                  sameEmail(clientBriefs.email, input.email)
                )
              ),
          ]
        : []),
    ]);
  try {
    await erasure(true);
  } catch (error) {
    // The prospection schema not installed (undefined_table): the failed
    // batch wrote nothing; the erasure runs again without the hand-off.
    if (!handOffInsert || postgresErrorCode(error) !== "42P01") throw error;
    console.warn(PROSPECTION_SCHEMA_MISSING_LOG);
    await erasure(false);
    prospectionHandOff = "schema_missing";
  }
  // Their patient emails still waiting have no address left; the queue would skip them anyway.
  await closeErasedPatientFulfillment(endedIds, now).catch(error =>
    console.error(
      "[PersonalData] Pending patient emails could not be closed",
      error instanceof Error ? error.name : "UnknownError"
    )
  );
  return {
    ...counts,
    upcomingAppointments: upcoming.map(booking => booking.trackingId),
    gdprRequestsKept: Number(gdprRequestsKept?.count ?? 0),
    recruitmentApplications: applications.map(
      application => application.trackingId
    ),
    ...(prospectionHandOff === null ? {} : { prospectionHandOff }),
  };
}

/** Traces of the administrator's actions on a person's data, which hold row counts only. */
export const PERSONAL_DATA_TRACE_CATEGORIES: ReadonlySet<string> = new Set([
  "admin_personal_data_exported",
  "admin_personal_data_erased",
  "admin_contact_message_deleted",
  "admin_medical_question_deleted",
]);

/**
 * Row counts of such a trace, shown in the Security tab (who, when, how many
 * rows); null for any other event, whose metadata stays on the server.
 */
export function personalDataTraceCounts(
  category: string,
  metadata: string | null
): Record<string, number> | null {
  if (!PERSONAL_DATA_TRACE_CATEGORIES.has(category) || !metadata) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, number] =>
        Number.isSafeInteger(entry[1]) && entry[1] >= 0
    )
  );
}
