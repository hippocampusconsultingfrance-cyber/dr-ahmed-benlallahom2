import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { rowsOf, type RobotDb } from "./client";

/**
 * Le contrôle du poivre des empreintes (design § 4.3) : la base garde, une
 * fois pour toutes, hex(HMAC-SHA256(poivre, "prospection-pepper-check-v1")).
 * Le premier démarrage l'écrit, avec la ligne de journal pepper_check_written,
 * dans la même instruction ; ensuite chaque démarrage compare. Un autre poivre
 * rendrait la liste d'exclusion aveugle : refus, arrêt général et alerte
 * urgente pepper_mismatch (posés par l'appelant).
 */

export const PEPPER_CHECK_LABEL = "prospection-pepper-check-v1";

export function pepperCheckValue(pepper: Buffer): string {
  return createHmac("sha256", pepper).update(PEPPER_CHECK_LABEL).digest("hex");
}

export type PepperCheckOutcome = "ok" | "written" | "mismatch" | "unreadable";

export async function verifyPepperCheck(
  db: RobotDb,
  pepper: Buffer
): Promise<PepperCheckOutcome> {
  const expected = pepperCheckValue(pepper);
  try {
    // Écrite et journalisée seulement si elle manque encore : une seule ligne
    // de journal même si deux instances démarrent ensemble.
    const [written] = rowsOf<{ written: string | number }>(
      await db.execute(sql`
        WITH written AS (
          UPDATE prospection.prosp_settings SET pepper_check = ${expected}
          WHERE id = 1 AND pepper_check IS NULL RETURNING 1
        ), journal AS (
          INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, metadata)
          SELECT 'system', 'robot:pepper_check', 'pepper_check_written', 'settings', '{}'::jsonb FROM written
          RETURNING 1
        )
        SELECT count(*) AS written FROM journal`)
    );
    if (Number(written?.written ?? 0) > 0) return "written";
    const [row] = rowsOf<{ pepper_check: string | null }>(
      await db.execute(
        sql`SELECT pepper_check FROM prospection.prosp_settings WHERE id = 1`
      )
    );
    if (!row?.pepper_check) return "unreadable";
    return row.pepper_check === expected ? "ok" : "mismatch";
  } catch {
    return "unreadable";
  }
}
