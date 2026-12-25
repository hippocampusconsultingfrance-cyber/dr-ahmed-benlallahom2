import { DrizzleQueryError, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({ getDb: vi.fn() }));
const fulfillment = vi.hoisted(() => ({
  enqueueAppointmentFulfillment: vi.fn(async () => undefined),
  enqueueStripeRefundNotices: vi.fn(async () => undefined),
  processAppointmentFulfillmentNow: vi.fn(async () => ({
    processed: 2,
    results: [],
  })),
  closeUnsentAppointmentFulfillment: vi.fn(async () => 0),
}));
const owner = vi.hoisted(() => ({
  notifyOwner: vi.fn(
    async (
      _payload: { title: string; content: string },
      _options?: { idempotencyKey?: string }
    ) => true
  ),
}));
vi.mock("./db", () => ({ getDb: database.getDb }));
vi.mock("./appointmentFulfillment", () => fulfillment);
vi.mock("./_core/notification", () => owner);

import {
  buildUnconfirmablePaymentAlert,
  handleChargeRefunded,
  handleCheckoutSessionCompleted,
  processFulfillmentBestEffort,
} from "./appointmentPaymentWebhook";

const dialect = new PgDialect();

type Write = { values: Record<string, unknown>; where: SQL };

function fakeDatabase(reads: unknown[][], updateRowCounts: number[] = []) {
  const queue = [...reads];
  const rowCounts = [...updateRowCounts];
  const writes: Write[] = [];
  const db = {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({ limit: async () => queue.shift() ?? [] }),
      }),
    })),
    update: vi.fn(() => ({
      set: (values: Record<string, unknown>) => ({
        where: async (where: SQL) => {
          writes.push({ values, where });
          return { rowCount: rowCounts.length ? rowCounts.shift() : 1 };
        },
      }),
    })),
  };
  database.getDb.mockResolvedValue(db);
  return { db, writes };
}

function heldAppointment(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    trackingId: "APT-42",
    customerName: "Jeanne Martin",
    customerEmail: "jeanne@test.local",
    customerPhone: "+33 6 12 34 56 78",
    appointmentDate: new Date("2026-11-02T09:00:00.000Z"),
    finalPrice: "100.00",
    paymentStatus: "pending",
    appointmentStatus: "held",
    stripeSessionId: "cs_test_1",
    stripePaymentIntentId: null,
    ...overrides,
  };
}

function paidSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "cs_test_1",
    payment_status: "paid",
    amount_total: 10000,
    payment_intent: "pi_test_1",
    metadata: { trackingId: "APT-42" },
    ...overrides,
  };
}

const confirmingWrites = (writes: Write[]) =>
  writes.filter(write => write.values.paymentStatus === "completed");

beforeEach(() => vi.clearAllMocks());

describe("webhook Stripe checkout.session.completed", () => {
  it("accuse réception sans confirmer une session non payée", async () => {
    fakeDatabase([]);
    const result = await handleCheckoutSessionCompleted(
      paidSession({ payment_status: "unpaid" })
    );

    expect(result).toMatchObject({
      httpStatus: 200,
      outcome: "payment_not_paid",
    });
    expect(database.getDb).not.toHaveBeenCalled();
    expect(fulfillment.enqueueAppointmentFulfillment).not.toHaveBeenCalled();
  });

  it("rejette un événement sans référence de rendez-vous", async () => {
    const result = await handleCheckoutSessionCompleted(
      paidSession({ metadata: {} })
    );
    expect(result).toEqual({
      httpStatus: 400,
      body: { error: "Invalid webhook" },
      outcome: "missing_reference",
    });
  });

  it("confirme uniquement un créneau encore réservé et envoie immédiatement confirmation et facture", async () => {
    const { writes } = fakeDatabase([[heldAppointment()]], [1]);

    const startedAt = Date.now();
    const result = await handleCheckoutSessionCompleted(paidSession(), {
      fulfillmentTimeoutMs: 1_000,
    });

    expect(result).toMatchObject({ httpStatus: 200, outcome: "confirmed" });
    expect(writes).toHaveLength(1);
    expect(writes[0].values).toMatchObject({
      paymentStatus: "completed",
      appointmentStatus: "confirmed",
      stripePaymentIntentId: "pi_test_1",
      stripeSessionId: "cs_test_1",
    });
    const { sql, params } = dialect.sqlToQuery(writes[0].where);
    expect(sql).toContain('"payment_status" =');
    expect(sql).toContain('"appointment_status" =');
    expect(sql).toContain('"stripe_session_id" is null');
    expect(params).toEqual(
      expect.arrayContaining([42, "pending", "held", "cs_test_1"])
    );
    expect(fulfillment.enqueueAppointmentFulfillment).toHaveBeenCalledWith(42);
    // The jobs share the immediate budget (ABUS-03): it ends with the wait for them.
    expect(fulfillment.processAppointmentFulfillmentNow).toHaveBeenCalledWith(
      42,
      { deadlineAt: expect.any(Number) }
    );
    const [[, { deadlineAt }]] = fulfillment.processAppointmentFulfillmentNow
      .mock.calls as unknown as Array<[number, { deadlineAt: number }]>;
    expect(deadlineAt).toBeGreaterThanOrEqual(startedAt + 1_000);
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(owner.notifyOwner).not.toHaveBeenCalled();
  });

  it("ne reconfirme jamais un créneau libéré : trace le paiement et alerte le propriétaire", async () => {
    const released = heldAppointment({ appointmentStatus: "cancelled" });
    const { writes } = fakeDatabase([[released], [released]], [0, 1]);

    const result = await handleCheckoutSessionCompleted(paidSession());

    expect(result).toMatchObject({
      httpStatus: 200,
      outcome: "unconfirmable",
      body: { received: true, confirmed: false, manualReviewRequired: true },
    });
    expect(writes).toHaveLength(2);
    expect(writes[1].values).toEqual({ stripePaymentIntentId: "pi_test_1" });
    const { sql } = dialect.sqlToQuery(writes[1].where);
    expect(sql).toContain('"stripe_payment_intent_id" is null');
    expect(sql).toContain('"appointment_status" <>');
    expect(owner.notifyOwner).toHaveBeenCalledTimes(1);
    const alert = owner.notifyOwner.mock.calls[0]![0];
    expect(alert.title).toContain("non confirmable");
    expect(alert.title).toContain("APT-42");
    expect(alert.content).toContain(
      "Remboursement ou reprogrammation manuelle requis"
    );
    // MAIL-04: whom to call, and where the appointment is.
    expect(alert.content).toContain(
      "Patient : Jeanne Martin — jeanne@test.local — +33 6 12 34 56 78."
    );
    expect(alert.content).toContain(
      "Ouvrir le rendez-vous : https://drahmedbenlallahom.com/admin?tab=appointments&ref=APT-42"
    );
    expect(alert.content).toContain("pi_test_1");
    expect(fulfillment.enqueueAppointmentFulfillment).not.toHaveBeenCalled();
  });

  it("demande à Stripe de relivrer tant que l’alerte au propriétaire n’est pas partie, sans tracer le paiement", async () => {
    owner.notifyOwner.mockResolvedValueOnce(false);
    const released = heldAppointment({ appointmentStatus: "cancelled" });
    const { writes } = fakeDatabase([[released], [released]], [0]);

    const result = await handleCheckoutSessionCompleted(paidSession());

    expect(result).toMatchObject({
      httpStatus: 500,
      outcome: "unconfirmable",
      body: { received: false },
    });
    expect(owner.notifyOwner).toHaveBeenCalledTimes(1);
    // Seule la tentative de confirmation conditionnelle a écrit : aucun
    // stripePaymentIntentId ne vient transformer la relivraison en doublon muet.
    expect(writes).toHaveLength(1);
    expect(
      writes.some(
        write =>
          "stripePaymentIntentId" in write.values &&
          !("paymentStatus" in write.values)
      )
    ).toBe(false);
  });

  it("répond aussi 5xx pour un double paiement si l’alerte échoue", async () => {
    owner.notifyOwner.mockRejectedValueOnce(new Error("resend_down"));
    fakeDatabase([
      [
        heldAppointment({
          paymentStatus: "completed",
          appointmentStatus: "confirmed",
          stripeSessionId: "cs_first",
          stripePaymentIntentId: "pi_first",
        }),
      ],
    ]);

    const result = await handleCheckoutSessionCompleted(paidSession());

    expect(result).toMatchObject({ httpStatus: 500, outcome: "unconfirmable" });
  });

  it("ne confirme pas automatiquement une session différente de celle enregistrée", async () => {
    const { writes } = fakeDatabase([
      [heldAppointment({ stripeSessionId: "cs_other" })],
    ]);

    const result = await handleCheckoutSessionCompleted(paidSession());

    expect(result).toMatchObject({ httpStatus: 200, outcome: "unconfirmable" });
    expect(confirmingWrites(writes)).toHaveLength(0);
    expect(owner.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("ne correspond pas"),
      })
    );
    expect(fulfillment.enqueueAppointmentFulfillment).not.toHaveBeenCalled();
  });

  it("reste idempotent pour une nouvelle livraison du même paiement", async () => {
    const { writes } = fakeDatabase([
      [
        heldAppointment({
          paymentStatus: "completed",
          appointmentStatus: "confirmed",
          stripePaymentIntentId: "pi_test_1",
        }),
      ],
    ]);

    const result = await handleCheckoutSessionCompleted(paidSession());

    expect(result).toMatchObject({
      httpStatus: 200,
      outcome: "duplicate",
      body: { received: true, duplicate: true },
    });
    expect(writes).toHaveLength(0);
    expect(fulfillment.enqueueAppointmentFulfillment).toHaveBeenCalledWith(42);
    expect(owner.notifyOwner).not.toHaveBeenCalled();
  });

  it("signale un second paiement sur un rendez-vous déjà réglé par une autre session", async () => {
    fakeDatabase([
      [
        heldAppointment({
          paymentStatus: "completed",
          appointmentStatus: "confirmed",
          stripeSessionId: "cs_first",
          stripePaymentIntentId: "pi_first",
        }),
      ],
    ]);

    const result = await handleCheckoutSessionCompleted(paidSession());

    expect(result).toMatchObject({ httpStatus: 200, outcome: "unconfirmable" });
    expect(owner.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("double paiement"),
      })
    );
    expect(fulfillment.enqueueAppointmentFulfillment).not.toHaveBeenCalled();
  });

  it("traite une livraison concurrente qui a déjà confirmé le même paiement comme un doublon", async () => {
    fakeDatabase(
      [
        [heldAppointment()],
        [
          heldAppointment({
            paymentStatus: "completed",
            appointmentStatus: "confirmed",
          }),
        ],
      ],
      [0]
    );

    const result = await handleCheckoutSessionCompleted(paidSession());

    expect(result).toMatchObject({ httpStatus: 200, outcome: "duplicate" });
    expect(owner.notifyOwner).not.toHaveBeenCalled();
  });

  it("prévient le praticien qu’un paiement commencé avant le blocage confirme un créneau sur une date bloquée, une fois, et redemande l’évènement tant que l’alerte n’est pas partie (RES-3)", async () => {
    // Read the held slot, then the blocked day found for its Paris date.
    const { db } = fakeDatabase([[heldAppointment()], [{ id: 7 }]], [1]);
    await expect(
      handleCheckoutSessionCompleted(paidSession(), {
        fulfillmentTimeoutMs: 1_000,
      })
    ).resolves.toEqual({
      httpStatus: 200,
      body: { received: true },
      outcome: "confirmed",
    });
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(owner.notifyOwner).toHaveBeenCalledTimes(1);
    const [alert, options] = owner.notifyOwner.mock.calls[0]!;
    expect(alert.title).toBe("Rendez-vous payé sur une date bloquée (APT-42)");
    expect(alert.content.split("\n")).toEqual([
      "Le rendez-vous APT-42 du 2 novembre 2026 à 10:00 (heure de Paris) est payé et confirmé alors que cette date est bloquée : le patient avait retenu le créneau et commencé à payer avant le blocage, qui n’annule aucun rendez-vous.",
      "Si la consultation ne peut pas avoir lieu, contactez le patient, puis cliquez sur « Annuler (praticien) et rembourser » sur le rendez-vous (onglet « Réservations ») : il est remboursé intégralement et prévenu par email.",
      "Patient : Jeanne Martin — jeanne@test.local — +33 6 12 34 56 78.",
      "Ouvrir le rendez-vous : https://drahmedbenlallahom.com/admin?tab=appointments&ref=APT-42",
      "Référence : APT-42",
    ]);
    expect(options).toEqual({
      idempotencyKey: "appointment-confirmed-on-blocked-date-APT-42",
    });
    // Confirmation and invoice go out as for any payment.
    expect(fulfillment.enqueueAppointmentFulfillment).toHaveBeenCalledWith(42);

    // The alert does not leave: confirmed all the same, Stripe asked to redeliver…
    vi.clearAllMocks();
    owner.notifyOwner.mockResolvedValueOnce(false);
    fakeDatabase([[heldAppointment()], [{ id: 7 }]], [1]);
    await expect(
      handleCheckoutSessionCompleted(paidSession(), {
        fulfillmentTimeoutMs: 1_000,
      })
    ).resolves.toEqual({
      httpStatus: 500,
      body: { received: false },
      outcome: "confirmed",
    });
    expect(fulfillment.enqueueAppointmentFulfillment).toHaveBeenCalledWith(42);
    // … whose duplicate tries the alert again, with the same key.
    fakeDatabase([
      [
        heldAppointment({
          paymentStatus: "completed",
          appointmentStatus: "confirmed",
          stripePaymentIntentId: "pi_test_1",
        }),
      ],
      [{ id: 7 }],
    ]);
    await expect(
      handleCheckoutSessionCompleted(paidSession())
    ).resolves.toMatchObject({ httpStatus: 200, outcome: "duplicate" });
    expect(owner.notifyOwner).toHaveBeenCalledTimes(2);
    expect(owner.notifyOwner.mock.calls[1]![1]).toEqual({
      idempotencyKey: "appointment-confirmed-on-blocked-date-APT-42",
    });
  });

  it("conserve le contrôle du montant", async () => {
    const { writes } = fakeDatabase([[heldAppointment()]]);

    const result = await handleCheckoutSessionCompleted(
      paidSession({ amount_total: 100 })
    );

    expect(result).toEqual({
      httpStatus: 400,
      body: { error: "Invalid webhook" },
      outcome: "amount_mismatch",
    });
    expect(writes).toHaveLength(0);
  });

  it("répond à Stripe même si l’envoi immédiat échoue", async () => {
    fakeDatabase([[heldAppointment()]], [1]);
    fulfillment.processAppointmentFulfillmentNow.mockRejectedValueOnce(
      new Error("Database connection failed")
    );

    const result = await handleCheckoutSessionCompleted(paidSession(), {
      fulfillmentTimeoutMs: 1_000,
    });

    expect(result).toMatchObject({ httpStatus: 200, outcome: "confirmed" });
  });
});

describe("webhook Stripe charge.refunded (RES-06)", () => {
  const paidRow = () =>
    heldAppointment({
      paymentStatus: "completed",
      appointmentStatus: "confirmed",
      stripePaymentIntentId: "pi_test_1",
      slotKey: "2026-11-02T09:00:00.000Z",
      cancelledAt: null,
    });
  const fullRefund = {
    id: "ch_test_1",
    amount: 10000,
    amount_refunded: 10000,
    refunded: true,
    payment_intent: "pi_test_1",
  };

  it("ne modifie que la ligne encore payée avec ce paiement et ce statut", async () => {
    const { writes } = fakeDatabase([[paidRow()]], [1]);
    const result = await handleChargeRefunded(fullRefund);

    expect(result).toMatchObject({ httpStatus: 200, outcome: "refunded" });
    expect(writes[0].values).toMatchObject({
      paymentStatus: "refunded",
      appointmentStatus: "cancelled",
      slotKey: null,
      refundAmount: "100.00",
    });
    const { sql, params } = dialect.sqlToQuery(writes[0].where);
    expect(sql).toContain('"stripe_payment_intent_id" =');
    expect(params).toEqual(
      expect.arrayContaining([42, "pi_test_1", "completed", "confirmed"])
    );
    // Patient email and owner alert: queued, then attempted right away (RES-06).
    expect(fulfillment.enqueueStripeRefundNotices).toHaveBeenCalledWith(42);
    expect(fulfillment.processAppointmentFulfillmentNow).toHaveBeenCalledWith(
      42,
      { deadlineAt: expect.any(Number) }
    );
    expect(owner.notifyOwner).not.toHaveBeenCalled();
    // Post-payment emails still waiting for a retry are closed as not sent (EXPL-02).
    expect(fulfillment.closeUnsentAppointmentFulfillment).toHaveBeenCalledWith(
      42,
      expect.any(Date)
    );
  });

  it("répond 500 si les envois ne peuvent pas être mis en file : la relivraison les remet en file", async () => {
    fakeDatabase([[paidRow()]], [1]);
    fulfillment.enqueueStripeRefundNotices.mockRejectedValueOnce(
      new Error("Database connection failed")
    );

    await expect(handleChargeRefunded(fullRefund)).rejects.toThrow(
      "Database connection failed"
    );
  });

  it("corrige au total de la charge le montant d’un remboursement déjà enregistré pour le seul solde, sans rien renvoyer ni jamais le baisser (RES-1)", async () => {
    // Payé 150 €, geste de 50 € dans Stripe, puis « Annuler et rembourser » enregistré pour les 100 € restants.
    const dashboardRefunded = () => ({
      ...paidRow(),
      finalPrice: "150.00",
      paymentStatus: "refunded",
      appointmentStatus: "cancelled",
      slotKey: null,
      refundAmount: "100.00",
      cancellationReason:
        "Annulation / remboursement par le praticien : Indisponibilité du médecin",
    });
    const fullyRefunded = {
      ...fullRefund,
      amount: 15000,
      amount_refunded: 15000,
    };

    const { writes } = fakeDatabase([[dashboardRefunded()]], [1]);
    await expect(handleChargeRefunded(fullyRefunded)).resolves.toEqual({
      httpStatus: 200,
      body: { received: true, duplicate: true },
      outcome: "duplicate",
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].values).toEqual({
      refundAmount: "150.00",
      updatedAt: expect.any(Date),
    });
    const { sql, params } = dialect.sqlToQuery(writes[0].where);
    expect(sql).toContain('"refund_amount" =');
    expect(params).toEqual(
      expect.arrayContaining([42, "pi_test_1", "refunded", "100.00"])
    );
    // A dashboard refund sends its own patient email: nothing is queued here.
    expect(fulfillment.enqueueStripeRefundNotices).not.toHaveBeenCalled();
    expect(owner.notifyOwner).not.toHaveBeenCalled();

    // The same notification again, or an older one (the partial refund) coming last: no write.
    for (const amountRefunded of [15000, 5000]) {
      const replay = fakeDatabase([
        [{ ...dashboardRefunded(), refundAmount: "150.00" }],
      ]);
      await handleChargeRefunded({
        ...fullyRefunded,
        amount_refunded: amountRefunded,
        refunded: amountRefunded === 15000,
      });
      expect(replay.writes).toEqual([]);
    }

    // Changed meanwhile by a concurrent delivery: Stripe redelivers, which reads it again.
    fakeDatabase([[dashboardRefunded()]], [0]);
    await expect(handleChargeRefunded(fullyRefunded)).resolves.toEqual({
      httpStatus: 500,
      body: { received: false },
      outcome: "changed_concurrently",
    });
  });

  it("demande à Stripe de relivrer quand le rendez-vous a changé entre-temps sans être remboursé", async () => {
    owner.notifyOwner.mockClear();
    fakeDatabase(
      [[paidRow()], [{ ...paidRow(), appointmentStatus: "completed" }]],
      [0]
    );
    const result = await handleChargeRefunded(fullRefund);

    expect(result).toEqual({
      httpStatus: 500,
      body: { received: false },
      outcome: "changed_concurrently",
    });
    expect(owner.notifyOwner).not.toHaveBeenCalled();
    expect(
      fulfillment.closeUnsentAppointmentFulfillment
    ).not.toHaveBeenCalled();
  });
});

describe("envoi immédiat borné dans le temps", () => {
  it("rend la main après le délai sans attendre l’envoi", async () => {
    const outcome = await processFulfillmentBestEffort(
      1,
      5,
      () => new Promise(() => undefined)
    );
    expect(outcome).toEqual({ processed: 0, timedOut: true, failed: false });
  });

  it("n’émet pas de rejet non géré quand l’envoi échoue après le délai", async () => {
    const outcome = await processFulfillmentBestEffort(
      1,
      5,
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("late")), 20)
        )
    );
    expect(outcome.timedOut).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 40));
  });

  it("journalise l’échec de l’envoi immédiat sur une ligne JSON, avec le SQLSTATE et sans les paramètres de la requête (EXPL-11)", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const timeout = Object.assign(
      new Error("canceling statement due to statement timeout"),
      { code: "57014" }
    );
    const refused = new DrizzleQueryError(
      'update "appointment_fulfillment_jobs" set "last_error" = $1 where "appointment_fulfillment_jobs"."id" = $2',
      ["confirmation_email_rejected:patient.synthetic@example.test", 7],
      timeout
    );

    const outcome = await processFulfillmentBestEffort(1, 1_000, async () => {
      throw refused;
    });

    expect(outcome).toEqual({ processed: 0, timedOut: false, failed: true });
    expect(consoleError.mock.calls).toEqual([[expect.any(String)]]);
    expect(JSON.parse(consoleError.mock.calls[0]![0] as string)).toEqual({
      label:
        "[AppointmentFulfillment] Immediate processing failed; left for scheduled retry",
      name: "Error",
      code: "57014",
      message:
        'Failed query: update "appointment_fulfillment_jobs" set "last_error" = $1 where "appointment_fulfillment_jobs"."id" = $2',
      cause: "Error: canceling statement due to statement timeout",
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "patient.synthetic"
    );
    consoleError.mockRestore();
  });

  it("retourne le nombre de jobs traités quand l’envoi aboutit à temps", async () => {
    const outcome = await processFulfillmentBestEffort(1, 1_000, async () => ({
      processed: 2,
    }));
    expect(outcome).toEqual({ processed: 2, timedOut: false, failed: false });
  });
});

describe("alerte de paiement non confirmable", () => {
  it("rédige une alerte française exploitable avec la référence de suivi", () => {
    const alert = buildUnconfirmablePaymentAlert({
      trackingId: "APT-9",
      reason: "hold_released",
      amountCents: 12000,
      sessionId: "cs_9",
      paymentIntentId: "pi_9",
      paymentStatus: "pending",
      appointmentStatus: "cancelled",
      patient: {
        name: "Jeanne Martin",
        email: "jeanne@test.local",
        phone: "+33 6 12 34 56 78",
      },
    });
    expect(alert.title).toBe(
      "Paiement reçu pour un rendez-vous non confirmable (APT-9)"
    );
    expect(alert.content).toContain("120,00 €");
    expect(alert.content).toContain(
      "Remboursement ou reprogrammation manuelle requis"
    );
  });

  it("dit quoi, quand (heure de Paris), quoi faire et avec qui, avec le lien du rendez-vous et les identifiants Stripe à la fin (MAIL-04)", () => {
    const sessionId = `cs_live_${"a1B2c3D4".repeat(7)}`;
    const alert = buildUnconfirmablePaymentAlert({
      trackingId: "APT-9",
      reason: "hold_released",
      amountCents: 10000,
      sessionId,
      paymentIntentId: "pi_3Q9",
      paymentStatus: "pending",
      appointmentStatus: "cancelled",
      patient: {
        name: "Jeanne Martin",
        email: "jeanne@test.local",
        phone: "+33 6 12 34 56 78",
      },
      receivedAt: new Date("2026-11-12T14:05:00Z"),
    });
    expect(alert.content.split("\n")).toEqual([
      "Le 12 novembre 2026 à 15:05 (heure de Paris), Stripe a signalé un paiement de 100,00 € pour le rendez-vous APT-9, qui n’a pas pu être confirmé automatiquement : la réservation temporaire du créneau a expiré ou a été annulée avant la réception du paiement ; le créneau a pu être attribué à un autre patient.",
      "Remboursement ou reprogrammation manuelle requis : contactez le patient, puis, s’il faut le rembourser, cliquez sur « Rembourser ce paiement » sur le rendez-vous (onglet « Réservations »), ou sur « Rembourser un paiement non confirmé » dans ce même onglet avec la session Stripe ci-dessous, ou remboursez-le depuis Stripe.",
      "Patient : Jeanne Martin — jeanne@test.local — +33 6 12 34 56 78.",
      "Ouvrir le rendez-vous : https://drahmedbenlallahom.com/admin?tab=appointments&ref=APT-9",
      "État du rendez-vous : Annulé, en attente de paiement.",
      "Référence : APT-9",
      `Session Stripe : ${sessionId}`,
      "Paiement Stripe (PaymentIntent) : pi_3Q9",
    ]);
    expect(alert.content).not.toMatch(
      /onglet Rendez-vous|pending|cancelled|100\.00/
    );
  });

  it("dit d’un montant que Stripe n’a pas donné qu’il est inconnu, dans une phrase correcte (MAIL-04)", () => {
    const alert = buildUnconfirmablePaymentAlert({
      trackingId: "APT-9",
      reason: "hold_released",
      amountCents: null,
      sessionId: "cs_9",
      paymentIntentId: null,
      paymentStatus: "pending",
      appointmentStatus: "cancelled",
      patient: {
        name: "Jeanne Martin",
        email: "jeanne@test.local",
        phone: "+33 6 12 34 56 78",
      },
      receivedAt: new Date("2026-11-12T14:05:00Z"),
    });
    expect(alert.content.split("\n")[0]).toMatch(
      /^Le 12 novembre 2026 à 15:05 \(heure de Paris\), Stripe a signalé un paiement d’un montant inconnu pour le rendez-vous APT-9, qui n’a pas pu être confirmé automatiquement : /
    );
    expect(alert.content).not.toContain("paiement de inconnu");
    expect(alert.content).toContain(
      "Paiement Stripe (PaymentIntent) : non communiqué"
    );
  });
});
