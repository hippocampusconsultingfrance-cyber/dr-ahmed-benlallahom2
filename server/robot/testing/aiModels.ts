import { readFileSync } from "node:fs";
import path from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import type { AiModelFactory } from "../ai/gateway";

/**
 * Les modèles d'IA des essais du robot (I8) : des réponses enregistrées
 * (server/testing/fixtures/robot/ai/*.json) rendues par MockLanguageModelV4,
 * sans réseau ni module simulé. Aucun identifiant de modèle n'est écrit dans
 * le dépôt (noHardcodedModels.test.ts) : ceux des essais sont fictifs et
 * bâtis à l'exécution, les fournisseurs aussi.
 */

export const AI_FIXTURES = path.resolve(
  import.meta.dirname,
  "../../testing/fixtures/robot/ai"
);

/** Un identifiant `createur/modele` fictif, bâti à l'exécution. */
export const fictitiousModel = (name: string) =>
  [["createur", "fictif"].join("-"), name].join("/");

/** Un fournisseur fictif de la passerelle. */
export const fictitiousProvider = (name: string) =>
  ["fournisseur", name].join("-");

/** Une réponse enregistrée : la sortie du modèle, ses jetons, et ce que la passerelle rapporte. */
export type RecordedResponse = {
  /** La sortie JSON du modèle (sérialisée à l'envoi) ; ou `text`, brut, pour une sortie non conforme. */
  output?: unknown;
  text?: string;
  usage: { input: number; output: number };
  /** providerMetadata.gateway ; `provider` y devient routing.finalProvider (fictif). */
  gateway?: {
    provider?: string | null;
    attempts?: string[];
    cost?: string;
    generationId?: string;
  };
  /** Le modèle qui a répondu, par son nom fictif : nommé dans routing.modelAttempts (rien sinon). */
  served?: string;
  /**
   * Ce que la réponse écrit dans response.modelId, par son nom fictif (le
   * modèle demandé sinon, comme la passerelle déployée) : jamais lu comme le
   * modèle servi.
   */
  responseModel?: string;
};

export type AiFixture = {
  description: string;
  establishment: { name: string; domain: string };
  pages: { url: string; finalUrl?: string; text: string }[];
  response: RecordedResponse;
};

export function readAiFixture(name: string): AiFixture {
  return JSON.parse(
    readFileSync(path.join(AI_FIXTURES, `${name}.json`), "utf8")
  ) as AiFixture;
}

type Answer = RecordedResponse | Error;

/**
 * Un modèle qui rend les réponses données, une par appel (la dernière se
 * répète) ; `requested` garde les identifiants demandés, `before` est
 * attendu au début de chaque appel (lire la base à ce moment-là).
 */
export function recordedModel(
  answers: Answer | readonly Answer[] | ((call: number) => Answer),
  options: { before?: () => Promise<void> } = {}
) {
  const requested: string[] = [];
  let calls = 0;
  const next = (): Answer => {
    const index = calls++;
    if (typeof answers === "function") return answers(index);
    if (Array.isArray(answers))
      return answers[Math.min(index, answers.length - 1)]!;
    return answers as Answer;
  };
  let currentModelId = "";
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      await options.before?.();
      const answer = next();
      if (answer instanceof Error) throw answer;
      const gateway: Record<string, unknown> = {};
      if (answer.gateway?.provider !== null) {
        const routing: Record<string, unknown> = {};
        if (answer.gateway?.provider)
          routing.finalProvider = fictitiousProvider(answer.gateway.provider);
        if (answer.gateway?.attempts)
          routing.attempts = answer.gateway.attempts.map(provider => ({
            provider: fictitiousProvider(provider),
          }));
        if (answer.served)
          routing.modelAttempts = [
            { modelId: fictitiousModel(answer.served), success: true },
          ];
        if (Object.keys(routing).length > 0) gateway.routing = routing;
      }
      if (answer.gateway?.cost) gateway.cost = answer.gateway.cost;
      if (answer.gateway?.generationId)
        gateway.generationId = answer.gateway.generationId;
      return {
        content: [
          {
            type: "text",
            text: answer.text ?? JSON.stringify(answer.output ?? {}),
          },
        ],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: {
            total: answer.usage.input,
            noCache: answer.usage.input,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: {
            total: answer.usage.output,
            text: answer.usage.output,
            reasoning: 0,
          },
        },
        providerMetadata: { gateway: gateway as Record<string, never> },
        response: {
          id: `reponse-${calls}`,
          modelId: answer.responseModel
            ? fictitiousModel(answer.responseModel)
            : currentModelId,
          timestamp: new Date(0),
        },
        warnings: [],
      };
    },
  });
  const factory: AiModelFactory = modelId => {
    requested.push(modelId);
    currentModelId = modelId;
    return model;
  };
  return { model, factory, requested };
}
