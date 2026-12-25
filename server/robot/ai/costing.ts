import { AI_RESERVATION_MAX_CENTS } from "../../../shared/prospection/constants";
import type { ModelPrice } from "../config";

/**
 * Le coût d'un appel d'IA, en centimes (design § 6.4, EX-M1-03, ENF-30).
 *
 * Avant l'appel, l'estimation réservée : le pire des modèles configurés (le
 * modèle d'extraction et chacun de ses secours, que la passerelle peut
 * servir à sa place), au prix de ROBOT_AI_PRICES (centimes par million de
 * jetons), pour une borne haute des jetons d'entrée (un jeton par octet du
 * texte en UTF-8, plus la consigne et le format de sortie) et tous les
 * jetons de sortie permis. Un jeton couvre au moins un octet : un découpeur
 * par octets ne rend jamais plus de jetons que d'octets, quelle que soit
 * l'écriture (latin, arabe avec ses voyelles brèves, idéogrammes, signes
 * rares). Arrondie au centime supérieur : la réservation est un plafond du
 * coût, pas une moyenne, et le coût soldé ne la dépasse pas tant que la
 * passerelle rapporte ses jetons sous cette borne.
 *
 * Après l'appel, le coût soldé : les jetons rapportés au prix du modèle qui
 * a répondu, quand il est sûr (aucun secours configuré, ou la passerelle le
 * nomme parmi les modèles configurés), sinon au prix du plus cher des
 * modèles configurés ; source « prices ». Sans jetons rapportés, le montant
 * réservé reste, source « reserved ». Le coût que la passerelle rapporte, en
 * dollars, est gardé à part en millionièmes de dollar (cost_micro_usd) :
 * c'est lui que la facture de la passerelle confirme (EX-M16-02).
 */

/** Les jetons du gabarit de conversation et du format de sortie demandé, comptés en plus du texte envoyé. */
export const ESTIMATE_OVERHEAD_TOKENS = 2_000;

/** La taille d'un texte en UTF-8 : la borne haute de ses jetons. */
export const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Le prix le plus haut, entrée et sortie séparément, des modèles donnés ; null si l'un n'est pas tarifé. */
export function worstPrice(
  prices: Readonly<Record<string, ModelPrice>>,
  models: readonly string[]
): ModelPrice | null {
  if (models.length === 0) return null;
  let worst: ModelPrice = { input: 0, output: 0 };
  for (const model of models) {
    if (!Object.hasOwn(prices, model)) return null;
    const price = prices[model]!;
    worst = {
      input: Math.max(worst.input, price.input),
      output: Math.max(worst.output, price.output),
    };
  }
  return worst;
}

/** Les jetons d'entrée comptés pour un texte de `bytes` octets en UTF-8 : jamais moins que le découpeur n'en rend. */
export function estimatedInputTokens(bytes: number): number {
  return Math.ceil(Math.max(0, bytes)) + ESTIMATE_OVERHEAD_TOKENS;
}

/** Des jetons au prix donné, en centimes arrondis au supérieur. */
export function tokensCents(
  price: ModelPrice,
  inputTokens: number,
  outputTokens: number
): number {
  return Math.ceil(
    (inputTokens * price.input + outputTokens * price.output) / 1_000_000
  );
}

/** L'estimation à réserver avant l'appel, pour `inputBytes` octets envoyés : au moins un centime. */
export function estimateCallCents(
  price: ModelPrice,
  inputBytes: number,
  maxOutputTokens: number
): number {
  return Math.max(
    1,
    tokensCents(price, estimatedInputTokens(inputBytes), maxOutputTokens)
  );
}

/**
 * Le plus d'octets d'entrée (en UTF-8) dont l'estimation tient dans
 * `maxCents` centimes, au plus AI_RESERVATION_MAX_CENTS (une réservation
 * plus grosse est refusée par la base) ; 0 si même la consigne seule n'y
 * tient pas.
 */
export function affordableInputBytes(
  price: ModelPrice,
  maxOutputTokens: number,
  maxCents: number = AI_RESERVATION_MAX_CENTS
): number {
  const cents = Math.min(AI_RESERVATION_MAX_CENTS, Math.floor(maxCents));
  if (cents < 1) return 0;
  if (price.input === 0)
    return tokensCents(price, 0, maxOutputTokens) <= cents
      ? Number.MAX_SAFE_INTEGER
      : 0;
  const tokens = Math.floor(
    (cents * 1_000_000 - maxOutputTokens * price.output) / price.input
  );
  const textTokens = tokens - ESTIMATE_OVERHEAD_TOKENS;
  return textTokens > 0 ? textTokens : 0;
}

/** Le coût que rapporte la passerelle (des dollars, en texte ou en nombre), en millionièmes de dollar. */
export function gatewayCostMicroUsd(cost: unknown): number | null {
  const text =
    typeof cost === "number" && Number.isFinite(cost)
      ? String(cost)
      : typeof cost === "string"
        ? cost.trim()
        : "";
  if (!/^\d{1,9}(?:\.\d{1,12})?$/.test(text)) return null;
  const micro = Math.ceil(Number(text) * 1_000_000 - 1e-6);
  return Number.isSafeInteger(micro) && micro <= 2_147_483_647
    ? Math.max(0, micro)
    : null;
}
