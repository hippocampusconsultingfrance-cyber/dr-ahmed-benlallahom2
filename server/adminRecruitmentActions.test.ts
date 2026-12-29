import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clientBriefCandidates,
  clientBriefs,
  cvApplications,
  cvCandidateCertifications,
  cvCandidateLanguages,
  recruitmentAuditLogs,
  recruitmentCampaignRecipients,
  recruitmentCampaigns,
  recruitmentFollowUpTasks,
} from "../drizzle/schema";
import { RECRUITMENT_ANALYSIS_PROMPT_VERSION } from "./recruitmentAnalysis";
import { createMemoryPg, type MemoryPg } from "./testing/memoryPgProxy";
import type { TrpcContext } from "./_core/context";

type BatchEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
};

const state = vi.hoisted(() => ({
  memory: null as null | { db: unknown },
  sentTo: [] as string[],
  keys: [] as Array<string | undefined>,
  batchSizes: [] as number[],
  // Addresses Resend refuses: strict validation, the whole batch is refused (422).
  failFor: new Set<string>(),
  // Resend takes the next batch, then its answer is lost (network).
  loseNextAnswer: false,
  // Resend's daily quota is used up.
  quotaExceeded: false,
  // Resend's answer to each key, kept 24 hours: the same key and emails get it back, nothing is sent again.
  answers: new Map<string, { emails: string; ids: string[] }>(),
}));

vi.mock("./db", () => ({ getDb: async () => state.memory?.db ?? null }));
vi.mock("./adminMfa", async importOriginal => ({
  ...(await importOriginal<typeof import("./adminMfa")>()),
  isAdminMfaVerified: vi.fn(async () => true),
}));
vi.mock("./_core/notifications", async importOriginal => ({
  ...(await importOriginal<typeof import("./_core/notifications")>()),
  // Resend's batch endpoint as it answers (EXPL-08): all the batch or none of it.
  sendRecruitmentCampaignBatch: vi.fn(
    async (emails: BatchEmail[], idempotencyKey: string) => {
      state.keys.push(idempotencyKey);
      state.batchSizes.push(emails.length);
      const earlier = state.answers.get(idempotencyKey);
      if (earlier && earlier.emails === JSON.stringify(emails))
        return { ids: earlier.ids, error: null };
      if (state.quotaExceeded)
        return {
          ids: null,
          error: {
            name: "daily_quota_exceeded",
            statusCode: 429,
            message: "daily quota",
          },
          failureCode: "quota",
          messageRefused: false,
          retryLater: true,
        };
      if (emails.some(email => state.failFor.has(email.to)))
        return {
          ids: null,
          error: {
            name: "validation_error",
            statusCode: 422,
            message: "Invalid `to` field",
          },
          failureCode: "provider_rejected",
          messageRefused: true,
          retryLater: false,
        };
      const ids = emails.map(email => `email-${state.sentTo.push(email.to)}`);
      state.answers.set(idempotencyKey, {
        emails: JSON.stringify(emails),
        ids,
      });
      if (state.loseNextAnswer) {
        state.loseNextAnswer = false;
        throw new Error("fetch failed");
      }
      return { ids, error: null };
    }
  ),
}));

import { appRouter, driveRetryOutcome, reanalysisOutcome } from "./routers";
import { buildClientBriefOwnerNotification } from "./clientBriefNotification";
import { campaignBatchIdempotencyKey } from "./routers/admin/recruitmentCampaigns";

const REFUSED = "Resend campaign email failed: Invalid `to` field";
/**
 * The tests that seed 250 candidates in the in-memory database: about 2 s
 * alone, past vitest's 5 s default on a loaded CI runner (D8-02). The
 * behaviour they assert does not depend on time.
 */
const LARGE_AUDIENCE_TEST_TIMEOUT_MS = 30_000;

let memory: MemoryPg;
// The candidate agreed to be presented for the mission (RGPD-03).
const consentAt = "2026-10-20 12:00:00.000";

function admin() {
  const ctx: TrpcContext = {
    user: { openId: "user_owner", role: "admin" } as TrpcContext["user"],
    mfaVerified: true,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {
      clearCookie: vi.fn(),
      cookie: vi.fn(),
    } as unknown as TrpcContext["res"],
  };
  return appRouter.createCaller(ctx);
}

function seedCandidate(index: number, extra: Record<string, unknown> = {}) {
  return memory.seed(cvApplications, [
    {
      tracking_id: `CVACTIONS${String(index).padStart(5, "0")}`,
      first_name: `Prénom${index}`,
      last_name: "Nom",
      email: `c${index}@test.local`,
      specialty: "Anesthésie",
      target_countries: "[]",
      cv_file_key: `recruitment/cv/k${index}.pdf`,
      cv_original_name: "cv.pdf",
      cv_mime_type: "application/pdf",
      cv_size_bytes: 1000,
      marketing_consent: 1,
      ...extra,
    },
  ])[0]!;
}

describe("actions d’administration du recrutement", () => {
  beforeEach(() => {
    memory = createMemoryPg([
      cvApplications,
      cvCandidateCertifications,
      cvCandidateLanguages,
      recruitmentAuditLogs,
      clientBriefs,
      clientBriefCandidates,
      recruitmentCampaigns,
      recruitmentCampaignRecipients,
      recruitmentFollowUpTasks,
    ]);
    state.memory = memory;
    state.sentTo = [];
    state.keys = [];
    state.batchSizes = [];
    state.failFor.clear();
    state.loseNextAnswer = false;
    state.quotaExceeded = false;
    state.answers.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("changer le statut conserve la note interne (ADM-REC-01)", async () => {
    const candidate = seedCandidate(1, {
      admin_notes: "Très bon profil, rappeler lundi",
    });
    await admin().admin.recruitment.updateStatus({
      id: candidate.id as number,
      status: "reviewing",
    });
    expect(memory.rows(cvApplications)[0]).toMatchObject({
      status: "reviewing",
      admin_notes: "Très bon profil, rappeler lundi",
    });
    await admin().admin.recruitment.updateStatus({
      id: candidate.id as number,
      status: "reviewing",
      adminNotes: "Note modifiée",
    });
    expect(memory.rows(cvApplications)[0]!.admin_notes).toBe("Note modifiée");
    await admin().admin.recruitment.updateStatus({
      id: candidate.id as number,
      status: "shortlisted",
      adminNotes: "",
    });
    expect(memory.rows(cvApplications)[0]).toMatchObject({
      status: "shortlisted",
      admin_notes: null,
    });
  });

  it("date la qualification et l’envoi de la shortlist d’une mission, une seule fois (ADM-BRIEF-02)", async () => {
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-TEST-01",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Suisse",
      },
    ]);
    const id = brief!.id as number;
    await admin().admin.clientBriefs.updateStatus({ id, status: "reviewing" });
    const acknowledgedAt = memory.rows(clientBriefs)[0]!.acknowledged_at;
    expect(acknowledgedAt).not.toBeNull();
    expect(memory.rows(clientBriefs)[0]!.shortlist_sent_at).toBeNull();
    await admin().admin.clientBriefs.updateStatus({
      id,
      status: "shortlist_sent",
    });
    const shortlistSentAt = memory.rows(clientBriefs)[0]!.shortlist_sent_at;
    expect(shortlistSentAt).not.toBeNull();
    await admin().admin.clientBriefs.updateStatus({
      id,
      status: "contract_signed",
    });
    await admin().admin.clientBriefs.updateStatus({ id, status: "closed" });
    expect(memory.rows(clientBriefs)[0]).toMatchObject({
      brief_status: "closed",
      acknowledged_at: acknowledgedAt,
      shortlist_sent_at: shortlistSentAt,
    });
  });

  it("une campagne en échec n’est pas un succès, et la relance ne vise que les destinataires en échec (ADM-MAIL-02)", async () => {
    const served = seedCandidate(1);
    const failing = seedCandidate(2);
    const withdrawn = seedCandidate(3);
    const bounced = seedCandidate(4);
    state.failFor = new Set(["c2@test.local", "c3@test.local"]);
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [
        served.id as number,
        failing.id as number,
        withdrawn.id as number,
      ],
      confirmed: true,
    });
    expect(result).toMatchObject({ total: 3, sent: 1, failed: 2 });
    expect(memory.rows(recruitmentCampaigns)[0]!.status).toBe("partially_sent");
    const campaignId = result.campaignId;
    memory.seed(recruitmentCampaignRecipients, [
      {
        campaign_id: campaignId,
        application_id: bounced.id,
        recipient_email: "c4@test.local",
        delivery_status: "bounced",
      },
    ]);

    // c3 withdraws consent; c2's provider error is over.
    memory
      .rows(cvApplications)
      .find(row => row.id === withdrawn.id)!.marketing_unsubscribed_at =
      "2026-10-16 10:00:00.000";
    state.failFor.clear();
    state.sentTo = [];
    const retry = await admin().admin.recruitment.campaigns.retryFailed({
      campaignId,
      confirmed: true,
    });
    expect(retry).toEqual({
      campaignId,
      attempted: 2,
      sent: 1,
      failed: 0,
      skipped: 1,
    });
    expect(state.sentTo).toEqual(["c2@test.local"]);
    const statuses = Object.fromEntries(
      memory
        .rows(recruitmentCampaignRecipients)
        .map(row => [row.recipient_email, row.delivery_status])
    );
    expect(statuses).toEqual({
      "c1@test.local": "sent",
      "c2@test.local": "sent",
      "c3@test.local": "skipped",
      "c4@test.local": "bounced",
    });
    expect(memory.rows(recruitmentCampaigns)[0]!.status).toBe("partially_sent");

    // Nothing left to retry: no email is sent twice.
    state.sentTo = [];
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 0, sent: 0 });
    expect(state.sentTo).toEqual([]);
  });

  it("envoie 200 destinataires en deux lots de 100, insérés d’une seule requête et enregistrés lot par lot (EXPL-08)", async () => {
    const candidates = Array.from({ length: 200 }, (_, index) =>
      seedCandidate(index + 1, {
        marketing_unsubscribe_token: `token${String(index + 1).padStart(27, "0")}`,
      })
    );
    const before = memory.statements.length;
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: candidates.map(candidate => candidate.id as number),
      confirmed: true,
    });
    expect(result).toMatchObject({ total: 200, sent: 200, failed: 0 });
    expect(state.batchSizes).toEqual([100, 100]);
    const statements = memory.statements
      .slice(before)
      .map(statement => statement.sql);
    expect(
      statements.filter(sql =>
        sql.startsWith('insert into "recruitment_campaign_recipients"')
      )
    ).toHaveLength(1);
    // A few statements a batch, not six a recipient: the follow-ups and the journal in one insert each.
    expect(
      statements.filter(sql =>
        sql.startsWith('insert into "recruitment_follow_up_tasks"')
      )
    ).toHaveLength(2);
    expect(
      statements.filter(sql =>
        sql.startsWith('insert into "recruitment_audit_logs"')
      )
    ).toHaveLength(2);
    expect(statements.length).toBeLessThan(220 + 20);
    const recipients = memory.rows(recruitmentCampaignRecipients);
    expect(
      recipients.every(
        row =>
          row.delivery_status === "sent" &&
          typeof row.provider_email_id === "string"
      )
    ).toBe(true);
    expect(new Set(recipients.map(row => row.provider_email_id)).size).toBe(
      200
    );
    expect(memory.rows(recruitmentFollowUpTasks)).toHaveLength(400);
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
    // Each batch under the key of its own recipients, in the order of their ids.
    const ids = recipients.map(row => row.id as number).sort((a, b) => a - b);
    expect(state.keys).toEqual([
      campaignBatchIdempotencyKey(result.campaignId, ids.slice(0, 100)),
      campaignBatchIdempotencyKey(result.campaignId, ids.slice(100)),
    ]);
  });

  it("un lot dont la réponse se perd est renvoyé tel quel sous la même clé : Resend redonne sa première réponse, aucun email ne part deux fois (EXPL-08, DATA-02)", async () => {
    // c1 applied last: first in the campaign's audience order (D4).
    const first = seedCandidate(1, {
      marketing_unsubscribe_token: "a".repeat(32),
      createdAt: "2026-10-02 09:00:00.000",
    });
    const second = seedCandidate(2, {
      marketing_unsubscribe_token: "b".repeat(32),
      createdAt: "2026-10-01 09:00:00.000",
    });
    state.loseNextAnswer = true;
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [first.id as number, second.id as number],
      confirmed: true,
    });
    expect(result).toMatchObject({ total: 2, sent: 0, failed: 2 });
    expect(
      memory
        .rows(recruitmentCampaignRecipients)
        .map(row => [row.delivery_status, row.error])
    ).toEqual([
      ["failed", "fetch failed"],
      ["failed", "fetch failed"],
    ]);

    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 2, sent: 2, failed: 0 });
    expect(state.keys).toHaveLength(2);
    expect(state.keys[1]).toBe(state.keys[0]);
    expect(state.sentTo).toEqual(["c1@test.local", "c2@test.local"]);
    expect(
      memory
        .rows(recruitmentCampaignRecipients)
        .map(row => [row.delivery_status, row.provider_email_id])
    ).toEqual([
      ["sent", "email-1"],
      ["sent", "email-2"],
    ]);
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
  });

  it("arrête la campagne à un quota épuisé, sans essayer les lots suivants, et laisse tous les destinataires à relancer (EXPL-08, ABUS-03)", async () => {
    const candidates = Array.from({ length: 150 }, (_, index) =>
      seedCandidate(index + 1, {
        marketing_unsubscribe_token: `token${String(index + 1).padStart(27, "0")}`,
      })
    );
    state.quotaExceeded = true;
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: candidates.map(candidate => candidate.id as number),
      confirmed: true,
    });
    expect(result).toMatchObject({ total: 150, sent: 0, failed: 150 });
    expect(state.batchSizes).toEqual([100]);
    const recipients = memory.rows(recruitmentCampaignRecipients);
    expect(
      new Set(recipients.map(row => `${row.delivery_status}:${row.error}`))
    ).toEqual(new Set(["failed:Resend campaign email failed: daily quota"]));
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "failed",
    });

    state.quotaExceeded = false;
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 150, sent: 150, failed: 0 });
    expect(state.batchSizes).toEqual([100, 100, 50]);
    expect(new Set(state.sentTo).size).toBe(150);
    expect(state.sentTo).toHaveLength(150);
  });

  it("reprend un envoi coupé en cours de route : les destinataires « queued » depuis plus de 10 minutes, pas ceux d’un envoi en cours (EXPL-08)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-08T10:00:00.000Z"));
    const stalled = seedCandidate(1, {
      marketing_unsubscribe_token: "a".repeat(32),
    });
    const recent = seedCandidate(2, {
      marketing_unsubscribe_token: "b".repeat(32),
    });
    // The function was cut off at 60 s: the campaign stays « sending », its recipients « queued », none emailed.
    const [campaign] = memory.seed(recruitmentCampaigns, [
      {
        title: "Offre test",
        subject: "Offre Suisse",
        body: "Une mission à Genève, répondez par email.",
        language: "fr",
        audience_mode: "selected",
        recipient_count: 2,
        status: "sending",
        created_by_open_id: "user_owner",
      },
    ]);
    const campaignId = campaign!.id as number;
    memory.seed(recruitmentCampaignRecipients, [
      {
        campaign_id: campaignId,
        application_id: stalled.id,
        recipient_email: "c1@test.local",
        delivery_status: "queued",
        created_at: "2026-11-08 09:49:00.000",
      },
    ]);
    memory.seed(recruitmentCampaignRecipients, [
      {
        campaign_id: campaignId,
        application_id: recent.id,
        recipient_email: "c2@test.local",
        delivery_status: "queued",
        created_at: "2026-11-08 09:55:00.000",
      },
    ]);

    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 1, sent: 1, failed: 0, skipped: 0 });
    expect(state.sentTo).toEqual(["c1@test.local"]);
    expect(
      Object.fromEntries(
        memory
          .rows(recruitmentCampaignRecipients)
          .map(row => [row.recipient_email, row.delivery_status])
      )
    ).toEqual({ "c1@test.local": "sent", "c2@test.local": "queued" });
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
  });

  it("ne renvoie pas d’office un destinataire « queued » depuis plus de 23 heures, quand Resend ne reconnaîtrait plus sa clé (EXPL-08, DATA-05)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-08T10:00:00.000Z"));
    const candidate = seedCandidate(1, {
      marketing_unsubscribe_token: "a".repeat(32),
    });
    // Its email was accepted, both recordings refused: the outcome stays uncertain, the row « queued ».
    memory.failNext(
      /^update "recruitment_campaign_recipients" set "delivery_status" = \$1, "provider_email_id"/,
      2
    );
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [candidate.id as number],
      confirmed: true,
    });
    error.mockRestore();
    expect(memory.rows(recruitmentCampaignRecipients)[0]).toMatchObject({
      delivery_status: "queued",
    });
    // A day later Resend has forgotten the key: sent again, the candidate would get the offer twice.
    state.answers.clear();
    vi.setSystemTime(new Date("2026-11-09T09:01:00.000Z"));
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 0, sent: 0 });
    expect(state.sentTo).toEqual(["c1@test.local"]);
    expect(memory.rows(recruitmentCampaignRecipients)[0]).toMatchObject({
      delivery_status: "queued",
    });
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
  });

  it("une relance en cours n’est pas reprise par une seconde avant 10 minutes (EXPL-08)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-08T10:00:00.000Z"));
    const candidate = seedCandidate(1, {
      marketing_unsubscribe_token: "a".repeat(32),
    });
    state.loseNextAnswer = true;
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [candidate.id as number],
      confirmed: true,
    });
    expect(result).toMatchObject({ sent: 0, failed: 1 });
    // A retry claims it (« queued », the attempt dated), then is cut off before its answer.
    const recipient = memory.rows(recruitmentCampaignRecipients)[0]!;
    Object.assign(recipient, {
      delivery_status: "queued",
      error: null,
      last_event_at: "2026-11-08 10:00:00.000",
    });

    vi.setSystemTime(new Date("2026-11-08T10:05:00.000Z"));
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 0, sent: 0 });
    vi.setSystemTime(new Date("2026-11-08T10:11:00.000Z"));
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 1, sent: 1 });
    // Resend took the first batch: the retry, under the same key, gets its answer back.
    expect(state.sentTo).toEqual(["c1@test.local"]);
    expect(recipient).toMatchObject({
      delivery_status: "sent",
      provider_email_id: "email-1",
    });
  });

  it("un email accepté par Resend reste envoyé quand son enregistrement échoue, et aucune relance ne le renvoie (DATA-05)", async () => {
    // c1 applied last: first in the campaign's audience order (D4).
    const accepted = seedCandidate(1, { createdAt: "2026-10-02 09:00:00.000" });
    const failing = seedCandidate(2, { createdAt: "2026-10-01 09:00:00.000" });
    state.failFor = new Set(["c2@test.local"]);
    // The follow-up tasks of c1 are refused after Resend accepted its email.
    memory.failNext(/^insert into "recruitment_follow_up_tasks"/);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [accepted.id as number, failing.id as number],
      confirmed: true,
    });
    error.mockRestore();
    expect(result).toMatchObject({ total: 2, sent: 1, failed: 1 });
    const recipients = memory.rows(recruitmentCampaignRecipients);
    const [acceptedRecipient, failedRecipient] = recipients;
    // Never « failed » once accepted, nor any internal SQL message kept for the admin; the
    // provider's id is kept, for its bounce or complaint events.
    expect(acceptedRecipient).toMatchObject({
      recipient_email: "c1@test.local",
      delivery_status: "sent",
      provider_email_id: "email-1",
      error: null,
    });
    expect(failedRecipient).toMatchObject({
      recipient_email: "c2@test.local",
      delivery_status: "failed",
      error: REFUSED,
    });
    // The rest of the bookkeeping is written together or not at all.
    expect(memory.rows(recruitmentFollowUpTasks)).toEqual([]);
    expect(
      memory.rows(recruitmentAuditLogs).filter(row => row.action === "email")
    ).toEqual([]);
    expect(
      memory.rows(cvApplications).find(row => row.id === accepted.id)!
        .last_contacted_at
    ).toBeNull();
    // The batch Resend refused for c2's address, then each email alone, under its recipient's key.
    expect(state.keys).toEqual([
      campaignBatchIdempotencyKey(result.campaignId, [
        acceptedRecipient!.id as number,
        failedRecipient!.id as number,
      ]),
      `campaign-${result.campaignId}-recipient-${acceptedRecipient!.id}`,
      `campaign-${result.campaignId}-recipient-${failedRecipient!.id}`,
    ]);

    // The retry sends only the email Resend refused, under the same key; c1 gets nothing more.
    state.failFor.clear();
    state.keys = [];
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 1, sent: 1, failed: 0 });
    expect(state.sentTo).toEqual(["c1@test.local", "c2@test.local"]);
    expect(state.keys).toEqual([
      `campaign-${result.campaignId}-recipient-${failedRecipient!.id}`,
    ]);
    expect(failedRecipient).toMatchObject({
      delivery_status: "sent",
      provider_email_id: "email-2",
      error: null,
    });
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
    expect(
      memory.rows(recruitmentFollowUpTasks).map(row => row.application_id)
    ).toEqual([failing.id, failing.id]);
    expect(
      memory
        .rows(recruitmentAuditLogs)
        .filter(row => row.action === "email")
        .map(row => row.application_id)
    ).toEqual([failing.id]);
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 0, sent: 0 });
  });

  it("un email accepté dont même le destinataire ne s’enregistre pas reste « queued » ; repris 10 minutes plus tard sous la même clé, il ne repart pas (DATA-05, EXPL-08)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-08T10:00:00.000Z"));
    const candidate = seedCandidate(1);
    // The batch, then the recipient alone, are refused after Resend accepted the email.
    memory.failNext(
      /^update "recruitment_campaign_recipients" set "delivery_status" = \$1, "provider_email_id"/,
      2
    );
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [candidate.id as number],
      confirmed: true,
    });
    error.mockRestore();
    expect(result).toMatchObject({ total: 1, sent: 1, failed: 0 });
    expect(memory.rows(recruitmentCampaignRecipients)[0]).toMatchObject({
      delivery_status: "queued",
      provider_email_id: null,
      error: null,
    });
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 0, sent: 0 });
    expect(state.sentTo).toEqual(["c1@test.local"]);
    // A retry with nothing to send leaves the campaign sent, not « failed ».
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });

    // Ten minutes later it is taken up again: the same email under the same key, Resend's
    // first answer comes back, and the provider's id is recorded at last.
    vi.setSystemTime(new Date("2026-11-08T10:11:00.000Z"));
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 1, sent: 1, failed: 0 });
    expect(state.keys).toEqual([
      `campaign-${result.campaignId}-recipient-${memory.rows(recruitmentCampaignRecipients)[0]!.id}`,
      `campaign-${result.campaignId}-recipient-${memory.rows(recruitmentCampaignRecipients)[0]!.id}`,
    ]);
    expect(state.sentTo).toEqual(["c1@test.local"]);
    expect(memory.rows(recruitmentCampaignRecipients)[0]).toMatchObject({
      delivery_status: "sent",
      provider_email_id: "email-1",
    });
  });

  it("une relance compte comme envoyé le destinataire resté « queued » après l’acceptation de son email (DATA-05)", async () => {
    const accepted = seedCandidate(1);
    const failing = seedCandidate(2);
    state.failFor = new Set(["c2@test.local"]);
    // c1's email is accepted, then both its recordings are refused; Resend refuses c2's.
    memory.failNext(
      /^update "recruitment_campaign_recipients" set "delivery_status" = \$1, "provider_email_id"/,
      2
    );
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [accepted.id as number, failing.id as number],
      confirmed: true,
    });
    error.mockRestore();
    expect(result).toMatchObject({ total: 2, sent: 1, failed: 1 });
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "partially_sent",
    });

    state.failFor.clear();
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 1, sent: 1, failed: 0 });
    expect(state.sentTo).toEqual(["c1@test.local", "c2@test.local"]);
    expect(
      Object.fromEntries(
        memory
          .rows(recruitmentCampaignRecipients)
          .map(row => [row.recipient_email, row.delivery_status])
      )
    ).toEqual({ "c1@test.local": "queued", "c2@test.local": "sent" });
    // Every email went out: the campaign is sent.
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
  });

  it("un destinataire dont le jeton de désinscription ne s’enregistre pas reste « failed », sans email, et une relance l’envoie sous sa clé (DATA-05)", async () => {
    const blocked = seedCandidate(1);
    // c2 already has its token: nothing to record for it.
    const served = seedCandidate(2, {
      marketing_unsubscribe_token: "b".repeat(32),
    });
    const unsubscribeTokenWrite =
      /^update "cv_applications" set "marketing_unsubscribe_token"/;
    // c1's token is refused before anything is sent, at the send then at the first retry.
    memory.failNext(unsubscribeTokenWrite);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "selected",
      selectedIds: [blocked.id as number, served.id as number],
      confirmed: true,
    });
    expect(result).toMatchObject({ total: 2, sent: 1, failed: 1 });
    expect(state.sentTo).toEqual(["c2@test.local"]);
    const recipient = memory
      .rows(recruitmentCampaignRecipients)
      .find(row => row.recipient_email === "c1@test.local")!;
    // A stable reason, not the query and its parameters.
    expect(recipient).toMatchObject({
      delivery_status: "failed",
      error: "unsubscribe_token_not_recorded",
      provider_email_id: null,
    });
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "partially_sent",
    });

    // Refused again at the retry: « failed » again, never left « queued » and counted as served.
    memory.failNext(unsubscribeTokenWrite);
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 1, sent: 0, failed: 1 });
    // Logged at each refusal, by the error's name only: neither the query nor
    // the tokens it carried (inspected, so that an Error object counts too).
    // The application's id is the WHERE's parameter, after the token and updatedAt.
    const refusedTokens = memory.statements
      .filter(
        statement =>
          unsubscribeTokenWrite.test(statement.sql) &&
          statement.params.at(-1) === blocked.id
      )
      .map(statement => String(statement.params[0]));
    expect(refusedTokens).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Unsubscribe tokens not recorded"),
      expect.objectContaining({ error: "Error" })
    );
    const logged = inspect(error.mock.calls, { depth: null });
    expect(logged).not.toContain("Failed query");
    for (const token of refusedTokens) expect(logged).not.toContain(token);
    error.mockRestore();
    expect(state.sentTo).toEqual(["c2@test.local"]);
    expect(recipient).toMatchObject({
      delivery_status: "failed",
      error: "unsubscribe_token_not_recorded",
    });
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "partially_sent",
    });

    // The token recorded at last, the email goes out under the recipient's own key.
    state.keys = [];
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: result.campaignId,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 1, sent: 1, failed: 0 });
    expect(state.sentTo).toEqual(["c2@test.local", "c1@test.local"]);
    expect(state.keys).toEqual([
      `campaign-${result.campaignId}-recipient-${recipient.id}`,
    ]);
    expect(recipient).toMatchObject({ delivery_status: "sent", error: null });
    expect(
      memory.rows(cvApplications).find(row => row.id === blocked.id)!
        .marketing_unsubscribe_token
    ).toMatch(/^[0-9a-f]{32}$/);
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      status: "sent",
    });
  });

  it("une campagne part une fois par adresse, majuscules comprises, sur sa candidature la plus récente, comme l’aperçu la liste (REC-2)", async () => {
    // The same person: the standard pathway, VVIP, and other target countries.
    seedCandidate(1, {
      email: "same@test.local",
      createdAt: "2026-10-01 09:00:00.000",
    });
    const latest = seedCandidate(2, {
      email: "Same@test.local",
      specialty: "[VVIP / Offshore] Anesthésie",
      createdAt: "2026-11-02 09:00:00.000",
    });
    seedCandidate(3, {
      email: "same@test.local",
      target_countries: '["Suisse"]',
      createdAt: "2026-10-15 09:00:00.000",
    });
    const other = seedCandidate(4);

    const preview = await admin().admin.recruitment.campaigns.previewAudience({
      mode: "all_eligible",
    });
    expect(preview.map(candidate => candidate.id).sort()).toEqual(
      [latest.id, other.id].sort()
    );
    const result = await admin().admin.recruitment.campaigns.send({
      title: "Offre test",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr",
      mode: "all_eligible",
      confirmed: true,
    });
    expect(result).toMatchObject({ total: 2, sent: 2, failed: 0 });
    expect([...state.sentTo].sort()).toEqual([
      "Same@test.local",
      "c4@test.local",
    ]);
    expect(memory.rows(recruitmentCampaigns)[0]).toMatchObject({
      recipient_count: 2,
    });
    expect(
      memory
        .rows(recruitmentCampaignRecipients)
        .map(row => row.application_id)
        .sort()
    ).toEqual([latest.id, other.id].sort());

    // Selected by hand, the three applications still make one recipient.
    state.sentTo = [];
    await expect(
      admin().admin.recruitment.campaigns.send({
        title: "Offre test",
        subject: "Offre Dubaï",
        body: "Une mission à Dubaï, répondez par email.",
        language: "fr",
        mode: "selected",
        selectedIds: memory
          .rows(cvApplications)
          .filter(row => row.id !== other.id)
          .map(row => row.id as number),
        confirmed: true,
      })
    ).resolves.toMatchObject({ total: 1, sent: 1 });
    expect(state.sentTo).toEqual(["Same@test.local"]);
  });

  it("n’écrit plus à une adresse désinscrite ou en rebond sur une autre de ses candidatures avant le 13 décembre 2026, ni en campagne ni en relance ; une candidature envoyée depuis, case cochée, la réinscrit (REC-2)", async () => {
    const applications = {
      // Unsubscribed on one application only, as before the fix.
      unsubscribed: seedCandidate(1, {
        email: "parti@test.local",
        marketing_consent: 0,
        marketing_unsubscribed_at: "2026-11-01 10:00:00.000",
        createdAt: "2026-09-01 09:00:00.000",
      }),
      siblingBefore: seedCandidate(2, {
        email: "PARTI@test.local",
        createdAt: "2026-10-01 09:00:00.000",
      }),
      // Bounced on one application only.
      bounced: seedCandidate(3, {
        email: "rebond@test.local",
        marketing_consent: 0,
        marketing_suppressed_at: "2026-11-05 10:00:00.000",
        createdAt: "2026-09-01 09:00:00.000",
      }),
      bouncedSibling: seedCandidate(4, {
        email: "rebond@test.local",
        createdAt: "2026-09-02 09:00:00.000",
      }),
      // Sent after the unsubscription, the consent box ticked again.
      resubscribed: seedCandidate(5, {
        email: "parti@test.local",
        createdAt: "2026-11-20 09:00:00.000",
      }),
      other: seedCandidate(6),
    };
    const preview = await admin().admin.recruitment.campaigns.previewAudience({
      mode: "all_eligible",
    });
    expect(preview.map(candidate => candidate.id).sort()).toEqual(
      [applications.resubscribed.id, applications.other.id].sort()
    );
    await expect(
      admin().admin.recruitment.campaigns.send({
        title: "Offre test",
        subject: "Offre Suisse",
        body: "Une mission à Genève, répondez par email.",
        language: "fr",
        mode: "selected",
        selectedIds: [
          applications.siblingBefore.id as number,
          applications.bouncedSibling.id as number,
          applications.other.id as number,
        ],
        confirmed: true,
      })
    ).resolves.toMatchObject({ total: 1, sent: 1 });
    expect(state.sentTo).toEqual(["c6@test.local"]);

    // A campaign sent before the fix, whose recipients failed: the addresses
    // that withdrew on another application are skipped, not retried.
    const [campaign] = memory.seed(recruitmentCampaigns, [
      {
        title: "Ancienne offre",
        subject: "Offre",
        body: "Une mission, répondez par email.",
        language: "fr",
        audience_mode: "all_eligible",
        recipient_count: 3,
        status: "partially_sent",
        created_by_open_id: "user_owner",
      },
    ]);
    memory.seed(
      recruitmentCampaignRecipients,
      [
        applications.siblingBefore,
        applications.bouncedSibling,
        applications.resubscribed,
      ].map(application => ({
        campaign_id: campaign!.id,
        application_id: application.id,
        recipient_email: application.email,
        delivery_status: "failed",
        error: "fetch failed",
      }))
    );
    state.sentTo = [];
    await expect(
      admin().admin.recruitment.campaigns.retryFailed({
        campaignId: campaign!.id as number,
        confirmed: true,
      })
    ).resolves.toMatchObject({ attempted: 3, sent: 1, skipped: 2 });
    expect(state.sentTo).toEqual(["parti@test.local"]);
  });

  it(
    "l’aperçu d’une campagne à tous les éligibles lit les désinscriptions dans sa requête, sans un paramètre par adresse que PostgreSQL limite à 65 535 (REC-2)",
    async () => {
      for (let index = 1; index <= 250; index += 1) seedCandidate(index);
      const before = memory.statements.length;
      const preview = await admin().admin.recruitment.campaigns.previewAudience(
        {
          mode: "all_eligible",
        }
      );
      expect(preview).toHaveLength(200);
      const reads = memory.statements
        .slice(before)
        .filter(statement => statement.sql.includes('from "cv_applications"'));
      expect(reads).toHaveLength(1);
      expect(reads[0]!.params.length).toBeLessThan(10);
    },
    LARGE_AUDIENCE_TEST_TIMEOUT_MS
  );

  it.each([
    { mode: "all_eligible" as const },
    { mode: "filtered" as const, specialty: "Anesthésie" },
  ])(
    "une campagne $mode à plus de 200 éligibles part aux 200 profils de son aperçu, pas aux 200 premières lignes lues (D4)",
    async audienceInput => {
      // 250 eligible addresses; the 50 most recent have the best verified score.
      const start = Date.parse("2026-01-01T00:00:00.000Z");
      const candidates = Array.from({ length: 250 }, (_, index) =>
        seedCandidate(index + 1, {
          createdAt: new Date(start + (index + 1) * 60_000),
          ...(index >= 200
            ? {
                ai_score: 90,
                analysis_prompt_version: RECRUITMENT_ANALYSIS_PROMPT_VERSION,
              }
            : {}),
        })
      );
      const preview =
        await admin().admin.recruitment.campaigns.previewAudience(
          audienceInput
        );
      // The best verified scores first, then the most recent applications.
      expect(preview.map(candidate => candidate.id)).toEqual(
        candidates
          .slice(50)
          .reverse()
          .map(candidate => candidate.id)
      );

      const result = await admin().admin.recruitment.campaigns.send({
        title: "Offre test",
        subject: "Offre Suisse",
        body: "Une mission à Genève, répondez par email.",
        language: "fr",
        ...audienceInput,
        confirmed: true,
      });
      expect(result).toMatchObject({ total: 200, sent: 200, failed: 0 });
      expect(state.batchSizes).toEqual([100, 100]);
      const byId = (a: number, b: number) => a - b;
      expect(
        memory
          .rows(recruitmentCampaignRecipients)
          .map(row => row.application_id as number)
          .sort(byId)
      ).toEqual(preview.map(candidate => candidate.id).sort(byId));
      expect([...state.sentTo].sort()).toEqual(
        preview.map(candidate => candidate.email).sort()
      );
    },
    LARGE_AUDIENCE_TEST_TIMEOUT_MS
  );

  it(
    "départage par leur id, la plus récente d’abord, les candidatures de même score et de même date : l’aperçu et l’envoi coupent la 200e place au même endroit (D4)",
    async () => {
      const candidates = Array.from({ length: 250 }, (_, index) =>
        seedCandidate(index + 1, { createdAt: "2026-01-01 00:00:00.000" })
      );
      const preview = await admin().admin.recruitment.campaigns.previewAudience(
        {
          mode: "all_eligible",
        }
      );
      expect(preview.map(candidate => candidate.id)).toEqual(
        candidates
          .slice(50)
          .reverse()
          .map(candidate => candidate.id)
      );

      await expect(
        admin().admin.recruitment.campaigns.send({
          title: "Offre test",
          subject: "Offre Suisse",
          body: "Une mission à Genève, répondez par email.",
          language: "fr",
          mode: "all_eligible",
          confirmed: true,
        })
      ).resolves.toMatchObject({ total: 200, sent: 200, failed: 0 });
      const byId = (a: number, b: number) => a - b;
      expect(
        memory
          .rows(recruitmentCampaignRecipients)
          .map(row => row.application_id as number)
          .sort(byId)
      ).toEqual(preview.map(candidate => candidate.id).sort(byId));
    },
    LARGE_AUDIENCE_TEST_TIMEOUT_MS
  );

  it("l’aperçu d’une campagne ne renvoie au navigateur que les champs qu’il affiche, jamais le jeton de désinscription (D4)", async () => {
    const token = "a".repeat(32);
    const scored = seedCandidate(1, {
      marketing_unsubscribe_token: token,
      ai_score: 80,
      analysis_prompt_version: RECRUITMENT_ANALYSIS_PROMPT_VERSION,
    });
    const unscored = seedCandidate(2, {
      marketing_unsubscribe_token: "b".repeat(32),
    });
    for (const audienceInput of [
      { mode: "all_eligible" as const },
      { mode: "filtered" as const, minimumScore: 50 },
      {
        mode: "selected" as const,
        selectedIds: [scored.id as number, unscored.id as number],
      },
    ]) {
      const preview =
        await admin().admin.recruitment.campaigns.previewAudience(
          audienceInput
        );
      expect(preview.length).toBeGreaterThan(0);
      for (const candidate of preview)
        expect(Object.keys(candidate).sort()).toEqual([
          "aiScore",
          "email",
          "firstName",
          "id",
          "lastName",
          "specialty",
        ]);
      expect(JSON.stringify(preview)).not.toMatch(/a{32}|b{32}/);
    }
  });

  it("le vivier, son export et le compte du tableau de bord laissent de côté, comme les campagnes, une adresse désinscrite ou en rebond sur une autre de ses candidatures avant le 13 décembre 2026 (REC-2)", async () => {
    // Withdrawn on one application only, as before the fix.
    seedCandidate(1, {
      email: "parti@test.local",
      marketing_consent: 0,
      marketing_unsubscribed_at: "2026-11-01 10:00:00.000",
      createdAt: "2026-09-01 09:00:00.000",
    });
    const siblingBefore = seedCandidate(2, {
      email: "PARTI@test.local",
      createdAt: "2026-10-01 09:00:00.000",
    });
    seedCandidate(3, {
      email: "rebond@test.local",
      marketing_consent: 0,
      marketing_suppressed_at: "2026-11-05 10:00:00.000",
      createdAt: "2026-09-01 09:00:00.000",
    });
    const bouncedSibling = seedCandidate(4, {
      email: "rebond@test.local",
      createdAt: "2026-09-02 09:00:00.000",
    });
    // Sent after the unsubscription, the consent box ticked again.
    const resubscribed = seedCandidate(5, {
      email: "parti@test.local",
      createdAt: "2026-11-20 09:00:00.000",
    });
    const other = seedCandidate(6);

    const pool = await admin().admin.recruitment.pool.list();
    expect(pool.map(candidate => candidate.id).sort()).toEqual(
      [resubscribed.id, other.id].sort()
    );
    expect(
      (await admin().admin.recruitment.dashboard())!.candidateStats
    ).toMatchObject({ total: 6, marketingEligible: 2 });

    const exported = await admin().admin.recruitment.exportCsv({
      type: "pool",
      candidateIds: [
        siblingBefore.id as number,
        bouncedSibling.id as number,
        other.id as number,
      ],
    });
    expect(exported.count).toBe(1);
    expect(exported.csv).toContain("c6@test.local");
    expect(exported.csv).not.toMatch(/parti@|rebond@/i);
    await expect(
      admin().admin.recruitment.exportCsv({
        type: "pool",
        candidateIds: [siblingBefore.id as number],
      })
    ).rejects.toThrow(
      "Aucun des candidats sélectionnés ne peut plus être exporté (refusé, archivé ou désinscrit)."
    );
  });

  it("rapporte l’issue réelle d’une relance d’analyse ou de copie Drive (ADM-REC-02, ADM-DRIVE-01)", () => {
    expect(
      reanalysisOutcome(
        { alreadyRunning: false },
        { processed: 1, results: [{ completed: true, needsReview: false }] }
      )
    ).toEqual({ outcome: "completed", error: null });
    expect(
      reanalysisOutcome(
        { alreadyRunning: false },
        {
          processed: 1,
          results: [
            {
              completed: false,
              retry: true,
              error: "Failed after 2 attempts. GatewayInternalServerError",
            },
          ],
        }
      )
    ).toEqual({
      outcome: "retry_scheduled",
      error: "Failed after 2 attempts. GatewayInternalServerError",
    });
    expect(
      reanalysisOutcome(
        { alreadyRunning: false },
        {
          processed: 1,
          results: [
            {
              completed: false,
              retry: false,
              error: "cv_validation_pdf_encrypted",
            },
          ],
        }
      ).outcome
    ).toBe("failed");
    expect(
      reanalysisOutcome({ alreadyRunning: true }, { processed: 0, results: [] })
        .outcome
    ).toBe("already_running");
    expect(
      driveRetryOutcome(
        { alreadyCompleted: false, alreadyRunning: false },
        {
          processed: 1,
          results: [
            {
              completed: false,
              retry: true,
              error: "google_drive_token_invalid_grant",
            },
          ],
        }
      )
    ).toEqual({
      outcome: "retry_scheduled",
      error: "google_drive_token_invalid_grant",
    });
    expect(
      driveRetryOutcome(
        { alreadyCompleted: false, alreadyRunning: false },
        { processed: 0, waitingForAuthorization: true, results: [] }
      ).outcome
    ).toBe("not_connected");
    expect(
      driveRetryOutcome(
        { alreadyCompleted: false, alreadyRunning: false },
        { processed: 1, results: [{ completed: true }] }
      ).outcome
    ).toBe("completed");
  });

  it("la shortlist exportée pour un employeur ne contient pas le score IA ; l’export interne du vivier le garde (LEGAL-22)", async () => {
    const shortlisted = seedCandidate(1, {
      ai_score: 91,
      analysis_prompt_version: RECRUITMENT_ANALYSIS_PROMPT_VERSION,
    });
    seedCandidate(2, {
      ai_score: 40,
      analysis_prompt_version: RECRUITMENT_ANALYSIS_PROMPT_VERSION,
    });
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-EXPORT-1",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Suisse",
      },
    ]);
    memory.seed(clientBriefCandidates, [
      {
        brief_id: brief!.id,
        application_id: shortlisted.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      },
    ]);
    const shortlist = await admin().admin.recruitment.exportCsv({
      type: "shortlist",
      briefId: brief!.id as number,
    });
    const [shortlistHeader, ...shortlistRows] = shortlist.csv.split("\n");
    expect(shortlist.count).toBe(1);
    expect(shortlistHeader).not.toContain("Score IA");
    expect(shortlistRows[0]).toContain("c1@test.local");
    expect(shortlistRows[0]).not.toContain("91");
    const pool = await admin().admin.recruitment.exportCsv({
      type: "pool",
      candidateIds: [shortlisted.id as number],
    });
    expect(pool.csv.split("\n")[0]).toContain("Score IA");
    expect(pool.csv).toContain('"91"');
  });

  it("exporte un numéro international avec « 00 » au lieu du « + », sans apostrophe, et garde la protection des autres colonnes (ADM-26)", async () => {
    const grouped = seedCandidate(1, {
      phone: "+216 51 000 010",
      availability: '=HYPERLINK("https://example.test")',
    });
    const compact = seedCandidate(2, {
      phone: "+21651000010",
      mobility: "-1+1",
    });
    const national = seedCandidate(3, { phone: "06 12 34 56 78" });
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-1",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(clientBriefCandidates, [
      {
        brief_id: brief!.id,
        application_id: compact.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      },
    ]);
    const cells = (csv: string, email: string, column: string) => {
      const [header, ...rows] = csv.split("\n");
      const row = rows.find(line => line.includes(email))!;
      return row.split(";")[header!.split(";").indexOf(`"${column}"`)];
    };

    const pool = await admin().admin.recruitment.exportCsv({
      type: "pool",
      candidateIds: [
        grouped.id as number,
        compact.id as number,
        national.id as number,
      ],
    });
    expect(cells(pool.csv, "c1@test.local", "Téléphone")).toBe(
      '"00216 51 000 010"'
    );
    // Without spaces, its « 00 » set apart so that a spreadsheet keeps it as text.
    expect(cells(pool.csv, "c2@test.local", "Téléphone")).toBe(
      '"00 21651000010"'
    );
    expect(cells(pool.csv, "c3@test.local", "Téléphone")).toBe(
      '"06 12 34 56 78"'
    );
    expect(pool.csv).not.toContain("'+");
    expect(cells(pool.csv, "c1@test.local", "Disponibilité")).toBe(
      '"\'=HYPERLINK(""https://example.test"")"'
    );
    expect(cells(pool.csv, "c2@test.local", "Mobilité")).toBe('"\'-1+1"');

    const shortlist = await admin().admin.recruitment.exportCsv({
      type: "shortlist",
      briefId: brief!.id as number,
    });
    expect(cells(shortlist.csv, "c2@test.local", "Téléphone")).toBe(
      '"00 21651000010"'
    );
  });

  it("exporte en texte un numéro saisi sans « + » qu’un tableur lirait comme un nombre ou une date, zéros de tête compris (ADM-26)", async () => {
    // Calc in French reads each of these as a number (612345678, 21651000010, 51000010) or a date (12/06/34).
    const typed = {
      "0612345678": "06 12 34 56 78",
      "0021651000010": "00 21651000010",
      "21651000010": "2 16 51 00 00 10",
      // Several runs of digits: every space and every sign typed between two digits kept, the first space doubled or a space
      // after the first sign, which neither number nor date has.
      "51 000 010": "51  000 010",
      "06-12-34": "06- 12-34",
      // Already text: left as typed, a « + » aside.
      "+1-202-555-0143": "001-202-555-0143",
      "07911 123456": "07911 123456",
      "(0)6 12 34 56 78": "(0)6 12 34 56 78",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-2",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("exporte en texte tout numéro de chiffres et de signes que Calc lirait comme un nombre, en français, anglais ou allemand, « 00 » compris (ADM-26)", async () => {
    // Read as numbers by LibreOffice Calc before: in French, a first group of any length then groups of three
    // (34612345678, its « 00 » lost); in all three, parentheses (-612345678), a final dot in English, a fraction.
    // Grouped by three, every space kept and the first doubled, with which no spreadsheet groups: the groups cannot be
    // told from a number and its extension (« 0612 345 678 913 »).
    const typed = {
      "+34 612 345 678": "0034  612 345 678",
      "+351 912 345 678": "00351  912 345 678",
      "+971 501 234 567": "00971  501 234 567",
      "0033 612 345 678": "0033  612 345 678",
      "0612 345 678": "0612  345 678",
      "0661 234 567": "0661  234 567",
      "(0612345678)": "06 12 34 56 78",
      "0612345678.": "06 12 34 56 78",
      "0612345678-": "06 12 34 56 78",
      // A fraction: its « / » and its « , » kept.
      "0612 34/56": "06 12 34 / 56",
      "126,465/103": "126,465 / 1 03",
      "+123": "0 01 23",
      "06": "'06",
      "6E12": "'6E12",
      // Text already, left as typed: groups Calc does not read as thousands, two numbers, a « (0) ».
      "+216 51 000 010": "00216 51 000 010",
      "+33 (0)6 12 34 56 78": "0033 (0)6 12 34 56 78",
      "0612345678 / 0698765432": "0612345678 / 0698765432",
      "0612345678/0698765432": "0612345678/0698765432",
      "+1-202-555-0143": "001-202-555-0143",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-3",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde séparés plusieurs numéros saisis dans le même champ que Calc lirait comme un nombre, « / » ou « , » entre eux, et laisse tels que saisis ceux qu’il garde en texte (ADM-26)", async () => {
    // Set apart as a whole, « 0612345678,0698765432 » gave « 06 12 34 56 78 06 98 76 54 32 », one number of twenty digits.
    const typed = {
      // Read by Calc as a decimal or a fraction: each number written as it would be alone, their separator kept.
      "0612345678,0698765432": "06 12 34 56 78, 06 98 76 54 32",
      "+33612345678,0033698765432": "00 33612345678, 00 33698765432",
      "0612 345 678,0698765432": "0612  345 678, 06 98 76 54 32",
      "0033 612345678 / 0612348024": "0033 612345678 / 06 12 34 80 24",
      // Text in Calc, left as typed: dots between pairs, two decimal signs, spaces around the separator.
      "06.12.34.56.78 / 06.98.76.54.32": "06.12.34.56.78 / 06.98.76.54.32",
      "06.12.34.56.78/06.98.76.54.32": "06.12.34.56.78/06.98.76.54.32",
      "0471.23.45.67 / 0498.76.54.32": "0471.23.45.67 / 0498.76.54.32",
      "6.71.23.45.67 / 6.71.23.45.69": "6.71.23.45.67 / 6.71.23.45.69",
      "0612345678,0698765432,0123456789": "0612345678,0698765432,0123456789",
      "0612345678 / 0698765432": "0612345678 / 0698765432",
      "06 12 34 56 78 / 06 98 76 54 32": "06 12 34 56 78 / 06 98 76 54 32",
      "06.12.34.56.78, 06.98.76.54.32": "06.12.34.56.78, 06.98.76.54.32",
      // A number of six digits and its variant, a fraction: their « / » and « , » kept.
      "0612 34/56": "06 12 34 / 56",
      "126,465/103": "126,465 / 1 03",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-4",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde le « / » de la variante courte d’un numéro sans couper un numéro unique après son indicatif de zone, et laisse tel que saisi un séparateur en trop (ADM-26)", async () => {
    const typed = {
      // Read by Calc as fractions: the number set apart, its variant after the « / », not run into it or its pairs shifted (« 0 61 23 45 67 89 »).
      "0661 234567/91": "06 61 23 45 67 / 91",
      "06 12345678/9": "06 12 34 56 78 / 9",
      // « 00 33612345678 / 02 » would be a fraction too.
      "0033 612345678/02": "0033612345678 / 02",
      // One number, « / » after its area code: country and area codes are not a number of their own, its « / » and its space
      // kept, the run that forms a number of its own set apart, or else its « 00 », which makes no fraction.
      "+49 151/23456789": "0049 151/23 45 67 89",
      "+43 664/1234567": "0043 664/1 23 45 67",
      "+49 33203/12345": "00 49 33203/12345",
      "+961 312345/6": "00961 31 23 45/6",
      // Text in Calc, left as typed: a separator typed at the end or twice, dots between pairs, no date has a part of seven digits.
      "06.12.34.56.78 / 06.98.76.54.32 /": "06.12.34.56.78 / 06.98.76.54.32 /",
      "0612345678,0698765432,": "0612345678,0698765432,",
      ",0612345678,0698765432": ",0612345678,0698765432",
      "06.12.34.56.78,,06.98.76.54.32": "06.12.34.56.78,,06.98.76.54.32",
      "06.12.34.56.78/79": "06.12.34.56.78/79",
      "0471.23.45.67/68": "0471.23.45.67/68",
      "0033.6.12.34.56.78 / 02": "0033.6.12.34.56.78 / 02",
      "06 12 34 56 78/79": "06 12 34 56 78/79",
      "0612345678-79": "0612345678-79",
      "01/5123456": "01/5123456",
      // Read by Calc as a number, spaces inside its parentheses, or as a date of a negative year, its signs kept.
      "( 0612345678 )": "06 12 34 56 78",
      "6/8/-72": "6/ 8/-72",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-5",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("laisse tel que saisi un numéro international entre parenthèses, que Calc garde en texte, et met à part les chiffres de celui qu’il lit comme un nombre (ADM-26)", async () => {
    const typed = {
      // Text in Calc in English, French and German: left as typed, not « 3 36 12 34 56 78 » nor « 00 33612345678 ».
      "(+33612345678)": "(+33612345678)",
      "( +33612345678 )": "( +33612345678 )",
      "(+34 612 345 678)": "(+34 612 345 678)",
      "(+33.6.12.34.56.78)": "(+33.6.12.34.56.78)",
      "(+21651000010)": "(+21651000010)",
      "(+33.6.12.34.56.78/79)": "(+33.6.12.34.56.78/79)",
      "(+961 312345/6)": "(+961 312345/6)",
      "(+33) 6 12 34 56 78": "(+33) 6 12 34 56 78",
      // Read as a negative number, or a formula: the same number with « 00 », set apart.
      "(0033612345678)": "00 33612345678",
      "+33612345678": "00 33612345678",
      "-(+33612345678)": "00 33612345678",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-6",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("ne réécrit un numéro que si Calc le lit comme un nombre, et garde alors la virgule et le poste qui la suit ; le signe moins U+2212 compris (ADM-26)", async () => {
    // The extension was run into the number, its pairs shifted: « 0471234567,802 » gave « 0 47 12 34 56 78 02 », « +33471234567,802 »
    // « 00 33471234567802 », even when Calc kept the typed value as text (« 0612345678, 913 » gave « 0 61 23 45 67 89 13 »).
    const typed = {
      // Read by Calc as a number: the number written as it would be alone, then its comma and its extension as typed.
      "0471234567,802": "04 71 23 45 67, 802",
      "+33471234567,802": "00 33471234567, 802",
      "0612345678,5": "06 12 34 56 78, 5",
      "+12025550143,123": "00 12025550143, 123",
      "0471 234 567,802": "0471  234 567, 802",
      "0471234567,802,913": "04 71 23 45 67, 802, 913",
      // Text in Calc, left as typed: a space or a second comma after the comma.
      "0471234567, 802": "0471234567, 802",
      "0612345678, 913": "0612345678, 913",
      "+33612345678,,802": "0033612345678,,802",
      "0471 234 567, 802": "0471 234 567, 802",
      "+32 471 234 567, 802": "0032 471 234 567, 802",
      "06.12.34.56.78, 913": "06.12.34.56.78, 913",
      "04 71 23 45 67, 802": "04 71 23 45 67, 802",
      // The minus sign U+2212 of a word processor, before or after the number, which Calc reads as « - » (-612345678).
      "\u22120612345678": "06 12 34 56 78",
      "0612345678\u2212": "06 12 34 56 78",
      "\u2212 0612345678": "06 12 34 56 78",
      "0612345678 \u2212": "06 12 34 56 78",
      // Text in Calc, left as typed: U+2212 between pairs, dots between pairs, a month above 12.
      "06\u221212\u221234\u221256\u221278":
        "06\u221212\u221234\u221256\u221278",
      "06.12.34.56.78": "06.12.34.56.78",
      "0471.23.45.67": "0471.23.45.67",
      "202.555.0143": "202.555.0143",
      "98/123 456": "98/123 456",
      "0471-23-45": "0471-23-45",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-7",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde l’espace et le groupe de trois chiffres qu’un numéro entier suivi de son poste fait lire comme un nombre en français, sans décaler ses paires (ADM-26)", async () => {
    // Calc in French read « 0612345678 913 » as 612345678913, and the export ran the extension into the number, its pairs
    // shifted: « 0 61 23 45 67 89 13 »; « +33471234567 802 » gave « 00 33471234567802 ».
    const typed = {
      // Read as a number in French: the number written as it would be alone, then its space and its groups as typed.
      "0612345678 913": "06 12 34 56 78 913",
      "0471234567 802": "04 71 23 45 67 802",
      "+33471234567 802": "00 33471234567 802",
      "0612345678\u00a0913": "06 12 34 56 78\u00a0913",
      "+12025550143 123": "00 12025550143 123",
      "0791234567 132": "07 91 23 45 67 132",
      "0471234594 612 345 678": "04 71 23 45 94 612 345 678",
      "(0612345678 913)": "06 12 34 56 78 913",
      "0612345678 913/14": "06 12 34 56 78 913 / 14",
      "0612345678 913,802": "06 12 34 56 78 913, 802",
      // A number grouped by three from its start, its first part not a number on its own: every space kept, the first doubled.
      "0612 345 678": "0612  345 678",
      "0034 612 345 678": "0034  612 345 678",
      // Text in Calc, left as typed: an extension of fewer or more than three digits, pairs, a country code apart.
      "0612345678 12": "0612345678 12",
      "0612345678 8021": "0612345678 8021",
      "06 12 34 56 78 913": "06 12 34 56 78 913",
      "+32 471234567 802": "0032 471234567 802",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-8",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde l’espace et le poste qui suivent un numéro national compact de sept ou huit chiffres que le français lit comme un seul nombre, sans décaler ses paires (ADM-26)", async () => {
    // Calc in French read « 44123456 802 » as 44123456802, and the export ran the extension into the number, its pairs
    // shifted: « 4 41 23 45 68 02 »; « 03123456 986 » gave « 0 31 23 45 69 86 », « 6111234 915 » « 61 11 23 49 15 ».
    const typed = {
      // Qatar, Bahrain, Kuwait, Oman, Tunisia, Lebanon, Iceland: the number written as it would be alone, then its space and its groups as typed.
      "44123456 802": "44 12 34 56 802",
      "17123456 913": "17 12 34 56 913",
      "22123456 802": "22 12 34 56 802",
      "92123456 913": "92 12 34 56 913",
      "71123456 802": "71 12 34 56 802",
      "03123456 986": "03 12 34 56 986",
      "6111234 915": "6 11 12 34 915",
      "44123456 802": "44 12 34 56 802",
      "71123456 906": "71 12 34 56 906",
      "(44123456 802)": "44 12 34 56 802",
      "44123456 802 913": "44 12 34 56 802 913",
      "76123415 181 / 20": "76 12 34 15 181 / 20",
      "36123456 689,554": "36 12 34 56 689, 554",
      // An international number grouped by three after its country code, its space kept; a number alone or with its extension after a comma.
      "+9613123 456": "00 9613123 456",
      "+33612345 678": "00 33612345 678",
      "44123456": "44 12 34 56",
      "44123456,802": "44 12 34 56, 802",
      "+97444123456 802": "00 97444123456 802",
      // Text in Calc, left as typed: groups of four, a space after the trunk « 0 ».
      "4412 3456 802": "4412 3456 802",
      "0 44123456 802": "0 44123456 802",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-9",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde le « / » et la variante telle que saisie d’un numéro national de sept chiffres ou plus que Calc lirait comme une fraction (ADM-26)", async () => {
    // Calc reads « 6111 234/424 » as the fraction 6111 + 234/424, and the export ran the variant into the number: « 61 11 23 44 24 »;
    // the variant of a longer number was set apart by two from its end (« 0312 3426/844 » gave « 03 12 34 26 / 8 44 »).
    const typed = {
      // The number set apart, its « / » kept, its variant as typed.
      "6111 234/424": "6 11 12 34 / 424",
      "6111 234 / 424": "6 11 12 34 / 424",
      "555 0143/44": "5 55 01 43 / 44",
      "0612 345/678": "0 61 23 45 / 678",
      "0312 3426/844": "03 12 34 26 / 844",
      "0048 512345680/130": "0048512345680 / 130",
      "0661 234567/91": "06 61 23 45 67 / 91",
      // One number, « / » after its area code, kept as typed; a number of six digits and its variant.
      "+49 33203/12345": "00 49 33203/12345",
      "+961 312345/6": "00961 31 23 45/6",
      "0612 34/56": "06 12 34 / 56",
      // Text in Calc, left as typed: no integer before the number, groups of four after the « / ».
      "6111234/424": "6111234/424",
      "6111 234 / 4 24": "6111 234 / 4 24",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-10",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde le point et le poste qui suivent un numéro entier que Calc lit comme un nombre, décimal en anglais ou groupé en allemand, entre parenthèses ou non (ADM-26)", async () => {
    // Calc in English read « 0612345678.913 » as 612345678.913, in German as 612345678913, and the export dropped the dot, the pairs
    // shifted: « 0 61 23 45 67 89 13 »; « +33471234567.802 » gave « 00 33471234567802 ». Inside parentheses, a negative number in English
    // and German, the number before the dot, text on its own by its opening parenthesis, was kept as typed, the value so rejoined was the
    // typed one, and the export ran the extension into the number: « (44123456.802) » gave « 4 41 23 45 68 02 ».
    const typed = {
      // The number written as it would be alone, then its dot and its extension as typed.
      "0612345678.913": "06 12 34 56 78.913",
      "+33471234567.802": "00 33471234567.802",
      "44123456.802": "44 12 34 56.802",
      "0612345678.5": "06 12 34 56 78.5",
      "0612345678.0698765432": "06 12 34 56 78.06 98 76 54 32",
      // Likewise inside parentheses, the number written as it would be alone and without them, even if it is text on its own.
      "(44123456.802)": "44 12 34 56.802",
      "( 44123456.802 )": "44 12 34 56.802",
      "(0612345678.913)": "06 12 34 56 78.913",
      "(03123456.986)": "03 12 34 56.986",
      "(6111234.915)": "6 11 12 34.915",
      "(0033471234567.802)": "00 33471234567.802",
      "(0612345678.0698765432)": "06 12 34 56 78.06 98 76 54 32",
      // Controls: a comma and a space after the number keep the value text once rejoined, a « + » inside parentheses is text in Calc,
      // a single number inside parentheses.
      "(44123456,802)": "(44123456, 802)",
      "(44123456 802)": "44 12 34 56 802",
      "(+33471234567.802)": "(+33471234567.802)",
      "(0612345678)": "06 12 34 56 78",
      // Its « 00 » kept apart before a variant, which a decimal sign keeps from making a fraction.
      "+33471234567.802/3": "00 33471234567.802 / 3",
      // One number: grouped by dots, its dots kept and a space after the first; its country code before the dot; a dot at its end.
      "0612.345.678": "0612. 345.678",
      "671.234.567": "671. 234.567",
      "+2165100.0010": "00 2165100.0010",
      "0612345678.": "06 12 34 56 78",
      // Text in Calc, left as typed: dots between pairs, a space after the dot.
      "06.12.34.56.78": "06.12.34.56.78",
      "0612345678. 913": "0612345678. 913",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-11",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde chaque espace d’un numéro écrit par groupes de trois et suivi de son poste, que le français lit comme un seul nombre, sans coller le poste au numéro ni décaler ses paires (ADM-26)", async () => {
    // Calc in French read « 71 123 456 802 » as 71123456802, and the export set every digit apart by two from the end, the extension
    // run into the number and its pairs shifted: « 7 11 23 45 68 02 »; « 0612 345 678 913 » gave « 0 61 23 45 67 89 13 ». Where a number
    // ends among groups of three cannot be told from their form, so every space is kept, the first doubled, with which no spreadsheet groups.
    const typed = {
      // Tunisia, Lebanon, Spain, Saudi Arabia, 4-3-3: the value as typed, its first space doubled, the signs around it dropped.
      "71 123 456 802": "71  123 456 802",
      "71\u00a0123\u00a0456\u00a0802": "71\u00a0\u00a0123\u00a0456\u00a0802",
      "03 123 456 986": "03  123 456 986",
      "612 345 678 913": "612  345 678 913",
      "920 012 345 802": "920  012 345 802",
      "0612 345 678 913": "0612  345 678 913",
      "(71 123 456 802)": "71  123 456 802",
      "98 123 456 238-": "98  123 456 238",
      "+34 612 345 939 840-": "0034  612 345 939 840",
      // Its extension after a comma, the comma kept.
      "71 123 456,802": "71  123 456, 802",
      // Controls: a whole number then the groups as typed, a value Calc keeps as text.
      "71123456 802": "71 12 34 56 802",
      "0612345678 913": "06 12 34 56 78 913",
      "0471234594 612 345 678": "04 71 23 45 94 612 345 678",
      "+216 71 123 456 802": "00216 71 123 456 802",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-12",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde le séparateur d’un numéro de six chiffres suivi d’un poste, d’une variante ou d’un second numéro, chaque numéro écrit comme seul (Nouvelle-Calédonie, Wallis-et-Futuna, Saint-Pierre-et-Miquelon, Andorre, Luxembourg) (ADM-26)", async () => {
    // A number of six digits was no number of its own: Calc read « 281234,91 » as a decimal and the export dropped the comma, « 28 12 34 91 »;
    // « +687 281234/281372 », a fraction, gave « 00 687281234281372 », two numbers run into one.
    const typed = {
      // Its extension after a comma, a dot or a space, as typed.
      "281234,91": "28 12 34, 91",
      "(281234,91)": "(281234, 91)",
      "411234,60": "41 12 34, 60",
      "812725.3172": "81 27 25.3172",
      "721234.12": "72 12 34.12",
      "+352441234.12": "00 352441234.12",
      "281234 172": "28 12 34 172",
      "411234 802": "41 12 34 802",
      "(281934 953)": "28 19 34 953",
      // Its variant after a « / », as typed.
      "812 723/55": "81 27 23 / 55",
      "812 750 /52": "81 27 50 / 52",
      "+508 411234/237": "00508 41 12 34/237",
      // A second number, each written as it would be alone.
      "+687 281234/281372": "00687 281234 / 28 13 72",
      "+376 812277 / 812735": "00376 812277 / 81 27 35",
      "281234,0612345678": "28 12 34, 06 12 34 56 78",
      "441234,441234": "44 12 34, 44 12 34",
      "(812 626/0512345293)": "81 26 26 / 05 12 34 52 93",
      "812 345 / 0612345678": "812  345 / 06 12 34 56 78",
      // Controls: a number of seven digits and its variant or its extension.
      "6111 234/424": "6 11 12 34 / 424",
      "6111234 915": "6 11 12 34 915",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-13",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("garde l’espace entre un numéro entier et le poste ou le second numéro qui le suit avant le « / » d’une variante, chacun écrit comme seul, sans décaler ses paires ni coller deux numéros (ADM-26)", async () => {
    // Calc reads « 0612345678 5/6 » as the fraction 612345678 + 5/6, and the export set every digit before the « / » apart by two from the
    // end, the extension run into the number and its pairs shifted: « 0 61 23 45 67 85 / 6 »; with a « + », two numbers ran into one,
    // « +97444123712 55123456/7 » gave « 009744412371255123456 / 7 ».
    const typed = {
      // A whole number, an extension or a second number after a space, then a variant: each run as it would be alone, the spaces as typed.
      "0612345678 5/6": "06 12 34 56 78 5 / 6",
      "(0612345678 5/6)": "06 12 34 56 78 5 / 6",
      "0612345678 5 / 6": "06 12 34 56 78 5 / 6",
      "0612345678 5/6": "06 12 34 56 78 5 / 6",
      "0612345678  255/61": "06 12 34 56 78  255 / 61",
      "0145678901 21345/46": "01 45 67 89 01 21345 / 46",
      "71123456 5/6": "71 12 34 56 5 / 6",
      "44123456 1/2": "44 12 34 56 1 / 2",
      "281234 6/7": "28 12 34 6 / 7",
      "( 281234 6/7 )": "28 12 34 6 / 7",
      "0471234567 021234567/68": "04 71 23 45 67 0 21 23 45 67 / 68",
      "0612345678 0698765432/33": "06 12 34 56 78 06 98 76 54 32 / 33",
      "+97444123712 55123456/7": "0097444123712 55 12 34 56 / 7",
      "+97444123456 55123456 / 57": "0097444123456 55 12 34 56 / 57",
      "+33612345678 0145678901/02": "0033612345678 01 45 67 89 01 / 02",
      "+212661234567 0522123456/57": "00212661234567 05 22 12 34 56 / 57",
      // Its « 00 » kept apart, joined to it the number and its extension would make a fraction (« 0021671123456 7 / 8 »).
      "+21671123456 7/8": "00 21671123456 7 / 8",
      "+687281234 5/6": "00 687281234 5 / 6",
      // Controls: a first run that is no number of its own, a country code, groups of three, a second number after the « / ».
      "6111 234/424": "6 11 12 34 / 424",
      "0661 234567/91": "06 61 23 45 67 / 91",
      "0048 512345680/130": "0048512345680 / 130",
      "+33 612345678/79": "0033612345678 / 79",
      "0612345678 913/914": "06 12 34 56 78 913 / 914",
      "44123456 802/3": "44 12 34 56 802 / 3",
      "+687 281234/281372": "00687 281234 / 28 13 72",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-15",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("laisse tel que saisi ce que Calc ne lit pas comme une date : une espace entre deux suites de chiffres, des parenthèses, une ponctuation qu’il refuse, une année de deux chiffres en tête hors « - » (ADM-26)", async () => {
    // The spaces were removed before the date test: « 28.12.34 172 » was read as a date of the year 34172 and gave « 2 81 23 41 72 », the
    // extension run into the number; parentheses, a final comma and « 41.11.09 », a year first, gave « 28 12 34 » and « 41 11 09 ».
    const typed = {
      // Text in Calc in English, French and German: left as typed.
      "28.12.34 172": "28.12.34 172",
      "28-12-34 172": "28-12-34 172",
      "28/12/34 172": "28/12/34 172",
      "28.12.34\u00a0172": "28.12.34\u00a0172",
      "(28.12.34 172)": "(28.12.34 172)",
      "( 28.12.71 508 )": "( 28.12.71 508 )",
      "(28.12.34)": "(28.12.34)",
      "( 28.12.34 )": "( 28.12.34 )",
      "28.12.34,": "28.12.34,",
      "41.11.09": "41.11.09",
      "41.11.09,": "41.11.09,",
      "41/11/09": "41/11/09",
      "28 - 12 - 34": "28 - 12 - 34",
      "(+687 28.12.17)": "(+687 28.12.17)",
      "(+508 41.11.09)": "(+508 41.11.09)",
      // Read by Calc as dates: rewritten, every sign kept, a space after the first.
      "28.12.34": "28. 12.34",
      "28-12-34": "28- 12-34",
      "28/12/34": "28/ 12/34",
      "41-11-09": "41- 11-09",
      "12/06": "12/ 06",
    };
    const candidates = Object.keys(typed).map((phone, index) =>
      seedCandidate(index + 1, { phone })
    );
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-PHONE-14",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Qatar",
      },
    ]);
    memory.seed(
      clientBriefCandidates,
      candidates.map(candidate => ({
        brief_id: brief!.id,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const phones = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const column = header!.split(";").indexOf('"Téléphone"');
      return Object.fromEntries(
        rows.map(row => [row.split(";")[2], row.split(";")[column]])
      );
    };
    const expected = Object.fromEntries(
      Object.values(typed).map((phone, index) => [
        `"c${index + 1}@test.local"`,
        `"${phone}"`,
      ])
    );

    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "pool",
            candidateIds: candidates.map(candidate => candidate.id as number),
          })
        ).csv
      )
    ).toEqual(expected);
    expect(
      phones(
        (
          await admin().admin.recruitment.exportCsv({
            type: "shortlist",
            briefId: brief!.id as number,
          })
        ).csv
      )
    ).toEqual(expected);
  });

  it("écrit dans l’export du vivier les pays et les langues en clair, et le statut en mots (INTL-10)", async () => {
    const candidate = seedCandidate(1, {
      target_countries: JSON.stringify(["Émirats arabes unis", "Qatar"]),
      languages: JSON.stringify(["Arabic", "French"]),
      status: "shortlisted",
    });
    const pool = await admin().admin.recruitment.exportCsv({
      type: "pool",
      candidateIds: [candidate.id as number],
    });
    const [header, row] = pool.csv.split("\n");
    // The file keeps its format: the same columns, separated by « ; ».
    expect(header).toBe(
      [
        "Prénom",
        "Nom",
        "Email",
        "Téléphone",
        "Spécialité",
        "Pays ciblés",
        "Langues",
        "Expérience (ans)",
        "Disponibilité",
        "Mobilité",
        "Certifications",
        "Score IA",
        "Statut",
      ]
        .map(cell => `"${cell}"`)
        .join(";")
    );
    expect(row).toContain('"Émirats arabes unis ; Qatar";"Arabic ; French"');
    expect(row!.endsWith(';"Présélectionnée"')).toBe(true);
    expect(row).not.toContain("[");
  });

  it("marque traitées ou ignore plusieurs relances d’un coup, celles encore à examiner seulement, chacune journalisée (ADM-13)", async () => {
    const first = seedCandidate(1);
    const second = seedCandidate(2);
    const [toHandle, other, alreadyDone, untouched] = memory.seed(
      recruitmentFollowUpTasks,
      [
        {
          application_id: first.id,
          kind: "follow_up_7",
          due_at: "2026-10-01 09:00:00.000",
          status: "suggested",
        },
        {
          application_id: second.id,
          kind: "follow_up_14",
          due_at: "2026-10-08 09:00:00.000",
          status: "suggested",
        },
        {
          application_id: second.id,
          kind: "follow_up_7",
          due_at: "2026-10-01 09:00:00.000",
          status: "dismissed",
          completed_by_open_id: "earlier_admin",
        },
        {
          application_id: first.id,
          kind: "follow_up_14",
          due_at: "2026-10-08 09:00:00.000",
          status: "suggested",
        },
      ]
    );

    const result = await admin().admin.recruitment.followUps.updateMany({
      ids: [
        toHandle!.id as number,
        other!.id as number,
        alreadyDone!.id as number,
      ],
      status: "completed",
    });
    expect(result).toEqual({ success: true, updated: 2 });
    const byId = new Map(
      memory.rows(recruitmentFollowUpTasks).map(row => [row.id, row])
    );
    expect(byId.get(toHandle!.id)).toMatchObject({
      status: "completed",
      completed_by_open_id: "user_owner",
    });
    expect(byId.get(toHandle!.id)!.completed_at).not.toBeNull();
    expect(byId.get(other!.id)).toMatchObject({
      status: "completed",
      completed_by_open_id: "user_owner",
    });
    expect(byId.get(alreadyDone!.id)).toMatchObject({
      status: "dismissed",
      completed_by_open_id: "earlier_admin",
    });
    expect(byId.get(untouched!.id)).toMatchObject({
      status: "suggested",
      completed_at: null,
    });
    const audits = memory.rows(recruitmentAuditLogs).map(row => ({
      applicationId: row.application_id,
      metadata: JSON.parse(String(row.metadata)),
    }));
    expect(audits).toEqual([
      {
        applicationId: first.id,
        metadata: {
          event: "follow_up",
          taskId: toHandle!.id,
          status: "completed",
          batch: true,
        },
      },
      {
        applicationId: second.id,
        metadata: {
          event: "follow_up",
          taskId: other!.id,
          status: "completed",
          batch: true,
        },
      },
    ]);

    // Nothing left to review among them: nothing changes, nothing is logged.
    await expect(
      admin().admin.recruitment.followUps.updateMany({
        ids: [toHandle!.id as number],
        status: "dismissed",
      })
    ).resolves.toEqual({ success: true, updated: 0 });
    expect(memory.rows(recruitmentAuditLogs)).toHaveLength(2);
  });

  it("le taux de réponse ne compte que les réponses des profils contactés par une campagne (ADM-13)", async () => {
    const contactedAt = "2026-10-01 09:00:00.000";
    const answered = seedCandidate(1, { last_contacted_at: contactedAt });
    seedCandidate(2, { last_contacted_at: contactedAt });
    // Reached by « Proposer un échange » or writing on their own: no campaign has contacted them.
    const neverContacted = seedCandidate(3);
    await admin().admin.recruitment.candidate.markResponse({
      id: answered.id as number,
    });
    await admin().admin.recruitment.candidate.markResponse({
      id: neverContacted.id as number,
    });

    const dashboard = await admin().admin.recruitment.dashboard();
    expect(dashboard!.candidateStats).toMatchObject({
      total: 3,
      contacted: 2,
      responded: 1,
    });
    expect(
      memory
        .rows(cvApplications)
        .filter(row => row.last_candidate_response_at !== null)
    ).toHaveLength(2);
  });

  it("« Le candidat a répondu » clôt ses relances en attente, pas celles des autres ni celles déjà tranchées, et refuse un dossier inexistant sans écrire de ligne d’audit (ADM-13)", async () => {
    const answered = seedCandidate(1, {
      last_contacted_at: "2026-10-01 09:00:00.000",
    });
    const other = seedCandidate(2, {
      last_contacted_at: "2026-10-01 09:00:00.000",
    });
    const due = (day: number) => new Date(Date.UTC(2026, 9, day));
    const [day7, day14, dismissed, othersTask] = memory.seed(
      recruitmentFollowUpTasks,
      [
        {
          application_id: answered.id,
          kind: "follow_up_7",
          due_at: due(8),
          status: "suggested",
          notes: "Relance après campagne",
        },
        {
          application_id: answered.id,
          kind: "follow_up_14",
          due_at: due(15),
          status: "suggested",
        },
        {
          application_id: answered.id,
          kind: "follow_up_7",
          due_at: due(1),
          status: "dismissed",
          completed_by_open_id: "earlier_admin",
        },
        {
          application_id: other.id,
          kind: "follow_up_7",
          due_at: due(8),
          status: "suggested",
        },
      ]
    );

    await expect(
      admin().admin.recruitment.candidate.markResponse({
        id: answered.id as number,
      })
    ).resolves.toMatchObject({ success: true, closedFollowUps: 2 });
    const byId = new Map(
      memory.rows(recruitmentFollowUpTasks).map(row => [row.id, row])
    );
    expect(byId.get(day7!.id)).toMatchObject({
      status: "completed",
      completed_by_open_id: "user_owner",
      notes: "Relance après campagne",
    });
    expect(byId.get(day14!.id)).toMatchObject({
      status: "completed",
      completed_by_open_id: "user_owner",
    });
    expect(byId.get(dismissed!.id)).toMatchObject({
      status: "dismissed",
      completed_by_open_id: "earlier_admin",
    });
    expect(byId.get(othersTask!.id)).toMatchObject({
      status: "suggested",
      completed_at: null,
    });
    // The dashboard's « relances manuelles à examiner » counts the other candidate's alone.
    expect(
      Number(
        (await admin().admin.recruitment.dashboard())!.followUpStats!.pending
      )
    ).toBe(1);
    const audits = memory.rows(recruitmentAuditLogs).map(row => ({
      applicationId: row.application_id,
      metadata: JSON.parse(String(row.metadata)),
    }));
    expect(audits).toEqual([
      {
        applicationId: answered.id,
        metadata: { event: "candidate_response", note: null },
      },
      {
        applicationId: answered.id,
        metadata: {
          event: "follow_up",
          taskId: day7!.id,
          status: "completed",
          reason: "candidate_response",
        },
      },
      {
        applicationId: answered.id,
        metadata: {
          event: "follow_up",
          taskId: day14!.id,
          status: "completed",
          reason: "candidate_response",
        },
      },
    ]);

    // Another answer later closes nothing more.
    await expect(
      admin().admin.recruitment.candidate.markResponse({
        id: answered.id as number,
      })
    ).resolves.toMatchObject({ closedFollowUps: 0 });
    // A dossier that does not exist (erased meanwhile): refused, nothing logged.
    await expect(
      admin().admin.recruitment.candidate.markResponse({ id: 99_999_999 })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      memory
        .rows(recruitmentAuditLogs)
        .filter(row => row.application_id === 99_999_999)
    ).toEqual([]);
  });

  it("refuse un export du vivier dont plus aucun candidat sélectionné n’est exportable, au lieu d’un fichier vide (REC-01)", async () => {
    const refused = seedCandidate(1, { status: "rejected" });
    await expect(
      admin().admin.recruitment.exportCsv({
        type: "pool",
        candidateIds: [refused.id as number],
      })
    ).rejects.toThrow(
      "Aucun des candidats sélectionnés ne peut plus être exporté (refusé, archivé ou désinscrit)."
    );
  });

  it("une shortlist n’exporte que les présélectionnés de sa mission, et une shortlist vide est refusée (REC-01)", async () => {
    const shortlisted = seedCandidate(1);
    const suggested = seedCandidate(2);
    const otherMission = seedCandidate(3);
    const rejected = seedCandidate(4, { status: "rejected" });
    seedCandidate(5);
    const [brief, other, empty] = memory.seed(
      clientBriefs,
      ["BRIEF-REC01-A", "BRIEF-REC01-B", "BRIEF-REC01-C"].map(briefId => ({
        brief_id: briefId,
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Suisse",
      }))
    );
    const briefId = brief!.id as number;
    // Every one of them agreed to be presented (RGPD-03): only the mission and the status filter here.
    memory.seed(clientBriefCandidates, [
      {
        brief_id: briefId,
        application_id: shortlisted.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      },
      {
        brief_id: briefId,
        application_id: suggested.id,
        association_status: "suggested",
        candidate_consent_at: consentAt,
      },
      {
        brief_id: briefId,
        application_id: rejected.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      },
      {
        brief_id: other!.id,
        application_id: otherMission.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      },
    ]);
    const exportedEmails = (csv: string) =>
      csv
        .split("\n")
        .slice(1)
        .map(row => row.split(";")[2]);

    const shortlist = await admin().admin.recruitment.exportCsv({
      type: "shortlist",
      briefId,
    });
    expect(shortlist).toMatchObject({ count: 1 });
    expect(exportedEmails(shortlist.csv)).toEqual(['"c1@test.local"']);
    await expect(
      admin().admin.clientBriefs.candidates({ briefId })
    ).resolves.toMatchObject({ shortlistedCount: 1 });

    // Ids sent by the client for a shortlist are ignored, never added.
    const forged = await admin().admin.recruitment.exportCsv({
      type: "shortlist",
      briefId,
      candidateIds: [
        suggested.id as number,
        otherMission.id as number,
        rejected.id as number,
      ],
    });
    expect(exportedEmails(forged.csv)).toEqual(['"c1@test.local"']);

    // A mission nobody is shortlisted for exports nothing, whatever ids come with it.
    await expect(
      admin().admin.recruitment.exportCsv({
        type: "shortlist",
        briefId: empty!.id as number,
      })
    ).rejects.toThrow("Aucun candidat présélectionné pour cette mission.");
    await expect(
      admin().admin.recruitment.exportCsv({
        type: "shortlist",
        briefId: empty!.id as number,
        candidateIds: [shortlisted.id as number, suggested.id as number],
      })
    ).rejects.toThrow("Aucun candidat présélectionné pour cette mission.");
    await expect(
      admin().admin.clientBriefs.candidates({ briefId: empty!.id as number })
    ).resolves.toMatchObject({ shortlistedCount: 0 });

    // Removing the last shortlisted candidate empties the shortlist again.
    await admin().admin.clientBriefs.associateCandidate({
      briefId,
      applicationId: shortlisted.id as number,
      status: "declined",
    });
    await expect(
      admin().admin.recruitment.exportCsv({ type: "shortlist", briefId })
    ).rejects.toThrow("Aucun candidat présélectionné pour cette mission.");
    await expect(
      admin().admin.clientBriefs.candidates({ briefId })
    ).resolves.toMatchObject({ shortlistedCount: 0 });
    expect(
      memory
        .rows(recruitmentAuditLogs)
        .filter(row => row.action === "export")
        .map(row => row.application_id)
    ).toEqual([shortlisted.id, shortlisted.id]);
  });

  it("une shortlist au-delà de la limite par export est refusée, jamais tronquée (REC-01)", async () => {
    const [brief] = memory.seed(clientBriefs, [
      {
        brief_id: "BRIEF-REC01-MAX",
        organization_name: "Clinique",
        contact_name: "RH",
        email: "rh@test.local",
        target_environment: "Hôpital",
        specialty_needed: "Anesthésie",
        country: "Suisse",
      },
    ]);
    const briefId = brief!.id as number;
    const candidates = Array.from({ length: 201 }, (_, index) =>
      seedCandidate(index + 1)
    );
    memory.seed(
      clientBriefCandidates,
      candidates.slice(0, 200).map(candidate => ({
        brief_id: briefId,
        application_id: candidate.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      }))
    );
    const exportedRows = (csv: string) => csv.split("\n").length - 1;

    // Exactly at the limit: every shortlisted candidate is in the file.
    const full = await admin().admin.recruitment.exportCsv({
      type: "shortlist",
      briefId,
    });
    expect(full.count).toBe(200);
    expect(exportedRows(full.csv)).toBe(200);
    await expect(
      admin().admin.clientBriefs.candidates({ briefId })
    ).resolves.toMatchObject({ shortlistedCount: 200 });

    // One more: the export is refused with the limit rather than cut to 200.
    memory.seed(clientBriefCandidates, [
      {
        brief_id: briefId,
        application_id: candidates[200]!.id,
        association_status: "shortlisted",
        candidate_consent_at: consentAt,
      },
    ]);
    await expect(
      admin().admin.clientBriefs.candidates({ briefId })
    ).resolves.toMatchObject({ shortlistedCount: 201, consentedCount: 201 });
    const auditRowsBefore = memory.rows(recruitmentAuditLogs).length;
    await expect(
      admin().admin.recruitment.exportCsv({ type: "shortlist", briefId })
    ).rejects.toThrow(
      "La shortlist compte 201 candidats avec accord ; 200 au maximum par export. Retirez des candidats de la shortlist avant de l’exporter."
    );
    expect(memory.rows(recruitmentAuditLogs)).toHaveLength(auditRowsBefore);
  });

  it("un export du vivier sans sélection est refusé au lieu d’exporter tout le vivier (REC-01)", async () => {
    const selected = seedCandidate(1);
    seedCandidate(2);
    const withoutConsent = seedCandidate(3, { marketing_consent: 0 });
    await expect(
      admin().admin.recruitment.exportCsv({ type: "pool" })
    ).rejects.toThrow("Sélectionnez au moins un candidat à exporter.");
    await expect(
      admin().admin.recruitment.exportCsv({ type: "pool", candidateIds: [] })
    ).rejects.toThrow("Sélectionnez au moins un candidat à exporter.");
    // A selected id does not bypass the pool's consent filter.
    const pool = await admin().admin.recruitment.exportCsv({
      type: "pool",
      candidateIds: [selected.id as number, withoutConsent.id as number],
    });
    expect(pool.count).toBe(1);
    expect(pool.csv).toContain("c1@test.local");
    expect(pool.csv).not.toContain("c2@test.local");
    expect(pool.csv).not.toContain("c3@test.local");
  });

  it("l’email propriétaire d’un brief contient tout pour qualifier et rappeler (ADM-BRIEF-01)", () => {
    const notification = buildClientBriefOwnerNotification({
      briefId: "BRIEF-ABC",
      organizationName: "Clinique du Lac",
      contactName: "Mme RH",
      email: "rh@clinique.test",
      phone: "+41 22 000 00 00",
      targetEnvironment: "Clinique",
      specialtyNeeded: "Anesthésie",
      country: "Suisse",
      requiredCertifications: "Diplôme reconnu MEBEKO",
      timeline: "Janvier 2027",
      notes: "Garde de nuit",
      adminUrl: "https://example.test/admin",
    });
    for (const expected of [
      "Mme RH",
      "rh@clinique.test",
      "+41 22 000 00 00",
      "Diplôme reconnu MEBEKO",
      "Janvier 2027",
      "Garde de nuit",
      "https://example.test/admin",
      "Reçu le",
    ]) {
      expect(notification.content).toContain(expected);
    }
    // INTL-11: « [BRIEF-ABC] Brief employeur – Clinique du Lac » once composed by notifyOwner.
    expect(notification).toMatchObject({
      reference: "BRIEF-ABC",
      title: "Brief employeur",
      name: "Clinique du Lac",
    });
  });
});
