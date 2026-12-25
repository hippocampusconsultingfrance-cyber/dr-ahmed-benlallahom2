import { sql } from "drizzle-orm";
import { logError } from "../../_core/logError";
import { raiseAlert } from "../db/alerts";
import { rowsOf, type RobotDb } from "../db/client";
import { sequencerErrorCode, type SequencerPort } from "./port";

/**
 * L'arrêt gagne le séquenceur (tick, sans condition, design § 3.4 étape 7) :
 * une fois par épisode d'arrêt (sequencer_paused_at antérieur à stopped_at,
 * ou jamais posé), pauseAll() puis la date et la ligne de journal
 * sequencer_paused, posées ensemble et une seule fois même si deux instances
 * passent en même temps. Une pause en échec lève l'alerte urgente
 * general_stop (détail `sequencer: pause_failed`), une par épisode d'arrêt,
 * puis remonte : le tick suivant la retente. Lever l'arrêt ne relance
 * jamais le séquenceur : le propriétaire le relance lui-même chez le
 * séquenceur (double geste).
 */
export type PauseOutcome =
  | "paused"
  | "not_stopped"
  | "already_paused"
  | "sequencer_unconfigured";

export async function propagateStop(
  db: RobotDb,
  sequencer: SequencerPort | null
): Promise<PauseOutcome> {
  const [settings] = rowsOf<{
    general_stop: boolean;
    due: boolean;
    episode: string | number | null;
  }>(
    await db.execute(sql`
      SELECT general_stop,
        (sequencer_paused_at IS NULL OR sequencer_paused_at < stopped_at) AS due,
        floor(extract(epoch FROM stopped_at) * 1000)::bigint AS episode
      FROM prospection.prosp_settings WHERE id = 1`)
  );
  if (!settings) throw new Error("settings_unreadable");
  if (!settings.general_stop) return "not_stopped";
  if (!settings.due) return "already_paused";
  if (sequencer === null) {
    await raiseAlert(db, {
      kind: "sequencer_unconfigured",
      dedupeKey: "sequencer_unconfigured",
      details: { adapter: null },
    });
    return "sequencer_unconfigured";
  }
  try {
    await sequencer.pauseAll();
  } catch (error) {
    // Le séquenceur peut encore envoyer des relances : le propriétaire met
    // ses campagnes en pause à la main.
    await raiseAlert(db, {
      kind: "general_stop",
      dedupeKey: `general_stop:pause_failed:${settings.episode ?? "unknown"}`,
      details: {
        sequencer: "pause_failed",
        adapter: sequencer.adapter,
        error: sequencerErrorCode(error),
      },
    }).catch(failure =>
      logError("[Robot] sequencer pause failure not alerted", failure)
    );
    throw error;
  }
  await db.execute(sql`
    WITH paused AS (
      UPDATE prospection.prosp_settings SET sequencer_paused_at = now()
      WHERE id = 1 AND general_stop AND (sequencer_paused_at IS NULL OR sequencer_paused_at < stopped_at)
      RETURNING 1
    )
    INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, metadata)
    SELECT 'robot', 'robot:pause', 'sequencer_paused', 'settings',
      jsonb_build_object('adapter', ${sequencer.adapter}::text)
    FROM paused`);
  return "paused";
}
