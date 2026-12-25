import { sql } from "drizzle-orm";
import { COMPLIANCE_COUNTERS } from "../../../shared/prospection/constants";
import type { RobotStatusFinding } from "../../../shared/prospection/labels";
import { mutationRowCount } from "../../dbMutation";
import { rowsOf, type RobotDb } from "./client";

/**
 * L'état précalculé que le site lit (prosp_status, design § 8.4) : le
 * battement de chaque tick, la date du dernier passage quotidien et les 16
 * premiers caractères de l'empreinte de la dernière ligne du journal. Le site
 * signale un robot silencieux après 15 minutes sans battement ou 26 heures
 * sans passage quotidien.
 */

export async function writeHeartbeat(db: RobotDb): Promise<boolean> {
  return (
    mutationRowCount(
      await db.execute(
        sql`UPDATE prospection.prosp_status SET heartbeat_at = now() WHERE id = 1`
      )
    ) === 1
  );
}

export async function writeDailyMark(db: RobotDb): Promise<boolean> {
  return (
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_status
        SET daily_at = now(),
            chain_head = (SELECT left(row_hash, 16) FROM prospection.prosp_audit_logs
                          ORDER BY chain_seq DESC LIMIT 1)
        WHERE id = 1`)
    ) === 1
  );
}

/** Un constat précalculé (type partagé avec le site, codes de STATUS_FINDING_CODES). */
export type StatusFinding = RobotStatusFinding;

/** Les constats tiennent dans 4 096 octets (CHECK de prosp_status) : au plus ce nombre d'alertes urgentes par type. */
const URGENT_KINDS_LISTED = 10;
const FINDINGS_MAX_BYTES = 3_500;

const iso = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

type StatusRow = {
  general_stop: boolean;
  stopped_at: unknown;
  monthly_cap_cents: number | string;
  daily_cap_cents: number | string;
  soft_cap_percent: number | string;
  month_cents: number | string;
  day_cents: number | string;
  warning_alerts: number | string;
  approved: number | string;
  approved_since: unknown;
  drafts: number | string;
  drafts_since: unknown;
  near_deadline: number | string;
  due_uninformed: number | string;
  due_pushed: number | string;
  quarantined: number | string;
  sent_or_pushed: number | string;
  fresh_reconciliation: boolean;
  last_reconciliation: unknown;
  compliance: unknown;
  broken: number | string | null;
  region_unverified: number | string;
  region_unverified_since: unknown;
};

/**
 * Les constats du robot pour le bilan quotidien du site (design § 8.4),
 * écrits en dernier par la passe quotidienne : arrêt et depuis quand,
 * alertes urgentes ouvertes par type, autres alertes, dépenses au seuil
 * souple ou au plafond, rapprochement manquant (quand des messages ont été
 * poussés), messages approuvés pas encore poussés, plus ancien brouillon,
 * personnes proches de l'échéance du jour 28 ou au-delà, tâches en
 * quarantaine, journal rompu, compteurs de conformité non nuls, appels d'IA
 * des 30 derniers jours dont la passerelle n'a rapporté aucun fournisseur
 * (region_verified faux : la région n'a pas pu être vérifiée). Rend les
 * constats écrits.
 */
export async function computeStatus(db: RobotDb): Promise<StatusFinding[]> {
  const [row] = rowsOf<StatusRow>(
    await db.execute(sql`
      WITH spend AS (
        SELECT
          coalesce(sum(spent), 0) AS month_cents,
          coalesce(sum(spent) FILTER (WHERE (reserved_at AT TIME ZONE 'Europe/Paris')::date
            = (now() AT TIME ZONE 'Europe/Paris')::date), 0) AS day_cents
        FROM (SELECT reserved_at, CASE status WHEN 'released' THEN 0
                WHEN 'completed' THEN coalesce(cost_cents, reserved_cents)
                WHEN 'failed' THEN coalesce(cost_cents, reserved_cents)
                ELSE reserved_cents END AS spent
              FROM prospection.prosp_ai_calls
              WHERE reserved_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'Europe/Paris')) a
      ),
      due AS (
        SELECT c.id, EXISTS (SELECT 1 FROM prospection.prosp_messages m
                             WHERE m.contact_id = c.id AND m.status IN ('queued', 'pushed')) AS live
        FROM prospection.prosp_contacts c
        WHERE c.kind = 'person' AND c.status <> 'erased' AND c.info_notice_sent_at IS NULL
          AND c.info_deadline_at <= now()
      )
      SELECT s.general_stop, s.stopped_at, s.monthly_cap_cents, s.daily_cap_cents, s.soft_cap_percent,
        spend.month_cents, spend.day_cents,
        (SELECT count(*) FROM prospection.prosp_alerts WHERE resolved_at IS NULL AND severity = 'warning') AS warning_alerts,
        (SELECT count(*) FROM prospection.prosp_messages WHERE status = 'approved') AS approved,
        (SELECT min(coalesce(decided_at, created_at)) FROM prospection.prosp_messages WHERE status = 'approved') AS approved_since,
        (SELECT count(*) FROM prospection.prosp_messages WHERE status = 'draft') AS drafts,
        (SELECT min(created_at) FROM prospection.prosp_messages WHERE status = 'draft') AS drafts_since,
        (SELECT count(*) FROM prospection.prosp_contacts WHERE kind = 'person' AND status <> 'erased'
           AND info_notice_sent_at IS NULL AND info_deadline_at > now()
           AND info_deadline_at <= now() + interval '3 days') AS near_deadline,
        (SELECT count(*) FROM due WHERE NOT live) AS due_uninformed,
        (SELECT count(*) FROM due WHERE live) AS due_pushed,
        (SELECT count(*) FROM prospection.prosp_jobs WHERE status = 'quarantined') AS quarantined,
        (SELECT count(*) FROM prospection.prosp_messages WHERE status IN ('pushed', 'sent')) AS sent_or_pushed,
        EXISTS (SELECT 1 FROM prospection.prosp_reconciliation_runs
                WHERE outcome IN ('ok', 'not_applicable')
                  AND started_at >= now() - interval '26 hours') AS fresh_reconciliation,
        (SELECT max(started_at) FROM prospection.prosp_reconciliation_runs
         WHERE outcome IN ('ok', 'not_applicable')) AS last_reconciliation,
        (SELECT compliance FROM prospection.prosp_status WHERE id = 1) AS compliance,
        prospection.verify_audit_chain() AS broken,
        (SELECT count(*) FROM prospection.prosp_ai_calls
         WHERE region_verified IS FALSE AND error_code IS DISTINCT FROM 'region_violation'
           AND completed_at >= now() - interval '30 days') AS region_unverified,
        (SELECT min(completed_at) FROM prospection.prosp_ai_calls
         WHERE region_verified IS FALSE AND error_code IS DISTINCT FROM 'region_violation'
           AND completed_at >= now() - interval '30 days') AS region_unverified_since
      FROM prospection.prosp_settings s CROSS JOIN spend
      WHERE s.id = 1`)
  );
  if (!row) throw new Error("status_settings_missing");
  const urgent = rowsOf<{ kind: string; count: number | string }>(
    await db.execute(sql`
      SELECT kind, count(*) AS count FROM prospection.prosp_alerts
      WHERE resolved_at IS NULL AND severity = 'urgent'
      GROUP BY kind ORDER BY count(*) DESC, kind LIMIT ${URGENT_KINDS_LISTED}`)
  );
  const n = (value: number | string | null | undefined) => Number(value ?? 0);
  const findings: StatusFinding[] = [];
  if (row.general_stop)
    findings.push({ code: "general_stop", since: iso(row.stopped_at) });
  for (const alert of urgent)
    findings.push({
      code: "urgent_alert",
      kind: alert.kind,
      count: n(alert.count),
    });
  // Les compteurs de conformité non nuls de la passe quotidienne (compliance.ts).
  const compliance =
    row.compliance && typeof row.compliance === "object"
      ? (row.compliance as Record<string, unknown>)
      : {};
  for (const name of COMPLIANCE_COUNTERS) {
    const count = Number(compliance[name] ?? 0);
    if (Number.isFinite(count) && count > 0)
      findings.push({ code: "compliance_counter", kind: name, count });
  }
  if (n(row.warning_alerts) > 0)
    findings.push({ code: "alerts_open", count: n(row.warning_alerts) });
  const percent = (used: number, cap: number) =>
    cap > 0 ? Math.floor((used * 100) / cap) : used > 0 ? 100 : 0;
  const spent = Math.max(
    percent(n(row.month_cents), n(row.monthly_cap_cents)),
    percent(n(row.day_cents), n(row.daily_cap_cents))
  );
  if (spent >= 100) findings.push({ code: "spend_100" });
  else if (spent >= n(row.soft_cap_percent))
    findings.push({ code: "spend_80", count: spent });
  if (n(row.sent_or_pushed) > 0 && !row.fresh_reconciliation)
    findings.push({
      code: "reconciliation_stale",
      since: iso(row.last_reconciliation),
    });
  if (n(row.approved) > 0)
    findings.push({
      code: "approved_not_pushed",
      count: n(row.approved),
      since: iso(row.approved_since),
    });
  if (n(row.drafts) > 0)
    findings.push({
      code: "draft_waiting",
      count: n(row.drafts),
      since: iso(row.drafts_since),
    });
  if (n(row.near_deadline) > 0)
    findings.push({
      code: "contacts_near_deadline",
      count: n(row.near_deadline),
    });
  if (n(row.due_uninformed) > 0)
    findings.push({ code: "day28_incomplete", count: n(row.due_uninformed) });
  if (n(row.due_pushed) > 0)
    findings.push({ code: "pushed_not_sent", count: n(row.due_pushed) });
  if (n(row.quarantined) > 0)
    findings.push({ code: "jobs_quarantined", count: n(row.quarantined) });
  if (row.broken !== null && row.broken !== undefined)
    findings.push({ code: "chain_broken", count: n(row.broken) });
  // Les appels sans fournisseur rapporté ; une violation de région (erreur region_violation) a son alerte urgente.
  if (n(row.region_unverified) > 0)
    findings.push({
      code: "ai_region_unverified",
      count: n(row.region_unverified),
      since: iso(row.region_unverified_since),
    });
  // Au-delà de la place permise (4 096 octets au plus), les derniers constats sont laissés de côté.
  while (
    findings.length > 1 &&
    Buffer.byteLength(JSON.stringify(findings), "utf8") > FINDINGS_MAX_BYTES
  )
    findings.splice(findings.length - 1, 1);
  await db.execute(sql`
    UPDATE prospection.prosp_status SET findings = ${JSON.stringify(findings)}::jsonb
    WHERE id = 1`);
  return findings;
}
