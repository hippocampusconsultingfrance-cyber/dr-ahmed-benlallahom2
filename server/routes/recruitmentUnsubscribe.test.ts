import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cvApplications,
  recruitmentAuditLogs,
  recruitmentCampaignRecipients,
  recruitmentCampaigns,
  recruitmentFollowUpTasks,
} from "../../drizzle/schema";
import { createMemoryPg, type MemoryPg } from "../testing/memoryPgProxy";
import { listen } from "../testSupport/candidateUploadApp";
import type { TrpcContext } from "../_core/context";

// RGPD-19: the one-click unsubscribe of the recruitment campaigns (RFC 8058),
// posted by the mail client to the address of the List-Unsubscribe header.

const state = vi.hoisted(() => {
  process.env.VERCEL = "1";
  return {
    memory: null as null | { db: unknown },
    sent: [] as Array<{ to: string; headers: Record<string, string> }>,
  };
});

vi.mock("../db", () => ({ getDb: async () => state.memory?.db ?? null }));
vi.mock("../adminMfa", async importOriginal => ({
  ...(await importOriginal<typeof import("../adminMfa")>()),
  isAdminMfaVerified: vi.fn(async () => true),
}));
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  getAuth: () => ({ userId: null }),
  clerkClient: { users: { getUser: vi.fn() } },
}));
vi.mock("../_core/notifications", async importOriginal => ({
  ...(await importOriginal<typeof import("../_core/notifications")>()),
  sendRecruitmentCampaignBatch: vi.fn(
    async (emails: Array<{ to: string; headers: Record<string, string> }>) => ({
      ids: emails.map(
        email =>
          `email-${state.sent.push({ to: email.to, headers: email.headers })}`
      ),
      error: null,
    })
  ),
}));

const { createApp } = await import("../_core/index");
const { appRouter } = await import("../routers");

const TOKEN = "0123456789abcdef0123456789abcdef";
let memory: MemoryPg;
let baseUrl = "";
let close: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  const listening = await listen((await createApp()) as never);
  baseUrl = listening.baseUrl;
  close = () => new Promise(resolve => listening.server.close(() => resolve()));
});
afterAll(async () => {
  await close();
});
beforeEach(() => {
  memory = createMemoryPg([
    cvApplications,
    recruitmentAuditLogs,
    recruitmentCampaigns,
    recruitmentCampaignRecipients,
    recruitmentFollowUpTasks,
  ]);
  state.memory = memory;
  state.sent = [];
});
afterEach(() => {
  vi.useRealTimers();
});

function seedCandidate(email: string, token: string | null) {
  return memory.seed(cvApplications, [
    {
      tracking_id: `CV${email.slice(0, 5).toUpperCase()}UNSUB01`,
      first_name: "Camille",
      last_name: "Nom",
      email,
      specialty: "Anesthésie",
      target_countries: "[]",
      cv_file_key: "recruitment/cv/k.pdf",
      cv_original_name: "cv.pdf",
      cv_mime_type: "application/pdf",
      cv_size_bytes: 1000,
      marketing_consent: 1,
      marketing_unsubscribe_token: token,
    },
  ])[0]!;
}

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

/** The one-click POST of a mail client (RFC 8058), as a form or as multipart. */
function oneClick(token: string, multipart = false) {
  const body = multipart
    ? (() => {
        const form = new FormData();
        form.set("List-Unsubscribe", "One-Click");
        return form;
      })()
    : new URLSearchParams({ "List-Unsubscribe": "One-Click" });
  return fetch(`${baseUrl}/api/recruitment/unsubscribe?token=${token}`, {
    method: "POST",
    body,
    redirect: "manual",
  });
}

describe("désinscription en un clic des campagnes de recrutement (RGPD-19)", () => {
  it("désinscrit sans connexion le candidat du jeton, une seule fois, et le journalise à chaque fois", async () => {
    seedCandidate("camille@test.local", TOKEN);
    const response = await oneClick(TOKEN);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      alreadyUnsubscribed: false,
    });
    const [candidate] = memory.rows(cvApplications);
    expect(candidate).toMatchObject({
      marketing_consent: 0,
      marketing_unsubscribed_at: expect.any(String),
    });
    const unsubscribedAt = candidate!.marketing_unsubscribed_at;

    // The client may post again (multipart, as RFC 8058 prefers): already done, the date kept.
    const again = await oneClick(TOKEN, true);
    expect(again.status).toBe(200);
    await expect(again.json()).resolves.toEqual({
      success: true,
      alreadyUnsubscribed: true,
    });
    expect(memory.rows(cvApplications)[0]!.marketing_unsubscribed_at).toBe(
      unsubscribedAt
    );
    expect(
      memory
        .rows(recruitmentAuditLogs)
        .map(row => [
          row.action,
          row.admin_open_id,
          JSON.parse(String(row.metadata)),
        ])
    ).toEqual([
      [
        "unsubscribe",
        "public:unsubscribe",
        { source: "list_unsubscribe_one_click", alreadyUnsubscribed: false },
      ],
      [
        "unsubscribe",
        "public:unsubscribe",
        { source: "list_unsubscribe_one_click", alreadyUnsubscribed: true },
      ],
    ]);
  });

  it("refuse un jeton inconnu ou mal formé sans rien changer", async () => {
    seedCandidate("camille@test.local", TOKEN);
    expect((await oneClick("f".repeat(32))).status).toBe(404);
    expect((await oneClick("court")).status).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/recruitment/unsubscribe`, {
          method: "POST",
        })
      ).status
    ).toBe(400);
    expect(memory.rows(cvApplications)[0]).toMatchObject({
      marketing_consent: 1,
      marketing_unsubscribed_at: null,
    });
    expect(memory.rows(recruitmentAuditLogs)).toEqual([]);
  });

  it("une simple visite de l’adresse (GET, analyseur de liens) ne désinscrit personne : elle mène à la page de confirmation", async () => {
    seedCandidate("camille@test.local", TOKEN);
    const response = await fetch(
      `${baseUrl}/api/recruitment/unsubscribe?token=${TOKEN}`,
      { redirect: "manual" }
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `https://drahmedbenlallahom.com/recruitment/unsubscribe?token=${TOKEN}`
    );
    expect(memory.rows(cvApplications)[0]).toMatchObject({
      marketing_consent: 1,
      marketing_unsubscribed_at: null,
    });
  });

  it("l’en-tête List-Unsubscribe d’un email de campagne désinscrit son destinataire en un clic, et la campagne suivante ne lui est pas envoyée", async () => {
    seedCandidate("camille@test.local", null);
    seedCandidate("zoe@test.local", null);
    const campaign = {
      title: "Mission à Genève",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr" as const,
      mode: "all_eligible" as const,
      confirmed: true as const,
    };
    await admin().admin.recruitment.campaigns.send(campaign);
    const camille = state.sent.find(
      email => email.to === "camille@test.local"
    )!;
    expect(camille.headers["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click"
    );
    const address =
      /^<(https:\/\/drahmedbenlallahom\.com(\/api\/recruitment\/unsubscribe\?token=[0-9a-f]{32}))>$/.exec(
        camille.headers["List-Unsubscribe"]!
      )![2]!;

    const response = await fetch(`${baseUrl}${address}`, {
      method: "POST",
      body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
    });
    expect(response.status).toBe(200);
    state.sent = [];
    await admin().admin.recruitment.campaigns.send({
      ...campaign,
      title: "Mission à Lausanne",
    });
    expect(state.sent.map(email => email.to)).toEqual(["zoe@test.local"]);
  });

  it("désinscrit toutes les candidatures de l’adresse, majuscules comprises, quel que soit le lien, chacune journalisée ; une candidature envoyée depuis, case cochée, réinscrit l’adresse jusqu’au prochain clic (REC-2)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T10:00:00.000Z"));
    const standard = seedCandidate("same@test.local", TOKEN);
    const vvip = seedCandidate("Same@Test.local", "1".repeat(32));
    Object.assign(vvip, { tracking_id: "CVSAMEVVIP01" });
    const other = seedCandidate("autre@test.local", "2".repeat(32));

    const response = await oneClick(TOKEN);
    await expect(response.json()).resolves.toEqual({
      success: true,
      alreadyUnsubscribed: false,
    });
    const byId = (id: unknown) =>
      memory.rows(cvApplications).find(row => row.id === id)!;
    for (const application of [standard, vvip])
      expect(byId(application.id)).toMatchObject({
        marketing_consent: 0,
        marketing_unsubscribed_at: expect.any(String),
      });
    expect(byId(other.id)).toMatchObject({
      marketing_consent: 1,
      marketing_unsubscribed_at: null,
    });
    expect(
      memory
        .rows(recruitmentAuditLogs)
        .map(row => [row.application_id, row.action])
    ).toEqual([
      [standard.id, "unsubscribe"],
      [vvip.id, "unsubscribe"],
    ]);
    // Through the other application's link: already done.
    await expect((await oneClick("1".repeat(32))).json()).resolves.toEqual({
      success: true,
      alreadyUnsubscribed: true,
    });

    const campaign = {
      title: "Mission à Genève",
      subject: "Offre Suisse",
      body: "Une mission à Genève, répondez par email.",
      language: "fr" as const,
      mode: "all_eligible" as const,
      confirmed: true as const,
    };
    await admin().admin.recruitment.campaigns.send(campaign);
    expect(state.sent.map(email => email.to)).toEqual(["autre@test.local"]);

    // A new application, sent the next day with the box ticked.
    vi.setSystemTime(new Date("2026-12-14T09:00:00.000Z"));
    const resubscribed = seedCandidate("SAME@test.local", "3".repeat(32));
    Object.assign(resubscribed, { tracking_id: "CVSAMENEW01" });
    state.sent = [];
    await admin().admin.recruitment.campaigns.send({
      ...campaign,
      title: "Mission à Lausanne",
    });
    expect(state.sent.map(email => email.to).sort()).toEqual([
      "SAME@test.local",
      "autre@test.local",
    ]);
    // The link of an older email unsubscribes it too.
    await expect((await oneClick(TOKEN)).json()).resolves.toEqual({
      success: true,
      alreadyUnsubscribed: false,
    });
    expect(byId(resubscribed.id)).toMatchObject({
      marketing_consent: 0,
      marketing_unsubscribed_at: expect.any(String),
    });
  });

  it("une campagne en anglais ouvre la page de désinscription en anglais, depuis le lien de l’email comme depuis l’adresse en un clic ouverte dans un navigateur (PUB-4)", async () => {
    seedCandidate("camille@test.local", TOKEN);
    const sendEmail = vi.mocked(
      (await import("../_core/notifications")).sendRecruitmentCampaignBatch
    );
    sendEmail.mockClear();
    await admin().admin.recruitment.campaigns.send({
      title: "Mission in Geneva",
      subject: "Offer in Switzerland",
      body: "A mission in Geneva, reply by email.",
      language: "en",
      mode: "all_eligible",
      confirmed: true,
    });
    const [[emails]] = sendEmail.mock.calls as unknown as Array<
      [Array<{ html: string; text: string; headers: Record<string, string> }>]
    >;
    const [email] = emails!;
    const page = `https://drahmedbenlallahom.com/recruitment/unsubscribe?token=${TOKEN}&lang=en`;
    expect(email!.text).toContain(
      `Unsubscribe from future recruitment opportunities: ${page}`
    );
    expect(email!.html).toContain(`href="${page.replace("&", "&amp;")}"`);
    const oneClickAddress = `https://drahmedbenlallahom.com/api/recruitment/unsubscribe?token=${TOKEN}&lang=en`;
    expect(email!.headers["List-Unsubscribe"]).toBe(`<${oneClickAddress}>`);

    // Opened in a browser: the page of the link, in English, nobody unsubscribed.
    const visit = await fetch(
      oneClickAddress.replace("https://drahmedbenlallahom.com", baseUrl),
      { redirect: "manual" }
    );
    expect(visit.status).toBe(303);
    expect(visit.headers.get("location")).toBe(page);
    // Posted by the mail client, it unsubscribes as in French.
    const posted = await fetch(
      oneClickAddress.replace("https://drahmedbenlallahom.com", baseUrl),
      {
        method: "POST",
        body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
      }
    );
    expect(posted.status).toBe(200);
    expect(memory.rows(cvApplications)[0]).toMatchObject({
      marketing_consent: 0,
    });
    // An unknown language is not carried to the page.
    const unknown = await fetch(
      `${baseUrl}/api/recruitment/unsubscribe?token=${TOKEN}&lang=xx`,
      { redirect: "manual" }
    );
    expect(unknown.headers.get("location")).toBe(
      `https://drahmedbenlallahom.com/recruitment/unsubscribe?token=${TOKEN}`
    );
  });
});
