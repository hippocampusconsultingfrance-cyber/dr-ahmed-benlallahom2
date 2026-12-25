import { sql } from "drizzle-orm";
import { rowsOf, type RobotDb } from "./client";

/**
 * L'arrêt général (design § 6.3). `readGuard` échoue fermé : des réglages
 * illisibles valent un arrêt. Le robot arrête par `trigger_stop` (la base
 * n'accepte de lui que robot ou system) et ne lève jamais : `lift_stop`
 * n'est exécutable que par le site, avec une raison écrite.
 */

export type GuardState =
  | { stopped: false; reason: null; schemaVersion: number }
  | {
      stopped: true;
      reason: "general_stop" | "settings_unreadable";
      schemaVersion: number | null;
    };

export async function readGuard(db: RobotDb): Promise<GuardState> {
  try {
    const [row] = rowsOf<{ general_stop: boolean; schema_version: number }>(
      await db.execute(
        sql`SELECT general_stop, schema_version FROM prospection.prosp_settings WHERE id = 1`
      )
    );
    if (!row)
      return {
        stopped: true,
        reason: "settings_unreadable",
        schemaVersion: null,
      };
    const schemaVersion = Number(row.schema_version);
    return row.general_stop
      ? { stopped: true, reason: "general_stop", schemaVersion }
      : { stopped: false, reason: null, schemaVersion };
  } catch {
    return {
      stopped: true,
      reason: "settings_unreadable",
      schemaVersion: null,
    };
  }
}

/** Arrête le robot ; false quand il l'était déjà. */
export async function triggerStop(
  db: RobotDb,
  stop: { actorKind: "robot" | "system"; actorRef: string; reason: string }
): Promise<boolean> {
  const [row] = rowsOf<{ changed: boolean }>(
    await db.execute(
      sql`SELECT prospection.trigger_stop(${stop.actorKind}, ${stop.actorRef}, ${stop.reason}) AS changed`
    )
  );
  return row?.changed === true;
}
