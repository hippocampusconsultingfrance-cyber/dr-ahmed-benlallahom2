import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  candidateAccessCopy,
  candidateNotice,
} from "../client/src/pages/CandidateAccessPage";
import { TEST_PEPPER } from "./testSupport/candidatePortal";
import { listen } from "./testSupport/candidateUploadApp";
import { INVALID_INPUT_MESSAGE } from "./_core/trpc";

// D3-01 : une saisie refusée par la validation n'arrive plus au navigateur
// comme le JSON de zod, mais avec le message français du schéma (ou
// « Saisie refusée : … ») : la page « Espace candidat » ne trouve plus le
// nom du champ dans le message. Elle lit les champs refusés dans
// data.fields, un motif stable, et garde ses avis traduits : de la vraie
// route tRPC (formateur d'erreur compris) jusqu'au texte affiché.

process.env.CANDIDATE_AUTH_PEPPER ||= TEST_PEPPER;
const database = vi.hoisted(() => {
  // L'application seule, servie par listen() : aucun serveur de développement démarré.
  process.env.VERCEL = "1";
  return { db: null as unknown };
});
vi.mock("./db", () => ({ getDb: async () => database.db }));
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  getAuth: () => ({ userId: null }),
  clerkClient: { users: { getUser: vi.fn() } },
}));

const { createApp } = await import("./_core/index");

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

type Refusal = {
  message: string;
  data: { code: string; reason?: string; fields?: string[] };
};

/** Une inscription telle que la page l'envoie, avec ces champs changés. */
async function register(changes: Record<string, unknown>): Promise<Refusal> {
  const response = await fetch(`${baseUrl}/api/trpc/candidatePortal.register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      json: {
        email: "camille.martin@test.local",
        firstName: "Camille",
        lastName: "Martin",
        termsAccepted: true,
        documentConsent: true,
        turnstileToken: "turnstile-token-long-enough-for-the-schema",
        language: "en",
        ...changes,
      },
    }),
  });
  expect(response.status).toBe(400);
  return ((await response.json()) as { error: { json: Refusal } }).error.json;
}

/** Ce que la page affiche pour ce refus, comme ses gestionnaires d'erreur. */
const shown = (refusal: Refusal, language: keyof typeof candidateAccessCopy) =>
  candidateNotice(
    refusal.message,
    candidateAccessCopy[language],
    refusal.data.code,
    refusal.data.reason,
    refusal.data.fields
  );

describe("espace candidat : les refus de la validation gardent leur avis traduit", () => {
  it("conditions refusées : le message du schéma, le champ dans data.fields, l'avis « conditions » de la page", async () => {
    const refusal = await register({ termsAccepted: false });

    expect(refusal.message).toBe("L’acceptation des conditions est requise.");
    expect(refusal.data).toMatchObject({
      code: "BAD_REQUEST",
      fields: ["termsAccepted"],
    });
    expect(refusal.message).not.toContain("termsAccepted");
    expect(shown(refusal, "en")).toBe(candidateAccessCopy.en.termsMissing);
    expect(shown(refusal, "fr")).toBe(candidateAccessCopy.fr.termsMissing);
  });

  it("traitement des documents refusé : l'avis « documents » de la page", async () => {
    const refusal = await register({ documentConsent: false });

    expect(refusal.message).toBe(
      "Le consentement au traitement documentaire est requis."
    );
    expect(refusal.data.fields).toEqual(["documentConsent"]);
    expect(shown(refusal, "de")).toBe(
      candidateAccessCopy.de.documentConsentMissing
    );
  });

  it("les deux refusés : l'avis qui demande les deux", async () => {
    const refusal = await register({
      termsAccepted: false,
      documentConsent: false,
    });

    expect(refusal.data.fields).toEqual(["termsAccepted", "documentConsent"]);
    expect(shown(refusal, "zh")).toBe(
      candidateAccessCopy.zh.bothConsentMissing
    );
  });

  it("jeton d'invitation hors de sa forme : « Saisie refusée » côté serveur, l'avis d'invitation invalide sur la page", async () => {
    const refusal = await register({ invitationToken: "trop-court" });

    expect(refusal.message).toBe(INVALID_INPUT_MESSAGE);
    expect(refusal.data.fields).toEqual(["invitationToken"]);
    expect(shown(refusal, "en")).toBe(candidateAccessCopy.en.invitationInvalid);
  });

  it("vérification anti-bot hors de sa forme : l'avis anti-bot de la page", async () => {
    const refusal = await register({ turnstileToken: "court" });

    expect(refusal.data.fields).toEqual(["turnstileToken"]);
    expect(shown(refusal, "fr")).toBe(candidateAccessCopy.fr.turnstileError);
  });

  it("un autre champ refusé (adresse) : l'avis générique, jamais le JSON ni un avis faux", async () => {
    const refusal = await register({ email: "pas-une-adresse" });

    expect(refusal.data.fields).toEqual(["email"]);
    expect(shown(refusal, "en")).toBe(candidateAccessCopy.en.genericError);
  });
});
