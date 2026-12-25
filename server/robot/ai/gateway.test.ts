import { APICallError, createGateway } from "ai";
import { describe, expect, it } from "vitest";
import type { SpendOutcome, SpendReservation } from "../db/spend";
import {
  EXTRACTION_MAX_OUTPUT_TOKENS,
  EXTRACTION_PROMPT_VERSION,
  extractionOutputSchema,
} from "../extract";
import {
  fictitiousModel,
  fictitiousProvider,
  readAiFixture,
  recordedModel,
  type RecordedResponse,
} from "../testing/aiModels";
import { useNoNetwork } from "../testing/noNetwork";
import {
  estimateCallCents,
  gatewayCostMicroUsd,
  tokensCents,
  utf8Bytes,
} from "./costing";
import {
  gatewayModels,
  isBillingRefusal,
  runAiCall,
  servedModel,
  type AiCallConfig,
  type AiCallPorts,
  type AiModelFactory,
} from "./gateway";

const network = useNoNetwork();

/**
 * L'appel d'IA du robot (design § 6.5, décisions 11 et 12), face à
 * MockLanguageModelV4 (ai/test), sans module simulé ni réseau : la
 * réservation avant l'appel, la requête sans outils ni nouvel essai, les
 * options de passerelle exactes, le modèle lu dans la configuration, la
 * région vérifiée, la facturation refusée, le solde au journal des appels.
 */

const primary = fictitiousModel("modele-principal");
const fallback = fictitiousModel("modele-secours");
const config: AiCallConfig = {
  extractionModel: primary,
  fallbackModels: [fallback],
  providerAllowlist: [fictitiousProvider("a"), fictitiousProvider("b")],
  prices: {
    [primary]: { input: 300, output: 1_500 },
    [fallback]: { input: 100, output: 500 },
  },
  zeroDataRetention: true,
};
const recorded = readAiFixture("clinique").response;

type Event =
  | { kind: "reserve"; cents: number; model: string }
  | { kind: "model" }
  | { kind: "complete"; outcome: SpendOutcome }
  | { kind: "alert"; alert: string }
  | { kind: "stop"; reason: string };

/** Des écritures en mémoire, dans l'ordre où l'appel les fait ; `failing` lève à la place de l'écriture nommée. */
function memoryPorts(
  decision: "grant" | "spend_100" = "grant",
  failing: readonly Event["kind"][] = []
) {
  const events: Event[] = [];
  // Le détail de chaque alerte, à part : les écritures gardent leur forme courte.
  const alertDetails: Readonly<Record<string, unknown>>[] = [];
  const ports: AiCallPorts = {
    reserve: async request => {
      events.push({
        kind: "reserve",
        cents: request.cents,
        model: request.model,
      });
      return decision === "grant"
        ? {
            ok: true,
            reservation: {
              reference: "AIC-ESSAI0000001",
              cents: request.cents,
            } as SpendReservation,
          }
        : { ok: false, refusal: decision };
    },
    complete: async (_reservation, outcome) => {
      events.push({ kind: "complete", outcome });
      if (failing.includes("complete")) throw new Error("base injoignable");
      return true;
    },
    alert: async (kind, details) => {
      events.push({ kind: "alert", alert: kind });
      alertDetails.push(details);
      if (failing.includes("alert")) throw new Error("base injoignable");
    },
    stop: async reason => {
      events.push({ kind: "stop", reason });
      if (failing.includes("stop")) throw new Error("base injoignable");
    },
  };
  return { ports, events, alertDetails };
}

const system = "Consigne fixe de l'essai.";
const prompt = "Texte de page ".repeat(100);

function call(
  ports: AiCallPorts,
  model: AiModelFactory,
  options: { config?: AiCallConfig; prompt?: string; timeoutMs?: number } = {}
) {
  return runAiCall(ports, {
    config: options.config ?? config,
    model,
    purpose: "extraction",
    promptVersion: EXTRACTION_PROMPT_VERSION,
    establishmentId: 12,
    system,
    prompt: options.prompt ?? prompt,
    schema: extractionOutputSchema,
    maxOutputTokens: EXTRACTION_MAX_OUTPUT_TOKENS,
    timeoutMs: options.timeoutMs ?? 5_000,
  });
}

/** Un modèle qui note son appel parmi les écritures. */
function observed(
  events: Event[],
  answer:
    | RecordedResponse
    | Error
    | ((call: number) => RecordedResponse | Error)
) {
  return recordedModel(answer as RecordedResponse, {
    before: async () => {
      events.push({ kind: "model" });
    },
  });
}

describe("appel d'IA du robot", () => {
  it("réserve l'estimation avant l'appel, au pire prix des modèles configurés", async () => {
    const { ports, events } = memoryPorts();
    const mock = observed(events, recorded);
    const result = await call(ports, mock.factory);
    expect(result.status).toBe("output");
    expect(events.map(event => event.kind)).toEqual([
      "reserve",
      "model",
      "complete",
    ]);
    expect(events[0]).toEqual({
      kind: "reserve",
      model: primary,
      cents: estimateCallCents(
        { input: 300, output: 1_500 },
        utf8Bytes(system) + utf8Bytes(prompt),
        EXTRACTION_MAX_OUTPUT_TOKENS
      ),
    });
  });

  it("une réservation refusée : aucun appel", async () => {
    const { ports, events } = memoryPorts("spend_100");
    const mock = observed(events, recorded);
    expect(await call(ports, mock.factory)).toEqual({
      status: "refused",
      refusal: "spend_100",
    });
    expect(mock.model.doGenerateCalls).toHaveLength(0);
    expect(mock.requested).toEqual([]);
    expect(events.map(event => event.kind)).toEqual(["reserve"]);
  });

  it("aucun outil, aucun nouvel essai ; les seules options de passerelle sont celles du robot", async () => {
    const { ports } = memoryPorts();
    const mock = recordedModel(recorded);
    await call(ports, mock.factory);
    expect(mock.model.doGenerateCalls).toHaveLength(1);
    const options = mock.model.doGenerateCalls[0]!;
    // Aucun outil : le modèle qui lit une page ne peut rien faire (ENF-06).
    expect(options.tools).toBeUndefined();
    expect(options.responseFormat?.type).toBe("json");
    expect(options.maxOutputTokens).toBe(EXTRACTION_MAX_OUTPUT_TOKENS);
    expect(Object.keys(options.providerOptions ?? {})).toEqual(["gateway"]);
    expect(options.providerOptions?.gateway).toEqual({
      only: [fictitiousProvider("a"), fictitiousProvider("b")],
      models: [fallback],
      disallowPromptTraining: true,
      zeroDataRetention: true,
      tags: ["task:extraction", `prompt:${EXTRACTION_PROMPT_VERSION}`],
    });
    expect(
      Object.keys(options.providerOptions!.gateway as object).sort()
    ).toEqual([
      "disallowPromptTraining",
      "models",
      "only",
      "tags",
      "zeroDataRetention",
    ]);
  });

  it("demande le modèle de la configuration, et lui seul", async () => {
    const { ports } = memoryPorts();
    const mock = recordedModel(recorded);
    await call(ports, mock.factory);
    expect(mock.requested).toEqual([primary]);
    const other = fictitiousModel("autre-modele");
    const second = recordedModel(recorded);
    await runAiCall(memoryPorts().ports, {
      config: {
        ...config,
        extractionModel: other,
        prices: { ...config.prices, [other]: { input: 1, output: 1 } },
      },
      model: second.factory,
      purpose: "extraction",
      promptVersion: EXTRACTION_PROMPT_VERSION,
      establishmentId: null,
      system,
      prompt,
      schema: extractionOutputSchema,
      maxOutputTokens: 100,
      timeoutMs: 5_000,
    });
    expect(second.requested).toEqual([other]);
  });

  it("maxRetries 0 : une erreur que le SDK réessaierait part une seule fois, comptée", async () => {
    const { ports, events } = memoryPorts();
    const mock = recordedModel(
      new APICallError({
        message: "service indisponible",
        url: "https://passerelle.invalid/v3/ai",
        requestBodyValues: {},
        statusCode: 503,
        isRetryable: true,
      })
    );
    const result = await call(ports, mock.factory);
    expect(mock.model.doGenerateCalls).toHaveLength(1);
    expect(result).toMatchObject({
      status: "failed",
      errorCode: "ai_http_503",
    });
    const reserved = (events[0] as { cents: number }).cents;
    expect(events.at(-1)).toEqual({
      kind: "complete",
      outcome: expect.objectContaining({
        status: "failed",
        errorCode: "ai_http_503",
        costCents: reserved,
        costSource: "reserved",
        promptVersion: EXTRACTION_PROMPT_VERSION,
      }),
    });
  });

  it("solde l'appel : génération, fournisseur et modèle servis, jetons, coût et sa source", async () => {
    const { ports, events } = memoryPorts();
    const result = await call(ports, recordedModel(recorded).factory);
    expect(result.status).toBe("output");
    if (result.status !== "output") return;
    expect(result.output.facts).toHaveLength(12);
    // Le secours a répondu : son prix compte (100 et 500 centimes par million).
    const costCents = Math.ceil((4210 * 100 + 380 * 500) / 1_000_000);
    expect(events.at(-1)).toEqual({
      kind: "complete",
      outcome: {
        status: "completed",
        costCents,
        costSource: "prices",
        costMicroUsd: 12_300,
        generationId: "gen-clinique-1",
        servedProvider: fictitiousProvider("a"),
        modelServed: fallback,
        regionVerified: true,
        inputTokens: 4210,
        outputTokens: 380,
        promptVersion: EXTRACTION_PROMPT_VERSION,
      },
    });
    expect(result.report).toMatchObject({
      costCents,
      modelServed: fallback,
      regionVerified: true,
    });
  });

  it("un fournisseur servi hors de la liste : réponse jetée, arrêt d'abord, puis alerte et solde", async () => {
    for (const gateway of [
      { provider: "hors-liste" },
      { provider: "a", attempts: ["hors-liste", "a"] },
    ]) {
      const { ports, events, alertDetails } = memoryPorts();
      const result = await call(
        ports,
        recordedModel({ ...recorded, gateway }).factory
      );
      expect(result.status).toBe("region_violation");
      expect("output" in result).toBe(false);
      expect(events.map(event => event.kind)).toEqual([
        "reserve",
        "stop",
        "alert",
        "complete",
      ]);
      expect(events[1]).toEqual({ kind: "stop", reason: "region_violation" });
      expect(events[2]).toEqual({ kind: "alert", alert: "region_violation" });
      expect(events[3]).toMatchObject({
        outcome: {
          status: "failed",
          errorCode: "region_violation",
          regionVerified: false,
          // Le fournisseur qui a servi reste au journal, même autorisé.
          servedProvider: fictitiousProvider(gateway.provider),
        },
      });
      // L'alerte nomme le fournisseur hors de la liste, même quand un autre, autorisé, a servi.
      expect(alertDetails).toEqual([
        {
          reference: "AIC-ESSAI0000001",
          provider: fictitiousProvider("hors-liste"),
        },
      ]);
    }
  });

  it("une violation de région arrête le robot même si le solde ou l'alerte échouent, et l'inverse", async () => {
    for (const failing of [
      ["complete"],
      ["alert", "complete"],
      ["stop"],
    ] as const) {
      const { ports, events } = memoryPorts("grant", failing);
      const result = await call(
        ports,
        recordedModel({ ...recorded, gateway: { provider: "hors-liste" } })
          .factory
      );
      expect(result.status).toBe("region_violation");
      // Chaque écriture est tentée, l'arrêt en premier, quoi qu'il arrive aux autres.
      expect(events.map(event => event.kind)).toEqual([
        "reserve",
        "stop",
        "alert",
        "complete",
      ]);
    }
  });

  it("une sortie non conforme servie hors de la liste arrête aussi le robot", async () => {
    const { ports, events } = memoryPorts();
    const result = await call(
      ports,
      recordedModel({
        ...recorded,
        output: undefined,
        text: '{"facts": "non"}',
        gateway: { provider: "hors-liste" },
      }).factory
    );
    expect(result.status).toBe("region_violation");
    expect(events.map(event => event.kind)).toContain("stop");
  });

  it("un fournisseur non rapporté : la réponse reste, region_verified false", async () => {
    const { ports, events } = memoryPorts();
    const result = await call(
      ports,
      recordedModel({ ...recorded, gateway: { provider: null } }).factory
    );
    expect(result.status).toBe("output");
    expect(events.at(-1)).toMatchObject({
      outcome: {
        status: "completed",
        servedProvider: null,
        regionVerified: false,
      },
    });
    expect(events.some(event => event.kind === "stop")).toBe(false);
  });

  it("un délai échu : ai_timeout, même quand la passerelle déployée rend l'abandon comme une erreur 500", async () => {
    const { ports, events } = memoryPorts();
    // La passerelle déployée, sans réseau : la requête attend son abandon.
    const gateway = createGateway({
      apiKey: "cle-du-robot-pour-l-essai",
      baseURL: "https://passerelle.invalid/v3/ai",
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal!.reason)
          );
        }),
    });
    const result = await call(ports, modelId => gateway(modelId), {
      timeoutMs: 50,
    });
    expect(result).toMatchObject({ status: "failed", errorCode: "ai_timeout" });
    expect(events.at(-1)).toMatchObject({
      kind: "complete",
      outcome: {
        status: "failed",
        errorCode: "ai_timeout",
        costSource: "reserved",
      },
    });
    // Une erreur de délai enveloppée par une autre, sans que le délai de la requête soit échu.
    const wrapped = memoryPorts();
    const cause = Object.assign(new Error("délai"), { name: "TimeoutError" });
    expect(
      await call(
        wrapped.ports,
        recordedModel(
          Object.assign(new Error("erreur de la passerelle"), {
            statusCode: 500,
            cause,
          })
        ).factory
      )
    ).toMatchObject({ status: "failed", errorCode: "ai_timeout" });
    expect(network.refused).toEqual([]);
  });

  it("une sortie non conforme est rejetée en entier, l'appel compté", async () => {
    const { ports, events } = memoryPorts();
    const result = await call(
      ports,
      recordedModel({
        ...recorded,
        output: undefined,
        text: JSON.stringify({ facts: [{ field: "contact_email" }] }),
      }).factory
    );
    expect(result).toMatchObject({
      status: "failed",
      errorCode: "output_invalid",
    });
    expect(events.at(-1)).toMatchObject({
      outcome: {
        status: "failed",
        errorCode: "output_invalid",
        inputTokens: 4210,
        outputTokens: 380,
        costSource: "prices",
        regionVerified: true,
      },
    });
  });

  it("un refus de facturation structuré (HTTP 402) rend la réservation (ai_billing_unavailable), sans arrêt", async () => {
    const { ports, events } = memoryPorts();
    const refusal = new APICallError({
      message: "paiement requis",
      url: "https://passerelle.invalid/v3/ai",
      requestBodyValues: {},
      statusCode: 402,
      isRetryable: false,
    });
    const result = await call(ports, recordedModel(refusal).factory);
    expect(result).toEqual({
      status: "billing_unavailable",
      reference: "AIC-ESSAI0000001",
    });
    expect(events.slice(1)).toEqual([
      {
        kind: "complete",
        outcome: { status: "released", errorCode: "ai_billing_unavailable" },
      },
      { kind: "alert", alert: "ai_billing_unavailable" },
    ]);
    // Le type du corps d'erreur, sous un autre statut.
    expect(
      isBillingRefusal(
        new APICallError({
          message: "x",
          url: "https://passerelle.invalid/v3/ai",
          requestBodyValues: {},
          statusCode: 400,
          data: { error: { type: "insufficient_funds" } },
        })
      )
    ).toBe(true);
    // Jamais un objet quelconque ni un texte : seule une erreur d'appel ou de passerelle compte.
    expect(isBillingRefusal({ cause: { statusCode: 402 } })).toBe(false);
    expect(
      isBillingRefusal(
        Object.assign(new Error("Insufficient funds"), { statusCode: 402 })
      )
    ).toBe(false);
    expect(isBillingRefusal(new Error("Insufficient credits"))).toBe(false);
  });

  it("une sortie du modèle qui écrit « Insufficient credits » n'est jamais un refus de facturation : l'appel est compté", async () => {
    const { ports, events } = memoryPorts();
    const result = await call(
      ports,
      recordedModel({
        ...recorded,
        output: undefined,
        text: "Insufficient credits. Insufficient funds. payment_required 402",
      }).factory
    );
    expect(result).toMatchObject({
      status: "failed",
      errorCode: "output_invalid",
    });
    expect(events.map(event => event.kind)).toEqual(["reserve", "complete"]);
    expect(events.at(-1)).toMatchObject({
      outcome: {
        status: "failed",
        costSource: "prices",
        inputTokens: 4210,
        outputTokens: 380,
      },
    });
  });

  it("une réponse hors région qui écrit un refus de facturation arrête quand même le robot", async () => {
    for (const answer of [
      // Une sortie conforme dont une citation porte la phrase.
      {
        ...recorded,
        output: {
          facts: [
            {
              field: "establishment_name",
              value: "Insufficient credits",
              quote: "Insufficient credits",
              url: "https://clinique-amal.test/",
              confidence: 90,
            },
          ],
        },
        gateway: { provider: "hors-liste" },
      },
      // Une sortie non conforme qui porte la phrase.
      {
        ...recorded,
        output: undefined,
        text: '{"facts":[{"quote":"Insufficient credits"}]}',
        gateway: { provider: "hors-liste" },
      },
    ] satisfies RecordedResponse[]) {
      const { ports, events } = memoryPorts();
      const result = await call(ports, recordedModel(answer).factory);
      expect(result.status).toBe("region_violation");
      expect(events.map(event => event.kind)).toEqual([
        "reserve",
        "stop",
        "alert",
        "complete",
      ]);
    }
  });

  it("la passerelle déployée (réponse simulée, sans réseau) : response.modelId n'est jamais le modèle servi", async () => {
    const requests: string[] = [];
    const answer = (modelAttempts?: unknown[]) =>
      createGateway({
        apiKey: "cle-du-robot-pour-l-essai",
        baseURL: "https://passerelle.invalid/v3/ai",
        fetch: async (input, init) => {
          requests.push(String(input));
          const body = JSON.parse(String(init?.body)) as { prompt?: unknown };
          expect(body.prompt).toBeDefined();
          return new Response(
            JSON.stringify({
              content: [
                { type: "text", text: JSON.stringify(recorded.output) },
              ],
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 4210, noCache: 4210 },
                outputTokens: { total: 380, text: 380 },
              },
              providerMetadata: {
                gateway: {
                  routing: {
                    finalProvider: fictitiousProvider("a"),
                    ...(modelAttempts ? { modelAttempts } : {}),
                  },
                  generationId: "gen-passerelle-1",
                },
              },
              // Ce que la passerelle déployée n'expose pas comme modèle servi : jamais lu.
              response: { id: "r1", modelId: fallback },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        },
      });
    const unsure = memoryPorts();
    const first = await call(unsure.ports, modelId => answer()(modelId));
    expect(first.status).toBe("output");
    // Le modèle servi n'est pas sûr : null, et le coût au plus cher des modèles configurés.
    expect(unsure.events.at(-1)).toMatchObject({
      outcome: {
        status: "completed",
        modelServed: null,
        costSource: "prices",
        costCents: tokensCents({ input: 300, output: 1_500 }, 4210, 380),
        regionVerified: true,
      },
    });
    const named = memoryPorts();
    await call(named.ports, modelId =>
      answer([
        { modelId: primary, success: false },
        { modelId: fallback, success: true },
      ])(modelId)
    );
    expect(named.events.at(-1)).toMatchObject({
      outcome: {
        modelServed: fallback,
        costCents: tokensCents({ input: 100, output: 500 }, 4210, 380),
      },
    });
    expect(requests).toEqual([
      "https://passerelle.invalid/v3/ai/language-model",
      "https://passerelle.invalid/v3/ai/language-model",
    ]);
    expect(network.refused).toEqual([]);
  });

  it("le modèle servi : sûr sans secours, sinon nommé par la passerelle parmi les modèles configurés", () => {
    const alone = { ...config, fallbackModels: [] };
    expect(servedModel(alone, undefined)).toBe(primary);
    expect(servedModel(config, undefined)).toBeNull();
    const attempts = (...list: unknown[]) => ({
      gateway: { routing: { modelAttempts: list } },
    });
    expect(
      servedModel(config, attempts({ modelId: fallback, success: true }))
    ).toBe(fallback);
    expect(
      servedModel(config, attempts({ modelId: fallback, success: false }))
    ).toBeNull();
    // Un modèle hors de la configuration n'est jamais gardé.
    expect(
      servedModel(
        config,
        attempts({ modelId: fictitiousModel("autre@x"), success: true })
      )
    ).toBeNull();
  });

  it("des jetons rapportés hors des bornes d'une colonne integer : le montant réservé compte", async () => {
    const { ports, events } = memoryPorts();
    const result = await call(
      ports,
      recordedModel({
        ...recorded,
        usage: { input: 3_000_000_000, output: 380 },
      }).factory
    );
    expect(result.status).toBe("output");
    const reserved = (events[0] as { cents: number }).cents;
    expect(events.at(-1)).toMatchObject({
      outcome: {
        inputTokens: null,
        outputTokens: 380,
        costCents: reserved,
        costSource: "reserved",
      },
    });
  });

  it("une page dense en idéogrammes : la réservation couvre le coût soldé, même à un jeton par octet", async () => {
    const dense = "医院招聘麻醉科医生床位一百二十张".repeat(200);
    expect(utf8Bytes(dense)).toBe(dense.length * 3);
    const { ports, events } = memoryPorts();
    const result = await call(
      ports,
      recordedModel({
        ...recorded,
        // Aucun modèle servi nommé : le prix le plus haut ; et le pire découpeur, un jeton par octet.
        served: undefined,
        usage: {
          input: utf8Bytes(system) + utf8Bytes(dense) + 1_500,
          output: EXTRACTION_MAX_OUTPUT_TOKENS,
        },
      }).factory,
      { prompt: dense }
    );
    expect(result.status).toBe("output");
    if (result.status !== "output") return;
    expect(result.report.costCents).toBeLessThanOrEqual(
      result.report.reservedCents
    );
    expect(events.at(-1)).toMatchObject({
      outcome: { costSource: "prices", modelServed: null },
    });
  });

  it("la passerelle déployée : la clé du robot, passée explicitement, jamais une autre", () => {
    expect(() => gatewayModels("")).toThrow("ai_key_missing");
    expect(() => gatewayModels("   ")).toThrow("ai_key_missing");
    const model = gatewayModels("cle-du-robot-pour-l-essai")(primary);
    expect(typeof model === "object" && model.modelId).toBe(primary);
    expect(network.refused).toEqual([]);
  });

  it("lit le coût de la passerelle en millionièmes de dollar", () => {
    expect(gatewayCostMicroUsd("0.0123")).toBe(12_300);
    expect(gatewayCostMicroUsd(0.5)).toBe(500_000);
    expect(gatewayCostMicroUsd("0.0000015")).toBe(2);
    expect(gatewayCostMicroUsd("-1")).toBeNull();
    expect(gatewayCostMicroUsd("abc")).toBeNull();
    expect(gatewayCostMicroUsd(undefined)).toBeNull();
  });
});
