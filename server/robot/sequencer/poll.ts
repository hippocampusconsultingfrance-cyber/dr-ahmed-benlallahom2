import { sql } from "drizzle-orm";
import { rowsOf, type RobotDb } from "../db/client";
import { applySequencerEvents } from "./events";
import type { SequencerPort } from "./port";

/**
 * Le relevé des événements du séquenceur (tick, sans condition, design
 * § 3.4 étape 6), toutes les 15 minutes à partir de sequencer_polled_at, à
 * côté du webhook : les pages à partir du curseur enregistré, appliquées
 * comme celles du webhook (un doublon n'a aucun effet), puis le curseur et
 * la date. S'il reste des pages au-delà de la limite d'un tick, la date
 * n'avance pas et le tick suivant continue.
 */
export const POLL_INTERVAL_MS = 15 * 60_000;
export const POLL_MAX_PAGES = 10;

export type PollOutcome =
  | { polled: false; reason: "not_due" | "sequencer_unconfigured" }
  | { polled: true; applied: number; duplicates: number; pages: number };

export async function pollSequencerEvents(
  db: RobotDb,
  sequencer: SequencerPort | null,
  deps: { pepper: Buffer; now: () => number }
): Promise<PollOutcome> {
  const [settings] = rowsOf<{
    sequencer_cursor: string | null;
    sequencer_polled_at: string | Date | null;
  }>(
    await db.execute(sql`
      SELECT sequencer_cursor, sequencer_polled_at FROM prospection.prosp_settings WHERE id = 1`)
  );
  if (!settings) throw new Error("settings_unreadable");
  const now = deps.now();
  const last =
    settings.sequencer_polled_at === null
      ? null
      : new Date(settings.sequencer_polled_at).getTime();
  if (last !== null && now - last < POLL_INTERVAL_MS)
    return { polled: false, reason: "not_due" };
  if (sequencer === null)
    return { polled: false, reason: "sequencer_unconfigured" };

  let cursor = settings.sequencer_cursor;
  let applied = 0;
  let duplicates = 0;
  let pages = 0;
  let hasMore = true;
  while (hasMore && pages < POLL_MAX_PAGES) {
    const page = await sequencer.listEvents(cursor);
    pages += 1;
    const result = await applySequencerEvents(db, page.events, {
      via: "poll",
      pepper: deps.pepper,
    });
    applied += result.applied;
    duplicates += result.duplicates;
    cursor =
      page.cursor !== null && page.cursor.length <= 200 ? page.cursor : cursor;
    hasMore = page.hasMore;
  }
  await db.execute(sql`
    UPDATE prospection.prosp_settings SET sequencer_cursor = ${cursor},
      sequencer_polled_at = CASE WHEN ${hasMore}::boolean THEN sequencer_polled_at
                                 ELSE ${new Date(now).toISOString()}::timestamptz END
    WHERE id = 1`);
  return { polled: true, applied, duplicates, pages };
}
