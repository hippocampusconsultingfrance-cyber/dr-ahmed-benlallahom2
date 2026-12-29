import { sql } from "drizzle-orm";
import {
  chainHeadFinding,
  DAILY_NEVER_RUN_FINDING,
  pendingOppositionsFinding,
  ROBOT_NEVER_SEEN_FINDING,
  robotSilentFinding,
  STATUS_UNREADABLE_FINDING,
  statusFindingLabel,
  type StatusFinding,
} from "../../shared/prospection/labels";
import {
  DAILY_SILENT_MS,
  HEARTBEAT_SILENT_MS,
  robotMarkTime,
  robotPresence,
} from "../../shared/prospection/robotPresence";
import { getDb } from "../db";
import { pendingHandOffsQuery } from "./handoff";
import { prospectionDatabaseError } from "./journal";

/**
 * Les constats de la prospection dans le bilan quotidien du site (design
 * § 8.4) : une seule lecture, bornée (statement_timeout de 1,5 s dans le
 * lot, et 2 s au plus en tout), de l'état précalculé par le robot
 * (prosp_status), de l'arrêt général (prosp_settings), des alertes encore
 * ouvertes (prosp_alerts) et des oppositions transmises par le site qui
 * attendent encore (prosp_suppression_inbox) : celles-ci se voient même
 * quand le robot est arrêté ou en panne. Aucun code du robot ne tourne
 * ici, et une lecture lente ou refusée ne retient jamais la suite du bilan
 * (la conservation des données). Schéma absent : aucun constat. L'état du
 * robot (jamais vu, silencieux, en service) est celui de
 * shared/prospection/robotPresence.ts, comme dans l'administration. Robot
 * jamais vu sous l'arrêt général (l'état de l'installation, tant qu'il
 * n'est pas déployé) : rien à signaler chaque jour, l'onglet et la vue
 * d'ensemble le montrent ; arrêt levé, le propriétaire attend le robot :
 * le constat part ; une alerte autre que l'arrêt général ouverte (un robot
 * déployé qui refuse de démarrer, rôle ou poivre refusés) : le constat
 * part aussi, arrêt posé ou non. La tête du journal relevée par la passe
 * quotidienne (le robot a tourné) est un constat : elle part chaque jour,
 * même sans autre constat, seule copie de la tête gardée hors de la base
 * pour le contrôle d'ancrage. Tant que la passe quotidienne n'a rien
 * relevé (robot jamais passé), la tête actuelle (la dernière empreinte du
 * journal, comme la relève la passe quotidienne) est une ancre, pas un
 * constat : elle accompagne un bilan qui part pour un autre constat, du
 * site ou de la prospection, et ne fait jamais partir l'email seule
 * (runSecurityPostureReview).
 */

export const PROSPECTION_SUMMARY_TIMEOUT_MS = 2_000;
/** Une opposition transmise attend depuis plus longtemps : constat (URGENT à partir de 7 jours, robot déjà vu). */
export const INBOX_PENDING_MS = 3_600_000;

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

type StatusRow = {
  heartbeat_at: unknown;
  daily_at: unknown;
  findings: unknown;
  /** prosp_status.chain_head : la tête relevée par la passe quotidienne du robot (null tant qu'il n'est jamais passé). */
  chain_head: string | null;
  /** La tête actuelle du journal (16 caractères de la dernière empreinte), lue dans la même instruction. */
  live_head?: string | null;
  /** prosp_settings.general_stop, lu dans la même instruction (null si la ligne manque : tenu pour levé). */
  general_stop?: unknown;
  /** Une alerte autre que l'arrêt général est encore ouverte (prosp_alerts), lue dans la même instruction. */
  open_alerts?: unknown;
};

/** Ce que la prospection ajoute au bilan quotidien. */
export type ProspectionSummary = {
  /** Les constats : chacun suffit à faire partir le bilan (dont la tête relevée par le robot). */
  findings: string[];
  /** La tête actuelle du journal, faute de tête relevée par le robot : jointe au bilan, jamais envoyée seule. */
  anchor: string | null;
};

const noProspectionSummary = (): ProspectionSummary => ({
  findings: [],
  anchor: null,
});

/** Les constats en français, sans donnée personnelle, à partir des deux lectures. */
export function prospectionFindings(
  status: StatusRow | undefined,
  inbox: { pending: unknown; oldest: unknown } | undefined,
  now: Date
): ProspectionSummary {
  const findings: string[] = [];
  let anchor: string | null = null;
  const at = now.getTime();
  // Ligne d'état absente (0007 la pose pourtant) : le robot est tenu pour déjà vu, l'attente reste URGENT à 7 jours.
  const presence = status
    ? robotPresence(
        { heartbeatAt: status.heartbeat_at, dailyAt: status.daily_at },
        now
      )
    : null;
  if (status) {
    const heartbeat = robotMarkTime(status.heartbeat_at);
    const daily = robotMarkTime(status.daily_at);
    if (presence === "never_seen") {
      // Sous l'arrêt général, rien ne peut tourner : jamais vu est l'état attendu, pas un constat du jour,
      // sauf si une alerte reste ouverte (un robot déployé qui refuse de démarrer n'a jamais battu).
      if (status.general_stop !== true || status.open_alerts === true)
        findings.push(ROBOT_NEVER_SEEN_FINDING);
    } else if (presence === "silent") {
      // Silencieux depuis la plus ancienne marque en retard ; sans battement, depuis la passe quotidienne.
      const stale = [
        heartbeat !== null && at - heartbeat > HEARTBEAT_SILENT_MS
          ? heartbeat
          : null,
        daily !== null && at - daily > DAILY_SILENT_MS ? daily : null,
        heartbeat === null ? daily : null,
      ].filter((value): value is number => value !== null);
      findings.push(robotSilentFinding((at - Math.min(...stale)) / 3_600_000));
    } else if (daily === null) findings.push(DAILY_NEVER_RUN_FINDING);
    const raw =
      typeof status.findings === "string"
        ? (JSON.parse(status.findings) as unknown)
        : status.findings;
    for (const finding of Array.isArray(raw) ? raw : [])
      if (
        finding &&
        typeof finding === "object" &&
        typeof (finding as StatusFinding).code === "string"
      )
        findings.push(statusFindingLabel(finding as StatusFinding));
    // La tête relevée par la passe quotidienne part chaque jour, comme avant ; la tête actuelle n'est qu'une ancre.
    if (status.chain_head) findings.push(chainHeadFinding(status.chain_head));
    else if (status.live_head) anchor = chainHeadFinding(status.live_head);
  }
  const pending = Number(inbox?.pending ?? 0);
  const oldest = robotMarkTime(inbox?.oldest);
  // Robot jamais vu : rien ne peut partir, l'attente est une information, jamais URGENT.
  if (pending > 0 && oldest !== null && at - oldest > INBOX_PENDING_MS)
    findings.push(
      pendingOppositionsFinding(pending, (at - oldest) / 3_600_000, {
        robotNeverSeen: presence === "never_seen",
      })
    );
  // Aucune adresse dans le bilan, quoi qu'un constat contienne.
  return {
    findings: findings.filter(finding => !finding.includes("@")),
    anchor: anchor?.includes("@") ? null : anchor,
  };
}

export async function readProspectionFindings(
  now = new Date(),
  options: { timeoutMs?: number } = {}
): Promise<ProspectionSummary> {
  const db = await getDb();
  if (!db) return noProspectionSummary();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = db.batch([
      db.execute(sql`SELECT set_config('statement_timeout', '1500', true)`),
      // La dernière empreinte du journal, l'arrêt général et les alertes se lisent sous le rôle
      // propriétaire comme sous prosp_site (prosp_audit_chain_head, lui, n'est ouvert à aucun des deux groupes).
      db.execute(sql`
        SELECT s.heartbeat_at, s.daily_at, s.findings, s.chain_head,
          (SELECT left(l.row_hash, 16) FROM prospection.prosp_audit_logs l
           ORDER BY l.chain_seq DESC LIMIT 1) AS live_head,
          (SELECT g.general_stop FROM prospection.prosp_settings g WHERE g.id = 1) AS general_stop,
          EXISTS (SELECT 1 FROM prospection.prosp_alerts a
                  WHERE a.resolved_at IS NULL AND a.kind <> 'general_stop') AS open_alerts
        FROM prospection.prosp_status s WHERE s.id = 1`),
      pendingHandOffsQuery(db),
    ]);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("prospection_summary_timeout")),
        options.timeoutMs ?? PROSPECTION_SUMMARY_TIMEOUT_MS
      );
    });
    // Une lecture coupée par le délai finit plus tard : son échec n'est plus attendu.
    read.catch(() => undefined);
    const [, statusResult, inboxResult] = await Promise.race([read, timeout]);
    return prospectionFindings(
      rowsOf<StatusRow>(statusResult)[0],
      rowsOf<{ pending: unknown; oldest: unknown }>(inboxResult)[0],
      now
    );
  } catch (error) {
    const database = prospectionDatabaseError(error);
    if (database?.code === "42P01") return noProspectionSummary();
    console.warn(
      "[Prospection] état illisible pour le bilan quotidien",
      database?.code ?? (error instanceof Error ? error.message : "unknown")
    );
    return { findings: [STATUS_UNREADABLE_FINDING], anchor: null };
  } finally {
    clearTimeout(timer);
  }
}
