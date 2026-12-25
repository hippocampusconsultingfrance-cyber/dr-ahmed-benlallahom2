import { sql } from "drizzle-orm";
import {
  AI_RESERVATION_MAX_CENTS,
  type AiCallPurpose,
} from "../../../shared/prospection/constants";
import { mutationRowCount } from "../../dbMutation";
import { rowsOf, type RobotDb } from "./client";

/**
 * Les dépenses d'IA en centimes (design § 6.4) : chaque appel réserve son
 * montant avant de partir, par `reserve_ai_spend`, sous le verrou de la ligne
 * des réglages (aucune réservation concurrente ne dépasse un plafond).
 * Refus : spend_100 au-delà d'un plafond (mois, jour de Paris,
 * établissement), spend_80 au-delà du seuil souple, general_stop à l'arrêt,
 * settings_unreadable ou spend_counter_unavailable quand la base ne répond
 * pas ou refuse (hors de READ COMMITTED, par exemple) : sans compteur, pas
 * d'appel.
 */

declare const reservationBrand: unique symbol;

/** Une réservation faite : seule `reserveSpend` en fabrique. */
export type SpendReservation = {
  readonly reference: string;
  readonly cents: number;
  readonly [reservationBrand]: true;
};

export type SpendRefusal =
  | "spend_80"
  | "spend_100"
  | "general_stop"
  | "settings_unreadable"
  | "spend_counter_unavailable";

export type SpendDecision =
  | { ok: true; reservation: SpendReservation }
  | { ok: false; refusal: SpendRefusal };

const REFUSALS: readonly string[] = [
  "spend_80",
  "spend_100",
  "general_stop",
  "settings_unreadable",
];

export async function reserveSpend(
  db: RobotDb,
  request: {
    establishmentId: number | null;
    purpose: AiCallPurpose;
    /** L'identifiant du modèle, lu dans la configuration du robot. */
    model: string;
    cents: number;
  }
): Promise<SpendDecision> {
  const cents = Math.ceil(request.cents);
  if (!Number.isFinite(cents) || cents < 1 || cents > AI_RESERVATION_MAX_CENTS)
    throw new Error("spend_refused:amount");
  try {
    const [row] = rowsOf<{ reference: string | null; refusal: string | null }>(
      await db.execute(sql`
        SELECT reference, refusal FROM prospection.reserve_ai_spend(
          ${request.establishmentId}::integer, ${request.purpose}, ${request.model}, ${cents}::integer)`)
    );
    if (row?.reference)
      return {
        ok: true,
        reservation: { reference: row.reference, cents } as SpendReservation,
      };
    return {
      ok: false,
      refusal:
        row?.refusal && REFUSALS.includes(row.refusal)
          ? (row.refusal as SpendRefusal)
          : "spend_counter_unavailable",
    };
  } catch {
    return { ok: false, refusal: "spend_counter_unavailable" };
  }
}

/**
 * L'issue d'un appel : parti (completed, failed), avec son coût s'il est
 * connu ; ou jamais parti (released, compté à 0), sans coût ni génération,
 * ce que la base exige aussi (ai_call_refused:released_after_call).
 */
type SpendOutcome =
  | {
      status: "completed" | "failed";
      costCents?: number | null;
      generationId?: string | null;
      servedProvider?: string | null;
      inputTokens?: number | null;
      outputTokens?: number | null;
      errorCode?: string | null;
    }
  | { status: "released"; errorCode?: string | null };

/** Solde une réservation avec le coût réel (ou le montant réservé, faute de mieux). */
export async function completeSpend(
  db: RobotDb,
  reservation: SpendReservation,
  outcome: SpendOutcome
): Promise<boolean> {
  const call = outcome.status === "released" ? null : outcome;
  return (
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_ai_calls
        SET status = ${outcome.status}, cost_cents = ${call?.costCents ?? null},
            generation_id = ${call?.generationId ?? null}, served_provider = ${call?.servedProvider ?? null},
            input_tokens = ${call?.inputTokens ?? null}, output_tokens = ${call?.outputTokens ?? null},
            error_code = ${outcome.errorCode ?? null}, completed_at = now()
        WHERE reference = ${reservation.reference} AND status = 'reserved'`)
    ) === 1
  );
}

/** Les réservations restées ouvertes après 15 minutes : expirées, toujours comptées. */
export async function expireAiReservations(db: RobotDb): Promise<number> {
  return mutationRowCount(
    await db.execute(sql`
      UPDATE prospection.prosp_ai_calls SET status = 'expired', completed_at = now()
      WHERE status = 'reserved' AND expires_at < now()`)
  );
}
