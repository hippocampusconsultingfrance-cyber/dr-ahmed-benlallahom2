import {
  APICallError,
  createGateway,
  generateText,
  NoObjectGeneratedError,
  Output,
  type LanguageModel,
} from "ai";
import type { z } from "zod";
import type { AiCallPurpose } from "../../../shared/prospection/constants";
import { raiseAlert } from "../db/alerts";
import type { RobotDb } from "../db/client";
import { triggerStop } from "../db/guard";
import {
  completeSpend,
  reserveSpend,
  type SpendDecision,
  type SpendOutcome,
  type SpendRefusal,
  type SpendReservation,
} from "../db/spend";
import type { ModelPrice, RobotConfig } from "../config";
import {
  estimateCallCents,
  gatewayCostMicroUsd,
  tokensCents,
  utf8Bytes,
  worstPrice,
} from "./costing";

/**
 * L'appel d'IA du robot (design § 6.5, décisions 11 et 12) : la seule porte
 * du robot vers un modèle.
 *
 *  - la clé : ROBOT_AI_GATEWAY_API_KEY, passée explicitement à
 *    createGateway({ apiKey }) ; sans elle, aucun appel (jamais la clé de la
 *    passerelle du site, ni un jeton OIDC, ni un relais : rien de cela n'est
 *    importé ici) ;
 *  - les modèles : ROBOT_AI_EXTRACTION_MODEL et ROBOT_AI_FALLBACK_MODELS,
 *    lus dans la configuration, jamais écrits dans le code ;
 *  - la réservation d'abord : l'estimation en centimes est réservée par
 *    reserve_ai_spend avant l'appel, et un refus (plafonds du jour ou du
 *    mois, seuil de 80 %, plafond de l'établissement, arrêt, réglages
 *    illisibles, compteur injoignable) veut dire aucun appel : l'échec est
 *    fermé ;
 *  - la requête : aucune clé `tools` (le modèle qui lit une page n'a aucun
 *    outil, ENF-06), maxRetries 0 (une seule requête par réservation), et
 *    des options de passerelle réduites à only (ROBOT_AI_PROVIDER_ALLOWLIST),
 *    models (les secours), disallowPromptTraining, zeroDataRetention et les
 *    étiquettes de la tâche et de la version de consigne ;
 *  - la région : un fournisseur servi hors de la liste autorisée fait jeter
 *    la réponse ; le robot est arrêté d'abord, puis l'alerte urgente
 *    region_violation est levée (elle nomme le premier fournisseur hors de
 *    la liste) et l'appel soldé (region_verified false, erreur
 *    region_violation), chacun à son tour même si le précédent a échoué. Un
 *    fournisseur non rapporté laisse la réponse, avec region_verified false
 *    et sans erreur au journal des appels (le constat ai_region_unverified
 *    du bilan quotidien le compte) ;
 *  - la facturation : seul un refus de la passerelle elle-même (statut HTTP
 *    402, ou le type de son corps d'erreur), jamais un texte, rend la
 *    réservation (released, ai_billing_unavailable), alerte, et arrête les
 *    appels de la passe (mode dégradé : le reste du robot continue). Une
 *    réponse rendue, même non conforme, est un appel parti et facturé ;
 *  - le modèle servi : la passerelle déployée ne rapporte pas le modèle qui
 *    a répondu dans response.modelId (elle y laisse le modèle demandé). Il
 *    est sûr sans secours configuré ; avec des secours, seulement si les
 *    métadonnées de la passerelle le nomment parmi les modèles configurés.
 *    Sinon il reste inconnu (null) et le coût soldé est compté au plus cher
 *    des modèles configurés. Les noms lus dans ces métadonnées
 *    (routing.finalProvider, resolvedProvider, attempts, modelAttempts) ne
 *    sont pas typés par le paquet installé : ils sont lus sans confiance, et
 *    la préproduction confirme qu'ils sont rapportés (sinon region_verified
 *    reste faux et le modèle servi inconnu, jamais l'inverse) ;
 *  - le journal : chaque appel parti est soldé (ENF-21, EX-M16-02) avec la
 *    génération, le fournisseur et le modèle servis, les jetons, le coût et
 *    sa source, la version de consigne et l'entité (l'établissement).
 */

/** Le modèle d'un identifiant `createur/modele` : la passerelle déployée, un modèle factice en test. */
export type AiModelFactory = (modelId: string) => LanguageModel;

/** La passerelle du robot, avec sa propre clé ; sans clé, aucun modèle. */
export function gatewayModels(apiKey: string): AiModelFactory {
  if (!apiKey.trim()) throw new Error("ai_key_missing");
  const gateway = createGateway({ apiKey });
  return modelId => gateway(modelId);
}

/** Ce que l'appel lit de la configuration : jamais un identifiant écrit dans le code. */
export type AiCallConfig = Pick<
  RobotConfig["ai"],
  | "extractionModel"
  | "fallbackModels"
  | "providerAllowlist"
  | "prices"
  | "zeroDataRetention"
>;

/** Les écritures de l'appel : la base du robot en production, des faux dans gateway.test. */
export type AiCallPorts = {
  reserve(request: {
    establishmentId: number | null;
    purpose: AiCallPurpose;
    model: string;
    cents: number;
  }): Promise<SpendDecision>;
  complete(
    reservation: SpendReservation,
    outcome: SpendOutcome
  ): Promise<boolean>;
  alert(
    kind: "region_violation" | "ai_billing_unavailable",
    details: Readonly<Record<string, string | number | boolean | null>>
  ): Promise<void>;
  stop(reason: "region_violation"): Promise<void>;
};

export const AI_ACTOR = "robot:ai";

/** Les écritures sur la base du robot. */
export function databaseAiPorts(db: RobotDb): AiCallPorts {
  return {
    reserve: request => reserveSpend(db, request),
    complete: (reservation, outcome) => completeSpend(db, reservation, outcome),
    alert: (kind, details) =>
      raiseAlert(db, { kind, dedupeKey: kind, details }),
    stop: async reason => {
      await triggerStop(db, {
        actorKind: "system",
        actorRef: AI_ACTOR,
        reason,
      });
    },
  };
}

export type AiCallRequest<T> = {
  config: AiCallConfig;
  model: AiModelFactory;
  purpose: AiCallPurpose;
  /** La version de la consigne : étiquette de la requête et colonne du journal (ENF-21). */
  promptVersion: string;
  establishmentId: number | null;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  maxOutputTokens: number;
  /** Le temps laissé à la requête. */
  timeoutMs: number;
};

/** Ce qu'un appel parti a rapporté, tel qu'il est soldé au journal des appels. */
export type AiCallReport = {
  reference: string;
  reservedCents: number;
  costCents: number;
  modelServed: string | null;
  servedProvider: string | null;
  /**
   * Vrai : chaque fournisseur rapporté est autorisé ; faux : aucun rapporté,
   * ou l'un d'eux hors de la liste (erreur region_violation) ; null : aucune
   * réponse.
   */
  regionVerified: boolean | null;
};

export type AiCallResult<T> =
  /** Aucun appel : la réservation est refusée, ou l'estimation impossible. */
  | {
      status: "refused";
      refusal: SpendRefusal | "estimate_unavailable" | "estimate_too_high";
    }
  | { status: "output"; output: T; report: AiCallReport }
  /** Réponse jetée, robot arrêté. */
  | { status: "region_violation"; report: AiCallReport }
  /** Réservation rendue, aucun coût. */
  | { status: "billing_unavailable"; reference: string }
  | { status: "failed"; errorCode: string; report: AiCallReport };

/** Les options de passerelle d'une requête : rien d'autre que ces cinq clés. */
export function gatewayOptions(
  config: AiCallConfig,
  purpose: AiCallPurpose,
  promptVersion: string
) {
  return {
    only: [...config.providerAllowlist],
    models: [...config.fallbackModels],
    disallowPromptTraining: true,
    zeroDataRetention: config.zeroDataRetention,
    tags: [`task:${purpose}`, `prompt:${promptVersion}`],
  };
}

const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const GENERATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
/** Le plus grand entier d'une colonne integer (jetons, centimes). */
const INT4_MAX = 2_147_483_647;

type Record_ = Record<string, unknown>;
const recordOf = (value: unknown): Record_ | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record_)
    : null;
const textOf = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * Les fournisseurs qui ont reçu la requête, d'après les métadonnées de la
 * passerelle : celui qui a servi, et chacun des essais rapportés (la
 * requête leur a été envoyée, même s'ils ont échoué).
 */
export function servedProviders(providerMetadata: unknown): string[] {
  const routing = recordOf(
    recordOf(recordOf(providerMetadata)?.gateway)?.routing
  );
  if (!routing) return [];
  const providers = [
    textOf(routing.finalProvider) ?? textOf(routing.resolvedProvider),
  ];
  if (Array.isArray(routing.attempts))
    for (const attempt of routing.attempts)
      providers.push(textOf(recordOf(attempt)?.provider));
  return [...new Set(providers.filter((p): p is string => p !== null))];
}

/**
 * Le modèle qui a répondu, ou null s'il n'est pas sûr. Sans secours
 * configuré, la passerelle ne sert que le modèle demandé. Avec des secours,
 * seulement le modèle que ses métadonnées nomment (le dernier essai réussi
 * de routing.modelAttempts), s'il est l'un des modèles configurés. Jamais
 * response.modelId : la passerelle déployée y laisse le modèle demandé.
 */
export function servedModel(
  config: AiCallConfig,
  providerMetadata: unknown
): string | null {
  const primary = config.extractionModel;
  if (!primary) return null;
  if (config.fallbackModels.length === 0) return primary;
  const routing = recordOf(
    recordOf(recordOf(providerMetadata)?.gateway)?.routing
  );
  const attempts = Array.isArray(routing?.modelAttempts)
    ? routing.modelAttempts
    : [];
  const named = attempts
    .map(attempt => recordOf(attempt))
    .filter(attempt => attempt?.success === true)
    .map(attempt => textOf(attempt?.modelId))
    .at(-1);
  return named && [primary, ...config.fallbackModels].includes(named)
    ? named
    : null;
}

/** Une erreur de la passerelle (@ai-sdk/gateway la marque ainsi ; le paquet n'est pas une dépendance directe). */
const GATEWAY_ERROR = Symbol.for("vercel.ai.gateway.error");
const isGatewayError = (value: unknown) =>
  recordOf(value)?.[GATEWAY_ERROR as unknown as string] === true;
const BILLING_ERROR_TYPES = new Set(["insufficient_funds", "payment_required"]);

/**
 * Un refus de la passerelle pour défaut de crédit : le statut HTTP 402 d'une
 * erreur de la passerelle ou d'un appel HTTP, ou le type du corps d'erreur
 * qu'elle a rendu (insufficient_funds, payment_required). Jamais un texte :
 * une sortie du modèle (dans NoObjectGeneratedError et ses causes) ne peut
 * pas se faire passer pour un refus, l'appel qui l'a rendue est parti.
 */
export function isBillingRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth++) {
    if (NoObjectGeneratedError.isInstance(current)) return false;
    const structured =
      APICallError.isInstance(current) || isGatewayError(current);
    if (!structured) return false;
    const record = recordOf(current)!;
    if (record.statusCode === 402) return true;
    const type = textOf(recordOf(recordOf(record.data)?.error)?.type);
    if (type && BILLING_ERROR_TYPES.has(type.toLowerCase())) return true;
    current = record.cause;
  }
  return false;
}

/** Une erreur de délai, ou l'une de ses causes (la passerelle déployée l'enveloppe dans une erreur 500). */
function isTimeout(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth++) {
    const record = recordOf(current);
    if (record?.name === "TimeoutError" || record?.name === "AbortError")
      return true;
    current = record?.cause;
  }
  return false;
}

/**
 * Le code d'un échec, sans rien de la réponse ni de la page : ai_timeout
 * quand le délai de la requête est échu (`timedOut`), même si la passerelle
 * a rendu l'abandon comme une erreur 500.
 */
function failureCode(error: unknown, timedOut: boolean): string {
  if (NoObjectGeneratedError.isInstance(error)) return "output_invalid";
  if (timedOut || isTimeout(error)) return "ai_timeout";
  const record = recordOf(error);
  const status = record?.statusCode;
  return typeof status === "number" && Number.isInteger(status)
    ? `ai_http_${status}`
    : "ai_error";
}

type Usage = { inputTokens?: number; outputTokens?: number } | undefined;
/** Un nombre de jetons que la colonne integer peut garder, sinon null (le montant réservé compte alors). */
const tokenCount = (value: number | undefined) =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= INT4_MAX
    ? value
    : null;

/** Ce que la passerelle a rapporté d'un appel parti ; null quand elle n'a rendu aucune réponse. */
type Reported = { usage: Usage; providerMetadata: unknown } | null;

/** Ce qu'un appel parti rapporte, et son coût soldé (design § 6.4). */
function settlement(
  config: AiCallConfig,
  reservation: SpendReservation,
  reported: Reported
) {
  const inputTokens = tokenCount(reported?.usage?.inputTokens);
  const outputTokens = tokenCount(reported?.usage?.outputTokens);
  const modelServed = reported
    ? servedModel(config, reported.providerMetadata)
    : null;
  const metadata = recordOf(recordOf(reported?.providerMetadata)?.gateway);
  const generationId = textOf(metadata?.generationId);
  const providers = servedProviders(reported?.providerMetadata);
  const served = providers[0] ?? null;
  const allowed = new Set(config.providerAllowlist);
  // Sans réponse de la passerelle, aucune région à vérifier : null, ni vraie ni fausse.
  const regionVerified = reported
    ? providers.length > 0 && providers.every(p => allowed.has(p))
    : null;
  // Le premier fournisseur hors de la liste : celui que l'alerte nomme (le fournisseur servi peut être autorisé).
  const outside = providers.find(p => !allowed.has(p)) ?? null;
  // Au prix du modèle qui a répondu s'il est sûr, sinon au plus cher des modèles configurés.
  const price: ModelPrice | null =
    (modelServed && Object.hasOwn(config.prices, modelServed)
      ? config.prices[modelServed]!
      : null) ??
    worstPrice(config.prices, [
      ...(config.extractionModel ? [config.extractionModel] : []),
      ...config.fallbackModels,
    ]);
  const cents =
    price && inputTokens !== null && outputTokens !== null
      ? tokensCents(price, inputTokens, outputTokens)
      : null;
  const priced = cents !== null && cents <= INT4_MAX ? cents : null;
  const outcome = {
    costCents: priced ?? reservation.cents,
    costSource: priced === null ? ("reserved" as const) : ("prices" as const),
    costMicroUsd: gatewayCostMicroUsd(metadata?.cost),
    generationId:
      generationId && GENERATION_ID.test(generationId) ? generationId : null,
    servedProvider: served && PROVIDER.test(served) ? served : null,
    modelServed,
    regionVerified,
    inputTokens,
    outputTokens,
  };
  return {
    outcome,
    violation:
      outside === null
        ? null
        : { provider: PROVIDER.test(outside) ? outside : "unreadable" },
  };
}

/** Un appel : estimer, réserver, appeler une fois, solder. */
export async function runAiCall<T>(
  ports: AiCallPorts,
  request: AiCallRequest<T>
): Promise<AiCallResult<T>> {
  const { config } = request;
  const primary = config.extractionModel;
  if (!primary) return { status: "refused", refusal: "estimate_unavailable" };
  const price = worstPrice(config.prices, [primary, ...config.fallbackModels]);
  if (!price) return { status: "refused", refusal: "estimate_unavailable" };
  const cents = estimateCallCents(
    price,
    utf8Bytes(request.system) + utf8Bytes(request.prompt),
    request.maxOutputTokens
  );
  let decision: SpendDecision;
  try {
    decision = await ports.reserve({
      establishmentId: request.establishmentId,
      purpose: request.purpose,
      model: primary,
      cents,
    });
  } catch (error) {
    // Seul un montant hors des bornes de la base lève : aucun appel.
    if (error instanceof Error && error.message === "spend_refused:amount")
      return { status: "refused", refusal: "estimate_too_high" };
    return { status: "refused", refusal: "spend_counter_unavailable" };
  }
  if (!decision.ok) return { status: "refused", refusal: decision.refusal };
  const reservation = decision.reservation;
  const report = (outcome: ReturnType<typeof settlement>["outcome"]) => ({
    reference: reservation.reference,
    reservedCents: reservation.cents,
    costCents: outcome.costCents,
    modelServed: outcome.modelServed,
    servedProvider: outcome.servedProvider,
    regionVerified: outcome.regionVerified,
  });

  // Ce que la passerelle rapporte, lu avant la sortie : une sortie non conforme lève, la région se vérifie quand même.
  let reported: Reported = null;
  let output: T | undefined;
  let failure: { error: unknown } | null = null;
  const timeout = AbortSignal.timeout(request.timeoutMs);
  try {
    const result = await generateText({
      model: request.model(primary),
      system: request.system,
      prompt: request.prompt,
      output: Output.object({ schema: request.schema }),
      maxOutputTokens: request.maxOutputTokens,
      temperature: 0,
      maxRetries: 0,
      abortSignal: timeout,
      providerOptions: {
        gateway: gatewayOptions(config, request.purpose, request.promptVersion),
      },
      onEnd: event => {
        reported = {
          usage: event.usage,
          providerMetadata: event.providerMetadata,
        };
      },
    });
    output = result.output;
    reported ??= {
      usage: result.usage,
      providerMetadata: result.providerMetadata,
    };
  } catch (error) {
    failure = { error };
  }

  // Une sortie non conforme : la passerelle a répondu, ses jetons comptent.
  const invalid =
    failure && NoObjectGeneratedError.isInstance(failure.error)
      ? failure.error
      : null;
  const { outcome, violation } = settlement(
    config,
    reservation,
    reported ??
      (invalid ? { usage: invalid.usage, providerMetadata: undefined } : null)
  );
  // La région d'abord : une violation arrête le robot, quoi qu'ait rendu l'appel.
  if (violation) {
    // La réponse est jetée sans être lue ; l'arrêt passe avant l'alerte et le solde, chacun tenté même si un autre échoue.
    const steps: (() => Promise<unknown>)[] = [
      () => ports.stop("region_violation"),
      () =>
        ports.alert("region_violation", {
          reference: reservation.reference,
          provider: violation.provider,
        }),
      () =>
        ports.complete(reservation, {
          status: "failed",
          ...outcome,
          promptVersion: request.promptVersion,
          errorCode: "region_violation",
        }),
    ];
    for (const step of steps)
      try {
        await step();
      } catch {
        // Une réservation non soldée expire et reste comptée à son montant.
      }
    return { status: "region_violation", report: report(outcome) };
  }
  if (failure && !reported && isBillingRefusal(failure.error)) {
    await ports.complete(reservation, {
      status: "released",
      errorCode: "ai_billing_unavailable",
    });
    await ports.alert("ai_billing_unavailable", {
      reference: reservation.reference,
    });
    return { status: "billing_unavailable", reference: reservation.reference };
  }
  if (failure || output === undefined) {
    // Parti sans réponse conforme : compté (jetons rapportés, sinon le montant réservé).
    const errorCode = failure
      ? failureCode(failure.error, timeout.aborted)
      : "output_missing";
    await ports.complete(reservation, {
      status: "failed",
      ...outcome,
      promptVersion: request.promptVersion,
      errorCode,
    });
    return { status: "failed", errorCode, report: report(outcome) };
  }
  await ports.complete(reservation, {
    status: "completed",
    ...outcome,
    promptVersion: request.promptVersion,
  });
  return { status: "output", output, report: report(outcome) };
}
