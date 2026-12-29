import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TEXT_INPUT_REFUSAL_MESSAGES,
  TEXT_INPUT_TOO_LONG,
} from "@shared/textInput";
import { createTestContext } from "../testSupport/trpcContext";
import { systemRouter } from "./systemRouter";
import {
  formatTrpcErrorShape,
  INVALID_INPUT_MESSAGE,
  PublicErrorReason,
  publicProcedure,
  router,
  validationRefusalFields,
  validationRefusalMessage,
} from "./trpc";

// D3-01 : une saisie refusée par la validation n'arrive jamais au client
// comme le JSON de l'erreur zod, ni avec les messages anglais de zod : le
// premier message écrit par le schéma (en français, comme tout le site),
// sinon « Saisie refusée : … ». Les motifs stables des champs de texte
// (INTL-05, PUB-2) passent avant, et les autres erreurs ne changent pas.

const testRouter = router({
  settings: publicProcedure
    .input(
      z.object({
        pages: z
          .number()
          .int()
          .min(1)
          .max(10, "Pages lues par établissement : 10 au plus."),
        days: z.array(z.number()).min(1, "Cochez au moins un jour d'envoi."),
        note: z.string().max(5, TEXT_INPUT_TOO_LONG).optional(),
        country: z
          .string()
          .regex(/^[A-Z]{2}$/)
          .optional(),
        flag: z.boolean().optional(),
      })
    )
    .mutation(() => ({ ok: true })),
});

/** Vraie requête tRPC (batch HTTP, superjson, errorFormatter), comme celle de l'onglet. */
async function post(input: unknown) {
  const response = await fetchRequestHandler({
    endpoint: "/api/trpc",
    router: testRouter,
    req: new Request("http://localhost/api/trpc/settings?batch=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ 0: superjson.serialize(input) }),
    }),
    createContext: () => createTestContext(),
  });
  return errorOf(response);
}

async function errorOf(response: Response) {
  const [body] = (await response.json()) as Array<{
    error?: {
      json: {
        message: string;
        data: { code: string; reason?: string; fields?: string[] };
      };
    };
  }>;
  return body.error?.json ?? null;
}

describe("saisie refusée par la validation (D3-01)", () => {
  it("donne le premier message écrit par le schéma, jamais le JSON de zod", async () => {
    const refused = await post({ pages: 20, days: [] });

    expect(refused).toMatchObject({
      message: "Pages lues par établissement : 10 au plus.",
      data: { code: "BAD_REQUEST" },
    });
    expect(refused?.data.reason).toBeUndefined();
  });

  it("passe un message anglais par défaut pour donner le message du schéma qui suit", async () => {
    // pages : « Too small » de zod, sans message du schéma ; days : le sien.
    expect((await post({ pages: 0, days: [] }))?.message).toBe(
      "Cochez au moins un jour d'envoi."
    );
  });

  it.each([
    ["un champ manquant", { days: [1] }],
    ["un nombre décimal", { pages: 2.5, days: [1] }],
    ["un nombre hors bornes sans message", { pages: 0, days: [1] }],
    ["un format refusé sans message", { pages: 1, days: [1], country: "FRA" }],
    ["un type inattendu", { pages: 1, days: [1], flag: "oui" }],
    ["un objet attendu", "pas un objet"],
  ])("%s : « Saisie refusée : … » en français", async (_case, input) => {
    const refused = await post(input);

    expect(refused).toMatchObject({
      message: INVALID_INPUT_MESSAGE,
      data: { code: "BAD_REQUEST" },
    });
    expect(refused?.message).not.toMatch(/^\[|Invalid|Too (big|small)/);
  });

  it("garde le motif stable d'un champ trop long (PUB-2), avant tout autre message", async () => {
    expect(
      await post({ pages: 20, days: [1], note: "trop long" })
    ).toMatchObject({
      message: TEXT_INPUT_REFUSAL_MESSAGES[TEXT_INPUT_TOO_LONG],
      data: { code: "BAD_REQUEST", reason: TEXT_INPUT_TOO_LONG },
    });
  });

  it("ne touche ni un refus délibéré, ni un refus avec motif stable, ni une erreur qui n'est pas une validation", () => {
    const shape = {
      message: "Seul le propriétaire lève l'arrêt général.",
      code: -32003,
      data: { code: "FORBIDDEN" },
    };
    expect(formatTrpcErrorShape(shape, { code: "FORBIDDEN" })).toBe(shape);
    const deliberate = { ...shape, data: { code: "BAD_REQUEST" } };
    expect(formatTrpcErrorShape(deliberate, { code: "BAD_REQUEST" })).toBe(
      deliberate
    );
    expect(
      formatTrpcErrorShape(deliberate, {
        code: "BAD_REQUEST",
        cause: new PublicErrorReason("invalid_name"),
      })
    ).toEqual({
      ...deliberate,
      data: { code: "BAD_REQUEST", reason: "invalid_name" },
    });
    expect(
      validationRefusalMessage(new Error("pas une validation"))
    ).toBeNull();
    expect(validationRefusalMessage(undefined)).toBeNull();
  });

  it("un autre schéma standard (issues sans code) : le message générique, faute de savoir qui a écrit le message", () => {
    expect(
      validationRefusalMessage({
        issues: [{ message: "Référence invalide.", path: ["reference"] }],
      })
    ).toBe(INVALID_INPUT_MESSAGE);
    expect(validationRefusalMessage({ issues: [null, { message: "" }] })).toBe(
      INVALID_INPUT_MESSAGE
    );
  });

  it("nomme les champs refusés dans data.fields (des clés du schéma, jamais une valeur), pour une page qui traduit", async () => {
    const refused = await post({ pages: 20, days: [], country: "FRA" });

    expect(refused?.data.fields).toEqual(["pages", "days", "country"]);
    expect(JSON.stringify(refused)).not.toContain("FRA");
    // Une entrée qui n'est pas un objet : aucun champ à nommer.
    expect((await post("pas un objet"))?.data.fields).toBeUndefined();
    expect(
      validationRefusalFields({
        issues: [
          { path: ["days", 0] },
          { path: [3, "x"] },
          { path: ["valeur saisie@exemple.fr"] },
          { path: [] },
          null,
          { path: ["days"] },
        ],
      })
    ).toEqual(["days"]);
    expect(validationRefusalFields(new Error("pas une validation"))).toEqual(
      []
    );
    // Le motif stable d'un champ de texte n'en porte pas : il dit déjà tout.
    expect(
      (await post({ pages: 2, days: [1], note: "trop long" }))?.data.fields
    ).toBeUndefined();
  });

  it("la sonde publique du routeur système refuse un horodatage négatif en français", async () => {
    const input = encodeURIComponent(
      JSON.stringify({ 0: superjson.serialize({ timestamp: -1 }) })
    );
    const response = await fetchRequestHandler({
      endpoint: "/api/trpc",
      router: systemRouter,
      req: new Request(
        `http://localhost/api/trpc/health?batch=1&input=${input}`
      ),
      createContext: () => createTestContext(),
    });
    expect(await errorOf(response)).toMatchObject({
      message: "L’horodatage ne peut pas être négatif.",
      data: { code: "BAD_REQUEST" },
    });
  });
});
