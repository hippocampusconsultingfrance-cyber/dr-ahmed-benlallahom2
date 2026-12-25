import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  appointmentFulfillmentJobs,
  appointmentInvoices,
  appointments,
  candidateAccounts,
  clientBriefCandidates,
  clientBriefs,
  contactMessages,
  cvApplications,
  gdprRequests,
  medicalQuestionAuditLogs,
  medicalQuestions,
  recruitmentCampaignRecipients,
  recruitmentEmailEvents,
  securityEvents,
} from "../drizzle/schema";
import { prospSuppressionInbox } from "../drizzle/prospectionSchema";
import { SEALED_ADDRESS_PATTERN } from "../shared/prospection/constants";
import { createMemoryPg, type MemoryPg } from "./testing/memoryPgProxy";
import type { TrpcContext } from "./_core/context";

// RGPD-12 — traiter dans l’administration la demande RGPD d’un patient ou d’un
// contact : suppression unitaire, refus motivé, recherche par email, export et
// effacement, chaque action étant tracée sans donnée personnelle.

const state = vi.hoisted(() => ({ memory: null as null | { db: unknown } }));

vi.mock("./db", () => ({ getDb: async () => state.memory?.db ?? null }));
vi.mock("./adminMfa", async importOriginal => ({
  ...(await importOriginal<typeof import("./adminMfa")>()),
  isAdminMfaVerified: vi.fn(async () => true),
}));
vi.mock("./_core/notification", () => ({
  notifyOwner: vi.fn(async () => true),
}));
// The in-memory database cannot run the invoice table check: invoices are read from its rows.
vi.mock("./invoiceNumbering", async importOriginal => ({
  ...(await importOriginal<typeof import("./invoiceNumbering")>()),
  findAppointmentInvoices: vi.fn(
    async (ids: number[]) =>
      new Map(
        state.memory
          ? (state.memory as MemoryPg)
              .rows(appointmentInvoices)
              .filter(row => ids.includes(row.appointment_id as number))
              .map(row => [
                row.appointment_id as number,
                { invoiceNumber: row.invoice_number as string },
              ])
          : []
      )
  ),
}));

import { appRouter } from "./routers";
import {
  erasePersonalData,
  PERSONAL_DATA_SEARCH_LIMIT,
} from "./personalDataAdmin";
import {
  generateHandoffKeyPair,
  openSealed,
  parseHandoffPrivateKey,
} from "./exclusionHandoff";
import {
  handOffValue,
  isPatientAddress,
  PATIENT_ADDRESS_NOTICE,
  sealForHandOff,
} from "./prospectionAdmin/handoff";
import { buildResendAppointmentTags } from "./resendWebhookCorrelation";
import { recordResendEmailEvent } from "./resendWebhookEvents";

const NOW = new Date();
const DAY = 24 * 60 * 60 * 1000;
let memory: MemoryPg;

function caller() {
  return appRouter.createCaller({
    user: { openId: "user_owner", role: "admin" } as TrpcContext["user"],
    mfaVerified: true,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {
      clearCookie: vi.fn(),
      cookie: vi.fn(),
    } as unknown as TrpcContext["res"],
  });
}

function seedPerson(email: string, name: string) {
  const [message] = memory.seed(contactMessages, [
    {
      tracking_id: `C-${name}`,
      name,
      email,
      phone: "+33600000000",
      message: `Message de ${name}`,
      createdAt: new Date(NOW.getTime() - 30 * DAY),
    },
  ]);
  const [question] = memory.seed(medicalQuestions, [
    {
      tracking_id: `QMED-${name}`,
      first_name: name,
      last_name: "Test",
      email,
      phone: "+33611111111",
      question: `Question santé de ${name} avant mon opération`,
      status: "answered",
      admin_response: "Information générale.",
    },
  ]);
  memory.seed(medicalQuestionAuditLogs, [
    { medical_question_id: question!.id, action: "submitted" },
  ]);
  const [past, upcoming] = memory.seed(appointments, [
    {
      tracking_id: `APTPAST-${name}`.slice(0, 20),
      customer_name: name,
      customer_email: email,
      customer_phone: "+33622222222",
      request_details: "Motif médical",
      appointment_date: new Date(NOW.getTime() - 40 * DAY),
      base_price: "100.00",
      final_price: "100.00",
      payment_status: "completed",
      appointment_status: "completed",
    },
    {
      tracking_id: `APTNEXT-${name}`.slice(0, 20),
      customer_name: name,
      customer_email: email,
      customer_phone: "+33622222222",
      request_details: "Motif médical",
      appointment_date: new Date(NOW.getTime() + 10 * DAY),
      base_price: "100.00",
      final_price: "100.00",
      payment_status: "completed",
      appointment_status: "confirmed",
    },
  ]);
  memory.seed(appointmentInvoices, [
    {
      appointment_id: past!.id,
      invoice_series: "FAC-2026",
      invoice_sequence: past!.id,
      invoice_number: `FAC-2026-00000${past!.id}`,
      issued_at: new Date(NOW.getTime() - 41 * DAY),
      paid_at: new Date(NOW.getTime() - 41 * DAY),
    },
  ]);
  const [request] = memory.seed(gdprRequests, [
    {
      tracking_id: `G-${name}`,
      name,
      email,
      request_type: "deletion",
      description: "Merci d’effacer mes données.",
    },
  ]);
  return {
    message: message!,
    question: question!,
    past: past!,
    upcoming: upcoming!,
    request: request!,
  };
}

let briefsSeeded = 0;
/** An employer mission (client_briefs) sent with the employer form, by the contact at `email`. */
function seedBrief(extra: Record<string, unknown> = {}) {
  briefsSeeded += 1;
  return memory.seed(clientBriefs, [
    {
      brief_id: `BRIEF-RGPD${String(briefsSeeded).padStart(8, "0")}`,
      organization_name: "Clinique du Golfe",
      contact_name: "Claire Moreau",
      email: "rh.golfe@test.local",
      phone: "+971500000000",
      target_environment: "Clinique privée",
      specialty_needed: "Anesthésie-réanimation",
      country: "Émirats arabes unis",
      required_certifications: "BLS, ACLS",
      timeline: "Sous 3 mois",
      notes: "Rappeler Claire Moreau le matin.",
      ...extra,
    },
  ])[0]!;
}

beforeEach(() => {
  memory = createMemoryPg([
    appointmentFulfillmentJobs,
    appointmentInvoices,
    appointments,
    candidateAccounts,
    clientBriefCandidates,
    clientBriefs,
    contactMessages,
    cvApplications,
    gdprRequests,
    medicalQuestionAuditLogs,
    medicalQuestions,
    recruitmentCampaignRecipients,
    recruitmentEmailEvents,
    securityEvents,
  ]);
  state.memory = memory;
});

/** No trace may hold the person's address, name or message. */
function expectTracesWithoutPersonalData(...forbidden: string[]) {
  for (const event of memory.rows(securityEvents)) {
    const text = JSON.stringify(event).toLowerCase();
    for (const value of forbidden)
      expect(text).not.toContain(value.toLowerCase());
  }
}

describe("RGPD-12 — suppression d’un message et d’une question santé", () => {
  it("supprime un message de contact et trace l’action sans donnée personnelle", async () => {
    const jeanne = seedPerson("jeanne@test.local", "Jeanne");
    const paul = seedPerson("paul@test.local", "Paul");

    await expect(
      caller().admin.contacts.delete({ id: jeanne.message.id as number })
    ).resolves.toEqual({ success: true });
    expect(memory.rows(contactMessages).map(row => row.id)).toEqual([
      paul.message.id,
    ]);
    expect(memory.rows(securityEvents)).toEqual([
      expect.objectContaining({
        security_event_actor_kind: "admin",
        actor_reference: "user_owner",
        category: "admin_contact_message_deleted",
        security_event_outcome: "allowed",
      }),
    ]);
    expectTracesWithoutPersonalData("jeanne", "Message de");
    await expect(
      caller().admin.contacts.delete({ id: jeanne.message.id as number })
    ).rejects.toThrow("Message introuvable");
  });

  it("supprime une question santé avec son journal, et trace l’action sans donnée personnelle", async () => {
    const jeanne = seedPerson("jeanne@test.local", "Jeanne");
    const paul = seedPerson("paul@test.local", "Paul");

    await caller().medicalQuestions.admin.delete({
      id: jeanne.question.id as number,
    });
    expect(memory.rows(medicalQuestions).map(row => row.id)).toEqual([
      paul.question.id,
    ]);
    expect(
      memory.rows(medicalQuestionAuditLogs).map(row => row.medical_question_id)
    ).toEqual([paul.question.id]);
    expect(memory.rows(securityEvents)).toEqual([
      expect.objectContaining({
        actor_reference: "user_owner",
        category: "admin_medical_question_deleted",
      }),
    ]);
    expectTracesWithoutPersonalData("jeanne", "Question santé");
  });
});

describe("RGPD-12 — refus motivé et date de réponse", () => {
  it("refuse un refus sans motif, puis enregistre le motif et la date de réponse", async () => {
    const { request } = seedPerson("jeanne@test.local", "Jeanne");
    const gdpr = caller().admin.gdprRequests;

    await expect(
      gdpr.updateStatus({ id: request.id as number, status: "rejected" })
    ).rejects.toThrow("Indiquez le motif du refus");
    await expect(
      gdpr.updateStatus({
        id: request.id as number,
        status: "rejected",
        notes: "   ",
      })
    ).rejects.toThrow("Indiquez le motif du refus");
    expect(memory.rows(gdprRequests)[0]).toMatchObject({
      status: "pending",
      notes: null,
      response_date: null,
    });

    await gdpr.updateStatus({
      id: request.id as number,
      status: "rejected",
      notes: "Identité non vérifiable malgré notre demande du 2 novembre.",
    });
    expect(memory.rows(gdprRequests)[0]).toMatchObject({
      status: "rejected",
      notes: "Identité non vérifiable malgré notre demande du 2 novembre.",
    });
    expect(memory.rows(gdprRequests)[0]!.response_date).not.toBeNull();
  });

  it("garde la note d’une demande traitée et date la réponse", async () => {
    const { request } = seedPerson("jeanne@test.local", "Jeanne");
    await caller().admin.gdprRequests.updateStatus({
      id: request.id as number,
      status: "in_progress",
      notes: "Export envoyé le 3 novembre.",
    });
    expect(memory.rows(gdprRequests)[0]).toMatchObject({
      status: "in_progress",
      notes: "Export envoyé le 3 novembre.",
      response_date: null,
    });
    await caller().admin.gdprRequests.updateStatus({
      id: request.id as number,
      status: "completed",
    });
    expect(memory.rows(gdprRequests)[0]).toMatchObject({
      status: "completed",
      notes: "Export envoyé le 3 novembre.",
    });
    expect(memory.rows(gdprRequests)[0]!.response_date).not.toBeNull();
  });

  it("efface une note enregistrée par erreur quand elle est vidée", async () => {
    const { request } = seedPerson("jeanne@test.local", "Jeanne");
    const gdpr = caller().admin.gdprRequests;
    await gdpr.updateStatus({
      id: request.id as number,
      status: "in_progress",
      notes: "Note saisie sur la mauvaise demande : Paul Durand.",
    });
    await gdpr.updateStatus({
      id: request.id as number,
      status: "in_progress",
      notes: "",
    });
    expect(memory.rows(gdprRequests)[0]).toMatchObject({
      status: "in_progress",
      notes: null,
    });
    // Refusing still needs a reason.
    await expect(
      gdpr.updateStatus({
        id: request.id as number,
        status: "rejected",
        notes: "",
      })
    ).rejects.toThrow("Indiquez le motif du refus");
  });
});

describe("RGPD-12 — rechercher une personne par email", () => {
  it("liste ses données dans toutes les tables, quelle que soit la casse, sans celles des autres", async () => {
    const jeanne = seedPerson("Jeanne.Martin@Test.local", "Jeanne");
    seedPerson("paul@test.local", "Paul");
    memory.seed(cvApplications, [
      {
        tracking_id: "CVJEANNE0001",
        first_name: "Jeanne",
        last_name: "Martin",
        email: "jeanne.martin@test.local",
        specialty: "Anesthésie",
        target_countries: "[]",
        cv_file_key: "recruitment/cv/x.pdf",
        cv_original_name: "cv.pdf",
        cv_mime_type: "application/pdf",
        cv_size_bytes: 1000,
      },
    ]);

    const found = await caller().admin.personalData.find({
      email: "  JEANNE.martin@test.LOCAL ",
    });
    expect(found.email).toBe("jeanne.martin@test.local");
    expect(found.contactMessages.map(row => row.trackingId)).toEqual([
      "C-Jeanne",
    ]);
    expect(found.medicalQuestions.map(row => row.trackingId)).toEqual([
      "QMED-Jeanne",
    ]);
    expect(found.gdprRequests.map(row => row.trackingId)).toEqual(["G-Jeanne"]);
    expect(
      found.appointments.map(row => [row.trackingId, row.invoiceNumber])
    ).toEqual([
      [jeanne.upcoming.tracking_id, null],
      [jeanne.past.tracking_id, `FAC-2026-00000${jeanne.past.id}`],
    ]);
    expect(found.recruitment).toEqual({
      applications: [expect.objectContaining({ trackingId: "CVJEANNE0001" })],
      candidateAccountWithoutApplication: false,
    });
  });

  it("signale un espace candidat ouvert sans candidature", async () => {
    memory.seed(candidateAccounts, [
      { email: "solo@test.local", password_hash: "x".repeat(60) },
    ]);
    const found = await caller().admin.personalData.find({
      email: "Solo@test.local",
    });
    expect(found.recruitment).toEqual({
      applications: [],
      candidateAccountWithoutApplication: true,
    });
  });

  it("exporte ses données en JSON, sans identifiant interne, et trace l’export sans donnée personnelle", async () => {
    seedPerson("jeanne@test.local", "Jeanne");
    seedPerson("paul@test.local", "Paul");

    const exported = await caller().admin.personalData.export({
      email: "JEANNE@test.local",
    });
    expect(exported.filename).toMatch(
      /^donnees-personnelles-\d{4}-\d{2}-\d{2}\.json$/
    );
    const content = JSON.parse(exported.content);
    expect(content).toMatchObject({
      controller: "Hippocampus Consulting SARL",
      email: "jeanne@test.local",
    });
    expect(content.contactMessages).toEqual([
      expect.objectContaining({
        trackingId: "C-Jeanne",
        message: "Message de Jeanne",
        email: "jeanne@test.local",
      }),
    ]);
    expect(content.medicalQuestions).toEqual([
      expect.objectContaining({
        question: "Question santé de Jeanne avant mon opération",
        adminResponse: "Information générale.",
      }),
    ]);
    expect(content.appointments).toHaveLength(2);
    expect(content.appointments[0]).toMatchObject({
      language: "fr",
      cancellationReason: null,
    });
    expect(content.contactMessages[0]).toMatchObject({ read: 0 });
    expect(content.gdprRequests[0]).toHaveProperty("notes", null);
    expect(exported.content).not.toContain("Paul");
    expect(content.contactMessages[0]).not.toHaveProperty("id");
    expect(memory.rows(securityEvents)).toEqual([
      expect.objectContaining({
        actor_reference: "user_owner",
        category: "admin_personal_data_exported",
      }),
    ]);
    expectTracesWithoutPersonalData("jeanne");
  });
});

describe("RGPD-12 — au-delà des lignes affichées", () => {
  it("liste les plus récents avec le total de chaque table, et exporte toutes les lignes", async () => {
    seedPerson("jeanne@test.local", "Jeanne");
    const extra = PERSONAL_DATA_SEARCH_LIMIT + 4;
    memory.seed(
      contactMessages,
      Array.from({ length: extra }, (_, index) => ({
        tracking_id: `C-JEANNE-${index}`,
        name: "Jeanne",
        email: index % 2 ? "JEANNE@test.local" : "jeanne@test.local",
        phone: null,
        message: `Relance ${index}`,
        createdAt: new Date(NOW.getTime() - (index + 1) * 60_000),
      }))
    );

    const found = await caller().admin.personalData.find({
      email: "jeanne@test.local",
    });
    expect(found.contactMessages).toHaveLength(PERSONAL_DATA_SEARCH_LIMIT);
    expect(found.contactMessages[0]!.trackingId).toBe("C-JEANNE-0");
    expect(found.totals).toEqual({
      contactMessages: extra + 1,
      medicalQuestions: 1,
      gdprRequests: 1,
      appointments: 2,
      emailEvents: 0,
      clientBriefs: 0,
      recruitmentApplications: 0,
    });

    const exported = await caller().admin.personalData.export({
      email: "jeanne@test.local",
    });
    const content = JSON.parse(exported.content);
    expect(content.contactMessages).toHaveLength(extra + 1);
    expect(
      new Set(
        content.contactMessages.map(
          (message: { trackingId: string }) => message.trackingId
        )
      ).size
    ).toBe(extra + 1);
    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).toEqual({
      contactMessages: extra + 1,
      medicalQuestions: 1,
      gdprRequests: 1,
      appointments: 2,
      emailEvents: 0,
      clientBriefs: 0,
      recruitmentApplications: 0,
    });
  });
});

describe("RGPD-12 — ce que l’effacement ferait", () => {
  it("compte les lignes à effacer, et rien quand il ne reste que des demandes RGPD ou des rendez-vous à venir", async () => {
    const jeanne = seedPerson("jeanne@test.local", "Jeanne");
    // Message, question and past booking: the upcoming confirmed one is left.
    expect(
      (await caller().admin.personalData.find({ email: "jeanne@test.local" }))
        .erasableRows
    ).toBe(3);

    await caller().admin.personalData.erase({ email: "jeanne@test.local" });
    const after = await caller().admin.personalData.find({
      email: "jeanne@test.local",
    });
    expect(after).toMatchObject({
      erasableRows: 0,
      totals: {
        contactMessages: 0,
        medicalQuestions: 0,
        gdprRequests: 1,
        appointments: 1,
      },
    });

    memory
      .rows(appointments)
      .find(row => row.id === jeanne.upcoming.id)!.appointment_status =
      "cancelled";
    expect(
      (await caller().admin.personalData.find({ email: "jeanne@test.local" }))
        .erasableRows
    ).toBe(1);

    memory.seed(gdprRequests, [
      {
        tracking_id: "G-SOLO",
        name: "Solo",
        email: "solo@test.local",
        request_type: "access",
      },
    ]);
    expect(
      await caller().admin.personalData.find({ email: "solo@test.local" })
    ).toMatchObject({ erasableRows: 0, totals: { gdprRequests: 1 } });
  });
});

describe("RGPD-12 — journal de sécurité de l’administration", () => {
  it("montre les compteurs des actions sur les données d’une personne, et seulement eux", async () => {
    const jeanne = seedPerson("jeanne@test.local", "Jeanne");
    seedBrief({ email: "jeanne@test.local", contact_name: "Jeanne" });
    await caller().admin.contacts.delete({ id: jeanne.message.id as number });
    await caller().admin.personalData.erase({ email: "jeanne@test.local" });
    memory.seed(securityEvents, [
      {
        security_event_actor_kind: "anonymous",
        actor_reference: "empreinte-ip",
        category: "candidate_login",
        security_event_outcome: "blocked",
        metadata: JSON.stringify({ attempts: 3, email: "jeanne@test.local" }),
      },
    ]);

    const events = await caller().adminSecurity.events({ limit: 10 });
    const byCategory = new Map(events.map(event => [event.category, event]));
    expect(byCategory.get("admin_contact_message_deleted")!.counts).toEqual({
      deleted: 1,
    });
    expect(byCategory.get("admin_personal_data_erased")!.counts).toEqual({
      contactMessagesDeleted: 0,
      medicalQuestionsDeleted: 1,
      appointmentsAnonymised: 1,
      emailEventsDeleted: 0,
      clientBriefsAnonymised: 1,
      upcomingAppointmentsKept: 1,
      recruitmentApplicationsLeft: 0,
    });
    expect(byCategory.get("candidate_login")!.counts).toBeNull();
    for (const event of events) expect(event).not.toHaveProperty("metadata");
    expect(JSON.stringify(events)).not.toContain("jeanne");
  });
});

describe("RGPD-12 — effacer / anonymiser une personne", () => {
  it("supprime messages et questions, anonymise les rendez-vous passés en gardant la facture, laisse le reste", async () => {
    const jeanne = seedPerson("jeanne@test.local", "Jeanne");
    const paul = seedPerson("paul@test.local", "Paul");
    memory.seed(cvApplications, [
      {
        tracking_id: "CVJEANNE0001",
        first_name: "Jeanne",
        last_name: "Test",
        email: "Jeanne@test.local",
        specialty: "Anesthésie",
        target_countries: "[]",
        cv_file_key: "recruitment/cv/x.pdf",
        cv_original_name: "cv.pdf",
        cv_mime_type: "application/pdf",
        cv_size_bytes: 1000,
      },
    ]);

    const report = await caller().admin.personalData.erase({
      email: "JEANNE@test.local",
    });
    expect(report).toEqual({
      contactMessagesDeleted: 1,
      medicalQuestionsDeleted: 1,
      appointmentsAnonymised: 1,
      emailEventsDeleted: 0,
      clientBriefsAnonymised: 0,
      upcomingAppointments: [jeanne.upcoming.tracking_id],
      gdprRequestsKept: 1,
      recruitmentApplications: ["CVJEANNE0001"],
    });

    expect(memory.rows(contactMessages).map(row => row.id)).toEqual([
      paul.message.id,
    ]);
    expect(memory.rows(medicalQuestions).map(row => row.id)).toEqual([
      paul.question.id,
    ]);
    expect(
      memory.rows(medicalQuestionAuditLogs).map(row => row.medical_question_id)
    ).toEqual([paul.question.id]);
    const byId = new Map(memory.rows(appointments).map(row => [row.id, row]));
    expect(byId.get(jeanne.past.id)).toMatchObject({
      customer_name: "Anonymisé",
      customer_email: "",
      customer_phone: "",
      request_details: "",
      final_price: "100.00",
      payment_status: "completed",
      appointment_status: "completed",
    });
    expect(byId.get(jeanne.upcoming.id)).toMatchObject({
      customer_name: "Jeanne",
      customer_email: "jeanne@test.local",
      appointment_status: "confirmed",
    });
    expect(byId.get(paul.past.id)).toMatchObject({
      customer_name: "Paul",
      customer_email: "paul@test.local",
    });
    expect(
      memory.rows(appointmentInvoices).map(row => row.appointment_id)
    ).toEqual([jeanne.past.id, paul.past.id]);
    expect(memory.rows(gdprRequests)).toHaveLength(2);
    expect(memory.rows(cvApplications)).toHaveLength(1);

    expect(memory.rows(securityEvents)).toEqual([
      expect.objectContaining({
        actor_reference: "user_owner",
        category: "admin_personal_data_erased",
      }),
    ]);
    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).toEqual({
      contactMessagesDeleted: 1,
      medicalQuestionsDeleted: 1,
      appointmentsAnonymised: 1,
      emailEventsDeleted: 0,
      clientBriefsAnonymised: 0,
      upcomingAppointmentsKept: 1,
      recruitmentApplicationsLeft: 1,
    });
    expectTracesWithoutPersonalData("jeanne");

    // Nothing left to find but the upcoming booking and the GDPR request.
    const after = await caller().admin.personalData.find({
      email: "jeanne@test.local",
    });
    expect([
      after.contactMessages.length,
      after.medicalQuestions.length,
      after.appointments.length,
      after.gdprRequests.length,
    ]).toEqual([0, 0, 1, 1]);
  });

  it("anonymise aussi un rendez-vous futur annulé et un créneau abandonné, et ne garde que ceux encore en cours", async () => {
    const future = new Date(NOW.getTime() + 5 * DAY);
    const booking = (trackingId: string, extra: Record<string, unknown>) => ({
      tracking_id: trackingId,
      customer_name: "Jeanne",
      customer_email: "jeanne@test.local",
      customer_phone: "+33622222222",
      request_details: "Motif médical",
      appointment_date: future,
      base_price: "100.00",
      final_price: "100.00",
      ...extra,
    });
    const [cancelled, abandoned, confirmed, holding, expiredHold, toRefund] =
      memory.seed(appointments, [
        // Cancelled by the practitioner and refunded, date still ahead.
        booking("APTCANCEL", {
          payment_status: "refunded",
          appointment_status: "cancelled",
          cancellation_reason:
            "Annulation / remboursement par le praticien : indisponible",
          cancelled_at: NOW,
          refund_amount: "100.00",
          refunded_at: NOW,
          stripe_payment_intent_id: "pi_cancel",
        }),
        // Booking started and never paid: its hold released by the cleanup.
        booking("APTABANDON", {
          payment_status: "pending",
          appointment_status: "cancelled",
          stripe_session_id: "cs_abandon",
          cancelled_at: NOW,
        }),
        booking("APTCONFIRM", {
          payment_status: "completed",
          appointment_status: "confirmed",
          stripe_payment_intent_id: "pi_confirm",
        }),
        booking("APTHOLD", {
          payment_status: "pending",
          appointment_status: "held",
          stripe_session_id: "cs_hold",
          hold_expires_at: new Date(NOW.getTime() + 20 * 60 * 1000),
        }),
        // Expired, but Stripe has not said yet that it can no longer be paid.
        booking("APTHOLDEXP", {
          payment_status: "pending",
          appointment_status: "held",
          stripe_session_id: "cs_hold_expired",
          hold_expires_at: new Date(NOW.getTime() - 60 * 1000),
        }),
        // Paid after its slot was released: the patient must be refunded.
        booking("APTREFUND", {
          payment_status: "pending",
          appointment_status: "cancelled",
          stripe_session_id: "cs_late",
          stripe_payment_intent_id: "pi_late",
          cancelled_at: NOW,
        }),
      ]);

    const report = await caller().admin.personalData.erase({
      email: "jeanne@test.local",
    });
    expect(report.appointmentsAnonymised).toBe(2);
    expect([...report.upcomingAppointments].sort()).toEqual([
      "APTCONFIRM",
      "APTHOLD",
      "APTHOLDEXP",
      "APTREFUND",
    ]);

    const byId = new Map(memory.rows(appointments).map(row => [row.id, row]));
    for (const row of [cancelled, abandoned]) {
      expect(byId.get(row!.id)).toMatchObject({
        customer_name: "Anonymisé",
        customer_email: "",
        customer_phone: "",
        request_details: "",
        cancellation_reason: null,
        appointment_status: "cancelled",
      });
    }
    expect(byId.get(cancelled!.id)).toMatchObject({
      payment_status: "refunded",
      refund_amount: "100.00",
      stripe_payment_intent_id: "pi_cancel",
    });
    for (const row of [confirmed, holding, expiredHold, toRefund]) {
      expect(byId.get(row!.id)).toMatchObject({
        customer_name: "Jeanne",
        customer_email: "jeanne@test.local",
        request_details: "Motif médical",
      });
    }
    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).toMatchObject({ appointmentsAnonymised: 2, upcomingAppointmentsKept: 4 });

    // Once refunded, the late payment's booking is erased in turn.
    memory
      .rows(appointments)
      .find(row => row.id === toRefund!.id)!.payment_status = "refunded";
    const again = await caller().admin.personalData.erase({
      email: "jeanne@test.local",
    });
    expect(again.appointmentsAnonymised).toBe(1);
    expect([...again.upcomingAppointments].sort()).toEqual([
      "APTCONFIRM",
      "APTHOLD",
      "APTHOLDEXP",
    ]);
  });

  it("ferme les emails au patient pas encore partis des rendez-vous anonymisés, qui quittent « À traiter », et garde les autres envois", async () => {
    const jeanne = seedPerson("jeanne@test.local", "Jeanne");
    const paul = seedPerson("paul@test.local", "Paul");
    const job = (
      appointmentId: unknown,
      jobType: string,
      status: string,
      extra: Record<string, unknown> = {}
    ) => ({
      appointment_id: appointmentId,
      job_type: jobType,
      status,
      attempts: 1,
      max_attempts: 7,
      scheduled_for: new Date(NOW.getTime() + 60 * 60 * 1000),
      ...extra,
    });
    memory.seed(appointmentFulfillmentJobs, [
      job(jeanne.past.id, "invoice", "retry", {
        last_error: "invoice_email_failed",
      }),
      job(jeanne.past.id, "confirmation", "failed", {
        attempts: 7,
        last_error: "confirmation_email_failed",
      }),
      // The owner's own notification has nothing to do with the patient's address.
      job(jeanne.past.id, "owner", "failed", {
        attempts: 7,
        last_error: "owner_notification_failed",
      }),
      // The owner's alert that the confirmation did not go out, queued when it could not leave at once (ABUS-03),
      // then given up: it gives the patient's details, and is neither a delivery of the card nor one of « À traiter ».
      job(jeanne.past.id, "confirmation_failure_alert", "failed", {
        attempts: 7,
        last_error: "owner_failure_alert_failed",
      }),
      // Upcoming booking left to the administrator, and another person's booking: untouched.
      job(jeanne.upcoming.id, "invoice", "retry"),
      job(paul.past.id, "invoice", "retry"),
    ]);
    const before = await caller().admin.attention();
    // In processing order: the doctor's notification, then the patient's confirmation.
    expect(before.failedDeliveries.items).toEqual([
      expect.objectContaining({
        trackingId: jeanne.past.tracking_id,
        jobTypes: ["owner", "confirmation"],
      }),
    ]);

    await caller().admin.personalData.erase({ email: "jeanne@test.local" });

    const jobOf = (appointmentId: unknown, jobType: string) =>
      memory
        .rows(appointmentFulfillmentJobs)
        .find(
          row =>
            row.appointment_id === appointmentId && row.job_type === jobType
        )!;
    expect(jobOf(jeanne.past.id, "invoice")).toMatchObject({
      status: "completed",
      last_error: "patient_data_erased",
    });
    expect(jobOf(jeanne.past.id, "confirmation")).toMatchObject({
      status: "completed",
      last_error: "patient_data_erased",
    });
    expect(jobOf(jeanne.past.id, "confirmation_failure_alert")).toMatchObject({
      status: "completed",
      last_error: "patient_data_erased",
    });
    expect(jobOf(jeanne.past.id, "owner")).toMatchObject({ status: "failed" });
    expect(jobOf(jeanne.upcoming.id, "invoice")).toMatchObject({
      status: "retry",
    });
    expect(jobOf(paul.past.id, "invoice")).toMatchObject({ status: "retry" });

    const after = await caller().admin.attention();
    expect(after.failedDeliveries.items).toEqual([
      expect.objectContaining({
        trackingId: jeanne.past.tracking_id,
        jobTypes: ["owner"],
      }),
    ]);
    const { items } = await caller().admin.appointments.list({});
    expect(
      items
        .find(item => item.id === jeanne.past.id)!
        .deliveries.map(({ jobType, state, notSentReason }) => ({
          jobType,
          state,
          notSentReason,
        }))
    ).toEqual([
      { jobType: "owner", state: "failed", notSentReason: null },
      {
        jobType: "confirmation",
        state: "not_sent",
        notSentReason: "patient_data_erased",
      },
      {
        jobType: "invoice",
        state: "not_sent",
        notSentReason: "patient_data_erased",
      },
    ]);
  });
});

describe("OPS-2 — suivi des emails envoyés au patient", () => {
  /**
   * The patient's confirmation as Resend reports it to the webhook, the
   * candidate confirmation of an application at the same address, and
   * another person's invoice.
   */
  async function seedEmailEvents() {
    const jeanne = seedPerson("Jeanne.Durand@test.local", "Jeanne");
    const paul = seedPerson("paul@test.local", "Paul");
    const trackingId = jeanne.past.tracking_id as string;
    await recordResendEmailEvent({
      providerEventId: "evt_confirmation_jeanne",
      event: {
        type: "email.delivered",
        created_at: new Date(NOW.getTime() - 40 * DAY).toISOString(),
        data: {
          email_id: "email_confirmation_jeanne",
          to: ["Jeanne.Durand@test.local"],
          subject: `Confirmation de votre rendez-vous ${trackingId}`,
          tags: buildResendAppointmentTags(trackingId, "confirmation"),
        },
      },
      payload: JSON.stringify({
        type: "email.delivered",
        data: {
          email_id: "email_confirmation_jeanne",
          to: ["Jeanne.Durand@test.local"],
          subject: `Confirmation de votre rendez-vous ${trackingId}`,
          tags: buildResendAppointmentTags(trackingId, "confirmation"),
        },
      }),
    });
    const [application] = memory.seed(cvApplications, [
      {
        tracking_id: "CVJEANNE0001",
        first_name: "Jeanne",
        last_name: "Durand",
        email: "jeanne.durand@test.local",
        specialty: "Anesthésie",
        target_countries: "[]",
        cv_file_key: "recruitment/cv/x.pdf",
        cv_original_name: "cv.pdf",
        cv_mime_type: "application/pdf",
        cv_size_bytes: 1000,
      },
    ]);
    const [candidateEvent, paulEvent] = memory.seed(recruitmentEmailEvents, [
      {
        provider_event_id: "evt_application_jeanne",
        provider_email_id: "email_application_jeanne",
        application_id: application!.id,
        event_type: "email.delivered",
        recipient_email: "jeanne.durand@test.local",
        payload: JSON.stringify({ data: { subject: "Candidature reçue" } }),
        occurred_at: new Date(NOW.getTime() - 20 * DAY),
      },
      {
        provider_event_id: "evt_invoice_paul",
        provider_email_id: "email_invoice_paul",
        event_type: "email.delivered",
        recipient_email: "paul@test.local",
        payload: JSON.stringify({ data: { subject: "Votre facture" } }),
        occurred_at: new Date(NOW.getTime() - 20 * DAY),
      },
    ]);
    return { jeanne, paul, trackingId, candidateEvent, paulEvent };
  }

  it("liste et exporte les emails envoyés à l’adresse hors recrutement, avec leur sujet", async () => {
    const { trackingId } = await seedEmailEvents();
    // The webhook kept the patient's address with the booking reference.
    expect(
      memory
        .rows(recruitmentEmailEvents)
        .find(row => row.provider_event_id === "evt_confirmation_jeanne")
    ).toMatchObject({
      application_id: null,
      recipient_email: "jeanne.durand@test.local",
    });

    const found = await caller().admin.personalData.find({
      email: "JEANNE.durand@test.local",
    });
    expect(found.emailEvents).toEqual([
      expect.objectContaining({
        eventType: "email.delivered",
        recipientEmail: "jeanne.durand@test.local",
        subject: `Confirmation de votre rendez-vous ${trackingId}`,
      }),
    ]);
    expect(found.totals.emailEvents).toBe(1);
    // Message, question, past booking and the email's tracking.
    expect(found.erasableRows).toBe(4);

    const exported = await caller().admin.personalData.export({
      email: "jeanne.durand@test.local",
    });
    const content = JSON.parse(exported.content);
    expect(content.emailEvents).toEqual([
      expect.objectContaining({
        eventType: "email.delivered",
        recipientEmail: "jeanne.durand@test.local",
        subject: `Confirmation de votre rendez-vous ${trackingId}`,
        payload: expect.stringContaining(trackingId),
      }),
    ]);
    expect(content.emailEvents[0]).not.toHaveProperty("id");
    // The application's email goes with its dossier, and Paul's is his.
    expect(exported.content).not.toContain("Candidature reçue");
    expect(exported.content).not.toContain("Votre facture");
    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).toMatchObject({ emailEvents: 1 });
    expectTracesWithoutPersonalData("jeanne", trackingId);
  });

  it("efface le suivi des emails envoyés à l’adresse, sans toucher à celui d’une candidature ni à celui d’un autre", async () => {
    const { trackingId, candidateEvent, paulEvent } = await seedEmailEvents();

    const report = await caller().admin.personalData.erase({
      email: "jeanne.durand@test.local",
    });
    expect(report).toMatchObject({
      appointmentsAnonymised: 1,
      emailEventsDeleted: 1,
    });
    expect(memory.rows(recruitmentEmailEvents).map(row => row.id)).toEqual([
      candidateEvent!.id,
      paulEvent!.id,
    ]);
    // Nothing left ties the booking reference kept for the accounting to the address.
    expect(JSON.stringify(memory.rows(recruitmentEmailEvents))).not.toContain(
      trackingId
    );
    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).toMatchObject({ emailEventsDeleted: 1 });
    expectTracesWithoutPersonalData("jeanne", trackingId);
    expect(
      await caller().admin.personalData.find({
        email: "jeanne.durand@test.local",
      })
    ).toMatchObject({ emailEvents: [], totals: { emailEvents: 0 } });
  });
});

describe("RGPD-12 — missions employeur (client_briefs)", () => {
  /** A mission of the contact, already qualified and sent, with a candidate of its shortlist who agreed to be presented. */
  function seedShortlistedBrief() {
    const brief = seedBrief({
      email: "RH.Golfe@Test.local",
      brief_status: "shortlist_sent",
      acknowledged_at: new Date(NOW.getTime() - 20 * DAY),
      shortlist_sent_at: new Date(NOW.getTime() - 10 * DAY),
      created_at: new Date(NOW.getTime() - 30 * DAY),
    });
    const [application] = memory.seed(cvApplications, [
      {
        tracking_id: "CVTIERS00001",
        first_name: "Amal",
        last_name: "Haddad",
        email: "amal.haddad@test.local",
        specialty: "Anesthésie",
        target_countries: "[]",
        cv_file_key: "recruitment/cv/tiers.pdf",
        cv_original_name: "cv.pdf",
        cv_mime_type: "application/pdf",
        cv_size_bytes: 1000,
      },
    ]);
    const [association] = memory.seed(clientBriefCandidates, [
      {
        brief_id: brief.id,
        application_id: application!.id,
        match_score: 87,
        match_breakdown: JSON.stringify({ specialty: 40 }),
        association_status: "shortlisted",
        notes: "Profil présenté à l’employeur",
        candidate_consent_at: new Date(NOW.getTime() - 12 * DAY),
      },
    ]);
    return { brief, application: application!, association: association! };
  }

  it("liste les missions dont la personne est le contact, quelle que soit la casse, sans celles d’une autre adresse", async () => {
    const { brief } = seedShortlistedBrief();
    seedBrief({
      email: "direction@test.local",
      contact_name: "Paul Direction",
    });

    const found = await caller().admin.personalData.find({
      email: "rh.golfe@test.local",
    });
    expect(found.clientBriefs).toEqual([
      expect.objectContaining({
        briefId: brief.brief_id,
        organizationName: "Clinique du Golfe",
        contactName: "Claire Moreau",
        email: "RH.Golfe@Test.local",
        phone: "+971500000000",
        specialtyNeeded: "Anesthésie-réanimation",
        notes: "Rappeler Claire Moreau le matin.",
        status: "shortlist_sent",
      }),
    ]);
    expect(found.totals.clientBriefs).toBe(1);
    // A mission is all this address left: the erasure has it to anonymise, so its button is offered.
    expect(found.erasableRows).toBe(1);
    expect(JSON.stringify(found)).not.toContain("Paul Direction");
  });

  it("exporte ses missions sans identifiant interne, et jamais les candidats de leur présélection", async () => {
    const { brief } = seedShortlistedBrief();

    const exported = await caller().admin.personalData.export({
      email: "rh.golfe@test.local",
    });
    const content = JSON.parse(exported.content);
    expect(content.clientBriefs).toEqual([
      expect.objectContaining({
        briefId: brief.brief_id,
        organizationName: "Clinique du Golfe",
        contactName: "Claire Moreau",
        email: "RH.Golfe@Test.local",
        requiredCertifications: "BLS, ACLS",
        timeline: "Sous 3 mois",
        status: "shortlist_sent",
      }),
    ]);
    expect(content.clientBriefs[0]).not.toHaveProperty("id");
    // The shortlist's candidates are third parties: neither their identity, nor their score, nor the association.
    for (const text of [
      "Amal",
      "Haddad",
      "amal.haddad",
      "CVTIERS00001",
      "applicationId",
      "matchScore",
      "Profil présenté",
    ])
      expect(exported.content).not.toContain(text);
    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).toMatchObject({ clientBriefs: 1 });
    expectTracesWithoutPersonalData("rh.golfe", "Claire Moreau");
  });

  it("anonymise le contact de ses missions et garde la mission, ses exigences, ses dates et sa présélection, sans toucher à celles d’un autre", async () => {
    const { brief, association } = seedShortlistedBrief();
    const other = seedBrief({
      email: "direction@test.local",
      contact_name: "Paul Direction",
    });
    const before = {
      brief: { ...brief },
      other: { ...other },
      association: { ...association },
    };

    const report = await caller().admin.personalData.erase({
      email: "RH.GOLFE@test.local",
    });
    expect(report).toMatchObject({ clientBriefsAnonymised: 1 });

    const byId = new Map(memory.rows(clientBriefs).map(row => [row.id, row]));
    expect(byId.get(brief.id)).toEqual({
      ...before.brief,
      contact_name: "Anonymisé",
      email: "",
      phone: null,
      notes: null,
    });
    expect(byId.get(brief.id)).toMatchObject({
      brief_id: before.brief.brief_id,
      organization_name: "Clinique du Golfe",
      specialty_needed: "Anesthésie-réanimation",
      brief_status: "shortlist_sent",
      shortlist_sent_at: before.brief.shortlist_sent_at,
    });
    expect(byId.get(other.id)).toEqual(before.other);
    // The shortlist, and the date each candidate agreed to be presented (RGPD-03), stay.
    expect(memory.rows(clientBriefCandidates)).toEqual([before.association]);
    expect(before.association.candidate_consent_at).not.toBeNull();

    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).toMatchObject({ clientBriefsAnonymised: 1 });
    expectTracesWithoutPersonalData("rh.golfe", "Claire Moreau");
    expect(
      await caller().admin.personalData.find({ email: "rh.golfe@test.local" })
    ).toMatchObject({
      clientBriefs: [],
      totals: { clientBriefs: 0 },
      erasableRows: 0,
    });
  });

  it("n’anonymise pas une mission dont le contact est devenu une autre personne entre la lecture de ses missions et l’effacement", async () => {
    const { brief, association } = seedShortlistedBrief();
    const newContact = {
      contact_name: "Paul Direction",
      email: "direction@test.local",
      phone: "+971500000001",
      notes: "Nouveau contact RH depuis janvier.",
    };
    // The mission's contact replaced in its edit form while the erasure runs:
    // after the erasure read the address's missions, before its batch.
    const record = memory.statements.push.bind(memory.statements);
    vi.spyOn(memory.statements, "push").mockImplementation((...statements) => {
      if (statements.some(({ sql }) => / from "appointments" /.test(sql)))
        Object.assign(brief, newContact);
      return record(...statements);
    });
    const replaced = { ...brief, ...newContact };

    await caller().admin.personalData.erase({ email: "rh.golfe@test.local" });

    // The new contact's mission is not wiped; nor its shortlist.
    expect(memory.rows(clientBriefs)).toEqual([replaced]);
    expect(memory.rows(clientBriefCandidates)).toEqual([association]);
    expectTracesWithoutPersonalData("rh.golfe", "Claire Moreau");
  });
});

describe("RGPD-12 — transmission scellée au robot de prospection (design § 7.5.2, OD-3, OD-24)", () => {
  const keys = generateHandoffKeyPair();
  const SEALED = new RegExp(SEALED_ADDRESS_PATTERN);

  /** The site's tables of these tests, and the robot's sealed inbox: registered here only. */
  function withInbox() {
    memory = createMemoryPg([
      appointmentFulfillmentJobs,
      appointmentInvoices,
      appointments,
      candidateAccounts,
      clientBriefCandidates,
      clientBriefs,
      contactMessages,
      cvApplications,
      gdprRequests,
      medicalQuestionAuditLogs,
      medicalQuestions,
      recruitmentCampaignRecipients,
      recruitmentEmailEvents,
      securityEvents,
      prospSuppressionInbox,
    ]);
    state.memory = memory;
    return memory;
  }

  /** The SQL of every statement of each batch the erasure sends, and how each batch ended. */
  function recordBatches() {
    const batches: Array<{ sql: string[]; failure: unknown }> = [];
    const db = memory.db as unknown as {
      batch: (queries: Array<{ toSQL(): { sql: string } }>) => Promise<unknown>;
    };
    const run = db.batch.bind(db);
    db.batch = async queries => {
      const entry = {
        sql: queries.map(query => query.toSQL().sql),
        failure: null as unknown,
      };
      batches.push(entry);
      try {
        return await run(queries);
      } catch (error) {
        entry.failure = error;
        throw error;
      }
    };
    return batches;
  }

  const erase = (
    email: string,
    handoffPublicKey: string | null = keys.publicKeyX
  ) =>
    erasePersonalData({ email, actorOpenId: "user_owner", handoffPublicKey });

  it("scelle l’adresse d’un contact employeur seul dans le lot de l’effacement : une ligne, aucune adresse en clair", async () => {
    withInbox();
    const brief = seedBrief({ email: "RH.Golfe@Test.local" });
    const batches = recordBatches();

    const report = await erase(" RH.GOLFE@test.local ");

    expect(report).toMatchObject({
      clientBriefsAnonymised: 1,
      prospectionHandOff: "queued",
    });
    const inbox = memory.rows(prospSuppressionInbox);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      scope: "email",
      reason: "erasure",
      origin: "site_erasure",
      source_ref: brief.brief_id,
      requested_by: "admin:user_owner",
      status: "pending",
      suppression_id: null,
      forward_attempts: 0,
    });
    const sealed = inbox[0]!.sealed_address as string;
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).toMatch(SEALED);
    expect(JSON.stringify(inbox).toLowerCase()).not.toContain("golfe");
    // Only the robot's private key opens it, normalized as the site compares addresses.
    expect(
      openSealed(
        { sealed, scope: "email" },
        parseHandoffPrivateKey(keys.privateKeyPkcs8)
      )
    ).toBe("rh.golfe@test.local");

    // One batch, all or none: the hand-off before the missions lose their contact.
    expect(batches).toHaveLength(1);
    const statements = batches[0]!.sql;
    const handOff = statements.findIndex(text =>
      text.startsWith('insert into "prospection"."prosp_suppression_inbox"')
    );
    const anonymise = statements.findIndex(text =>
      text.startsWith('update "client_briefs"')
    );
    expect(handOff).toBeGreaterThan(0);
    expect(anonymise).toBe(handOff + 1);
    expect(memory.rows(clientBriefs)[0]).toMatchObject({
      email: "",
      contact_name: "Anonymisé",
    });
    // The security trace keeps its counts only.
    expect(
      JSON.parse(memory.rows(securityEvents)[0]!.metadata as string)
    ).not.toHaveProperty("prospectionHandOff");
    expectTracesWithoutPersonalData("rh.golfe", "Claire Moreau");
  });

  it("transmet aussi quand l’adresse a un message de contact ou une demande RGPD", async () => {
    withInbox();
    seedBrief({ email: "rh.golfe@test.local" });
    memory.seed(contactMessages, [
      {
        tracking_id: "C-RHGOLFE",
        name: "Service RH",
        email: "rh.golfe@test.local",
        message: "Merci de ne plus nous écrire.",
      },
    ]);
    memory.seed(gdprRequests, [
      {
        tracking_id: "G-RHGOLFE",
        name: "Service RH",
        email: "rh.golfe@test.local",
        request_type: "objection",
      },
    ]);

    const report = await erase("rh.golfe@test.local");

    expect(report).toMatchObject({
      contactMessagesDeleted: 1,
      gdprRequestsKept: 1,
      clientBriefsAnonymised: 1,
      prospectionHandOff: "queued",
    });
    expect(memory.rows(prospSuppressionInbox)).toHaveLength(1);
    expect(memory.rows(contactMessages)).toEqual([]);
  });

  it("ne transmet jamais l’adresse d’un patient : question santé ou rendez-vous de tout état", async () => {
    withInbox();
    seedBrief({ email: "question@test.local" });
    memory.seed(medicalQuestions, [
      {
        tracking_id: "QMED-PATIENT",
        first_name: "Patient",
        last_name: "Test",
        email: "Question@test.local",
        phone: "+33611111111",
        question: "Question santé avant mon opération",
      },
    ]);
    seedBrief({ email: "rdv@test.local" });
    memory.seed(appointments, [
      {
        tracking_id: "APTCANCELLED-1",
        customer_name: "Patient",
        customer_email: "RDV@test.local",
        customer_phone: "+33622222222",
        appointment_date: new Date(NOW.getTime() - 40 * DAY),
        base_price: "100.00",
        final_price: "100.00",
        payment_status: "refunded",
        appointment_status: "cancelled",
      },
    ]);

    for (const email of ["question@test.local", "rdv@test.local"]) {
      const report = await erase(email);
      expect(report).toMatchObject({
        clientBriefsAnonymised: 1,
        prospectionHandOff: "patient_address_manual",
      });
    }
    expect(memory.rows(prospSuppressionInbox)).toEqual([]);
    expect(PATIENT_ADDRESS_NOTICE).toContain("aucune transmission automatique");
  });

  it("reconnaît une adresse patient par ses questions santé et ses rendez-vous seulement", async () => {
    withInbox();
    memory.seed(medicalQuestions, [
      {
        tracking_id: "QMED-ONE",
        first_name: "Un",
        last_name: "Test",
        email: "Patient.Question@test.local",
        phone: "+33611111111",
        question: "Question santé",
      },
    ]);
    memory.seed(appointments, [
      {
        tracking_id: "APTHELD-1",
        customer_name: "Deux",
        customer_email: "patient.rdv@test.local",
        customer_phone: "+33622222222",
        appointment_date: new Date(NOW.getTime() + 5 * DAY),
        base_price: "100.00",
        final_price: "100.00",
        payment_status: "pending",
        appointment_status: "held",
      },
    ]);
    memory.seed(contactMessages, [
      {
        tracking_id: "C-CONTACT",
        name: "Contact",
        email: "contact@test.local",
        message: "Bonjour",
      },
    ]);
    memory.seed(gdprRequests, [
      {
        tracking_id: "G-CONTACT",
        name: "Contact",
        email: "rgpd@test.local",
        request_type: "objection",
      },
    ]);
    const db = memory.db as unknown as Parameters<typeof isPatientAddress>[0];

    expect(await isPatientAddress(db, " patient.question@TEST.local")).toBe(
      true
    );
    expect(await isPatientAddress(db, "PATIENT.RDV@test.local")).toBe(true);
    expect(await isPatientAddress(db, "contact@test.local")).toBe(false);
    expect(await isPatientAddress(db, "rgpd@test.local")).toBe(false);
  });

  it("sans clé publique inscrite, n’écrit rien de scellé et le dit", async () => {
    withInbox();
    seedBrief({ email: "rh.golfe@test.local" });

    const report = await erase("rh.golfe@test.local", null);

    expect(report).toMatchObject({
      clientBriefsAnonymised: 1,
      prospectionHandOff: "not_configured",
    });
    expect(memory.rows(prospSuppressionInbox)).toEqual([]);
    expect(memory.rows(clientBriefs)[0]).toMatchObject({ email: "" });
  });

  it("une adresse que le robot refuserait (partie locale de 65 caractères) n’est pas transmise : not_applicable", async () => {
    withInbox();
    const tooLong = `${"a".repeat(65)}@clinique.test`;
    seedBrief({ email: tooLong });

    const report = await erase(tooLong);

    expect(report).toMatchObject({
      clientBriefsAnonymised: 1,
      prospectionHandOff: "not_applicable",
    });
    expect(memory.rows(prospSuppressionInbox)).toEqual([]);
    expect(memory.rows(clientBriefs)[0]).toMatchObject({ email: "" });
    expect(handOffValue("email", tooLong)).toBeNull();
    expect(handOffValue("email", ` ${"a".repeat(64)}@Clinique.TEST `)).toBe(
      `${"a".repeat(64)}@clinique.test`
    );
    expect(handOffValue("domain", "GMAIL.com")).toBeNull();
    expect(sealForHandOff("email", tooLong, keys.publicKeyX)).toBeNull();
  });

  it("un lot refusé ne laisse ni l’effacement ni la ligne scellée", async () => {
    withInbox();
    seedBrief({ email: "rh.golfe@test.local" });
    const before = memory.rows(clientBriefs).map(row => ({ ...row }));
    memory.failNext(/^update "client_briefs"/);

    await expect(erase("rh.golfe@test.local")).rejects.toThrow();

    expect(memory.rows(prospSuppressionInbox)).toEqual([]);
    expect(memory.rows(clientBriefs)).toEqual(before);
    expect(memory.rows(securityEvents)).toEqual([]);
  });

  it("sans le schéma prospection (42P01 enveloppé par drizzle), efface quand même et renvoie schema_missing", async () => {
    // The tables of the outer beforeEach: no inbox, as on a database without the robot.
    seedBrief({ email: "rh.golfe@test.local" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const batches = recordBatches();

    const report = await erase("rh.golfe@test.local");

    expect(report).toMatchObject({
      clientBriefsAnonymised: 1,
      prospectionHandOff: "schema_missing",
    });
    expect(memory.rows(clientBriefs)[0]).toMatchObject({ email: "" });
    expect(memory.rows(securityEvents)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      "[Prospection] schéma absent : transmission ignorée"
    );
    // The first batch failed on the inbox, its error wrapped (cause.code); the second ran without it.
    expect(batches).toHaveLength(2);
    const failure = batches[0]!.failure as { code?: unknown; cause?: unknown };
    expect(failure.code).toBeUndefined();
    expect(failure.cause).toMatchObject({ code: "42P01" });
    expect(
      batches[1]!.sql.some(text => text.includes("prosp_suppression_inbox"))
    ).toBe(false);
    expect(batches[1]!.failure).toBeNull();
  });

  it("une autre erreur du lot n’est pas prise pour un schéma absent", async () => {
    seedBrief({ email: "rh.golfe@test.local" });
    memory.failNext(/^update "client_briefs"/, 1, "40001");

    await expect(erase("rh.golfe@test.local")).rejects.toThrow();
    expect(memory.rows(clientBriefs)[0]).toMatchObject({
      email: "rh.golfe@test.local",
    });
  });
});
