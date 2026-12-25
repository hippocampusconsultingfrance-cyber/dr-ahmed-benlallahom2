import { count, desc, eq, isNull, min, sql } from "drizzle-orm";
import {
  prospAlerts,
  prospJobs,
  prospMessages,
  prospSettings,
  prospStatus,
} from "../../drizzle/prospectionSchema";
import { ALERT_KIND_LABELS } from "../../shared/prospection/labels";
import type { AlertKind } from "../../shared/prospection/constants";
import { pendingHandOffsQuery } from "./handoff";
import { prospectionDatabaseError, type ProspectionDb } from "./journal";
import { countPendingSiteOppositions } from "./siteOppositions";
import { readSpend } from "./status";

/**
 * Le panneau d'attention de la prospection, sur la vue d'ensemble (design
 * § 8.3) : { installed: false } quand le schéma n'est pas installé ;
 * sinon les alertes ouvertes (20 au plus, urgentes d'abord), l'arrêt, les
 * brouillons à valider, les tâches en quarantaine, les oppositions
 * transmises en attente, les demandes RGPD à classer, les clients connus
 * encore prospectés, les personnes proches de l'échéance du jour 28, les
 * dépenses à 80 % ou plus, le dernier rapprochement et le battement du
 * robot. Toute autre erreur remonte : l'écran affiche alors « État de la
 * prospection illisible », jamais « Rien à traiter ».
 */

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

export const ATTENTION_ALERTS_MAX = 20;
/** Une mission employeur récente : déposée depuis moins d'un an. */
const KNOWN_CLIENT_MONTHS = 12;

const date = (value: unknown): Date | null =>
  value === null || value === undefined
    ? null
    : value instanceof Date
      ? value
      : new Date(String(value));

export async function readProspectionAttention(db: ProspectionDb) {
  try {
    return await readAttention(db);
  } catch (error) {
    if (prospectionDatabaseError(error)?.code === "42P01")
      return { installed: false as const };
    throw error;
  }
}

async function readAttention(db: ProspectionDb) {
  const [settings] = await db
    .select({
      generalStop: prospSettings.generalStop,
      stopReason: prospSettings.stopReason,
      stoppedAt: prospSettings.stoppedAt,
      monthlyCapCents: prospSettings.monthlyCapCents,
      dailyCapCents: prospSettings.dailyCapCents,
      softCapPercent: prospSettings.softCapPercent,
    })
    .from(prospSettings)
    .where(eq(prospSettings.id, 1))
    .limit(1);
  const [status] = await db
    .select({
      heartbeatAt: prospStatus.heartbeatAt,
      dailyAt: prospStatus.dailyAt,
    })
    .from(prospStatus)
    .where(eq(prospStatus.id, 1))
    .limit(1);
  const alerts = await db
    .select({
      reference: prospAlerts.reference,
      kind: prospAlerts.kind,
      severity: prospAlerts.severity,
      entityRef: prospAlerts.entityRef,
      occurrences: prospAlerts.occurrences,
      firstSeenAt: prospAlerts.firstSeenAt,
      lastSeenAt: prospAlerts.lastSeenAt,
    })
    .from(prospAlerts)
    .where(isNull(prospAlerts.resolvedAt))
    .orderBy(
      desc(sql`${prospAlerts.severity} = 'urgent'`),
      desc(prospAlerts.lastSeenAt)
    )
    .limit(ATTENTION_ALERTS_MAX);
  const [drafts] = await db
    .select({ count: count(), oldest: min(prospMessages.createdAt) })
    .from(prospMessages)
    .where(eq(prospMessages.status, "draft"));
  const [quarantined] = await db
    .select({ count: count() })
    .from(prospJobs)
    .where(eq(prospJobs.status, "quarantined"));
  const [inbox] = rowsOf<{ pending: number | string; oldest: unknown }>(
    await pendingHandOffsQuery(db)
  );
  const siteOppositionsPending = await countPendingSiteOppositions(db);
  const [knownClients] = rowsOf<{ count: number | string }>(
    await db.execute(sql`
      SELECT count(DISTINCT e.id)::int AS count
      FROM prospection.prosp_establishments e
      WHERE e.primary_domain IS NOT NULL
        AND EXISTS (SELECT 1 FROM prospection.prosp_messages m
                    WHERE m.establishment_id = e.id AND m.status IN ('queued', 'pushed', 'sent'))
        AND EXISTS (SELECT 1 FROM public.client_briefs b
                    WHERE lower(split_part(b.email, '@', 2)) = e.primary_domain
                      AND b.created_at >= now() - make_interval(months => ${KNOWN_CLIENT_MONTHS}))`)
  );
  const [nearDeadline] = rowsOf<{ count: number | string }>(
    await db.execute(sql`
      SELECT count(*)::int AS count FROM prospection.prosp_contacts
      WHERE kind = 'person' AND status <> 'erased' AND info_notice_sent_at IS NULL
        AND info_deadline_at <= now() + interval '3 days'`)
  );
  const [reconciliation] = rowsOf<{
    outcome: string;
    finished_at: unknown;
    started_at: unknown;
    unacknowledged: number | string;
  }>(
    await db.execute(sql`
      SELECT r.outcome, r.finished_at, r.started_at,
        (SELECT count(*)::int FROM jsonb_array_elements(r.gaps) g
         WHERE NOT EXISTS (SELECT 1 FROM prospection.prosp_reconciliation_acks a
                           WHERE a.gap_key = g->>'gap_key')) AS unacknowledged
      FROM prospection.prosp_reconciliation_runs r
      ORDER BY r.id DESC LIMIT 1`)
  );
  const spend = await readSpend(db);
  const percent = (used: number, cap: number) =>
    cap > 0 ? Math.round((used * 100) / cap) : used > 0 ? 100 : 0;
  const monthPercent = percent(
    spend.monthCents,
    settings?.monthlyCapCents ?? 0
  );
  const dayPercent = percent(spend.dayCents, settings?.dailyCapCents ?? 0);
  const softCap = settings?.softCapPercent ?? 80;
  return {
    installed: true as const,
    stop: settings
      ? {
          active: settings.generalStop,
          reason: settings.stopReason,
          since: settings.stoppedAt,
        }
      : null,
    alerts: alerts.map(alert => ({
      ...alert,
      label: Object.hasOwn(ALERT_KIND_LABELS, alert.kind)
        ? ALERT_KIND_LABELS[alert.kind as AlertKind]
        : alert.kind,
    })),
    drafts: {
      count: Number(drafts?.count ?? 0),
      oldestAt: date(drafts?.oldest),
    },
    quarantinedJobs: Number(quarantined?.count ?? 0),
    inbox: {
      pending: Number(inbox?.pending ?? 0),
      oldestAt: date(inbox?.oldest),
    },
    siteOppositionsPending,
    knownClientActive: Number(knownClients?.count ?? 0),
    contactsNearDeadline: Number(nearDeadline?.count ?? 0),
    spend: {
      monthPercent,
      dayPercent,
      atLeastSoftCap: monthPercent >= softCap || dayPercent >= softCap,
    },
    reconciliation: reconciliation
      ? {
          outcome: reconciliation.outcome,
          at: date(reconciliation.finished_at ?? reconciliation.started_at),
          unacknowledgedGaps: Number(reconciliation.unacknowledged ?? 0),
        }
      : null,
    heartbeatAt: status?.heartbeatAt ?? null,
    dailyAt: status?.dailyAt ?? null,
  };
}
