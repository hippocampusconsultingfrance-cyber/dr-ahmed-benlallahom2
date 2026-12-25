import { sql, type SQL } from "drizzle-orm";
import {
  URGENT_ALERT_KINDS,
  type AlertKind,
  type UrgentAlertKind,
} from "../../../shared/prospection/constants";
import type { UrgentChannel } from "../urgentChannel";
import { newReference, rowsOf, type RobotDb } from "./client";

/**
 * Les alertes (décision 22, design § 6.6) : une ligne par dedupe_key tant
 * qu'elle n'est pas résolue (les suivantes comptent des occurrences) ;
 * urgente exactement pour URGENT_ALERT_KINDS (CHECK de la base). Les détails
 * sont des codes et des comptes, jamais une adresse.
 */

export type AlertDetails = Readonly<
  Record<string, string | number | boolean | null>
>;

export type AlertInput = {
  kind: AlertKind;
  dedupeKey: string;
  entityRef?: string | null;
  details?: AlertDetails;
  /** Une condition SQL : l'alerte n'est levée que si elle tient au moment du lot. */
  when?: SQL;
};

export function isUrgentAlertKind(kind: AlertKind): kind is UrgentAlertKind {
  return (URGENT_ALERT_KINDS as readonly string[]).includes(kind);
}

/** L'insertion ou le comptage, non envoyé (utilisable dans un `db.batch`). */
export function raiseAlertQuery(db: RobotDb, alert: AlertInput) {
  const details = JSON.stringify(alert.details ?? {});
  // Ni les détails, ni la référence, ni la clé de dédoublonnage (CHECK de chacune) : jamais une adresse.
  if (
    details.includes("@") ||
    alert.entityRef?.includes("@") ||
    alert.dedupeKey.includes("@")
  )
    throw new Error("alert_refused:address");
  return db.execute(sql`
    INSERT INTO prospection.prosp_alerts (reference, kind, severity, dedupe_key, entity_ref, details)
    SELECT ${newReference("ALR-")}, ${alert.kind},
      ${isUrgentAlertKind(alert.kind) ? "urgent" : "warning"}, ${alert.dedupeKey},
      ${alert.entityRef ?? null}, ${details}::jsonb
    WHERE ${alert.when ?? sql`TRUE`}
    ON CONFLICT (dedupe_key) WHERE resolved_at IS NULL
    DO UPDATE SET occurrences = prospection.prosp_alerts.occurrences + 1, last_seen_at = now()`);
}

export async function raiseAlert(
  db: RobotDb,
  alert: AlertInput
): Promise<void> {
  await raiseAlertQuery(db, alert);
}

export type UrgentDispatch = { sent: number; waiting: number };

/**
 * Envoie les alertes urgentes ouvertes au canal du robot : une par type et
 * par heure au plus, comptée dans la base (une autre instance a pu envoyer).
 * L'envoi couvre toutes les alertes ouvertes de ce type ; un échec les laisse
 * pour le passage suivant.
 */
export async function dispatchUrgentAlerts(
  db: RobotDb,
  channel: UrgentChannel
): Promise<UrgentDispatch> {
  const pending = rowsOf<{ kind: UrgentAlertKind; reference: string }>(
    await db.execute(sql`
      SELECT a.kind, a.reference FROM prospection.prosp_alerts a
      WHERE a.severity = 'urgent' AND a.resolved_at IS NULL AND a.urgent_sent_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM prospection.prosp_alerts b
                        WHERE b.kind = a.kind AND b.urgent_sent_at > now() - interval '1 hour')
      ORDER BY a.first_seen_at, a.id`)
  );
  const firstByKind = new Map<UrgentAlertKind, string>();
  for (const row of pending)
    if (!firstByKind.has(row.kind)) firstByKind.set(row.kind, row.reference);
  let sent = 0;
  for (const [kind, reference] of firstByKind) {
    if ((await channel.send({ kind, reference })) !== "sent") continue;
    sent += 1;
    await db.execute(sql`
      UPDATE prospection.prosp_alerts SET urgent_sent_at = now()
      WHERE kind = ${kind} AND severity = 'urgent' AND resolved_at IS NULL AND urgent_sent_at IS NULL`);
  }
  return { sent, waiting: firstByKind.size - sent };
}
