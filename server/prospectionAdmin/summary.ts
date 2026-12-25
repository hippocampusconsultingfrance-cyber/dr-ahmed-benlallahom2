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
import { getDb } from "../db";
import { pendingHandOffsQuery } from "./handoff";
import { prospectionDatabaseError } from "./journal";

/**
 * Les constats de la prospection dans le bilan quotidien du site (design
 * § 8.4) : une seule lecture, bornée (statement_timeout de 1,5 s dans le
 * lot, et 2 s au plus en tout), de l'état précalculé par le robot
 * (prosp_status) et des oppositions transmises par le site qui attendent
 * encore (prosp_suppression_inbox) : celles-ci se voient même quand le
 * robot est arrêté ou en panne. Aucun code du robot ne tourne ici, et une
 * lecture lente ou refusée ne retient jamais la suite du bilan (la
 * conservation des données). Schéma absent : aucun constat.
 */

export const PROSPECTION_SUMMARY_TIMEOUT_MS = 2_000;
/** Le battement du robot (chaque minute) manque depuis plus longtemps : robot silencieux. */
export const HEARTBEAT_SILENT_MS = 15 * 60_000;
/** La passe quotidienne manque depuis plus longtemps : robot silencieux. */
export const DAILY_SILENT_MS = 26 * 3_600_000;
/** Une opposition transmise attend depuis plus longtemps : constat (URGENT à partir de 7 jours). */
export const INBOX_PENDING_MS = 3_600_000;

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

const time = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = (
    value instanceof Date ? value : new Date(String(value))
  ).getTime();
  return Number.isNaN(parsed) ? null : parsed;
};

type StatusRow = {
  heartbeat_at: unknown;
  daily_at: unknown;
  findings: unknown;
  chain_head: string | null;
};

/** Les constats en français, sans donnée personnelle, à partir des deux lectures. */
export function prospectionFindings(
  status: StatusRow | undefined,
  inbox: { pending: unknown; oldest: unknown } | undefined,
  now: Date
): string[] {
  const findings: string[] = [];
  const at = now.getTime();
  if (status) {
    const heartbeat = time(status.heartbeat_at);
    const daily = time(status.daily_at);
    const stale = [
      heartbeat !== null && at - heartbeat > HEARTBEAT_SILENT_MS
        ? heartbeat
        : null,
      daily !== null && at - daily > DAILY_SILENT_MS ? daily : null,
    ].filter((value): value is number => value !== null);
    if (heartbeat === null && daily === null)
      findings.push(ROBOT_NEVER_SEEN_FINDING);
    else if (stale.length > 0)
      findings.push(robotSilentFinding((at - Math.min(...stale)) / 3_600_000));
    else if (heartbeat === null)
      findings.push(robotSilentFinding((at - daily!) / 3_600_000));
    else if (daily === null) findings.push(DAILY_NEVER_RUN_FINDING);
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
    if (status.chain_head) findings.push(chainHeadFinding(status.chain_head));
  }
  const pending = Number(inbox?.pending ?? 0);
  const oldest = time(inbox?.oldest);
  if (pending > 0 && oldest !== null && at - oldest > INBOX_PENDING_MS)
    findings.push(
      pendingOppositionsFinding(pending, (at - oldest) / 3_600_000)
    );
  // Aucune adresse dans le bilan, quoi qu'un constat contienne.
  return findings.filter(finding => !finding.includes("@"));
}

export async function readProspectionFindings(
  now = new Date(),
  options: { timeoutMs?: number } = {}
): Promise<string[]> {
  const db = await getDb();
  if (!db) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = db.batch([
      db.execute(sql`SELECT set_config('statement_timeout', '1500', true)`),
      db.execute(sql`
        SELECT heartbeat_at, daily_at, findings, chain_head
        FROM prospection.prosp_status WHERE id = 1`),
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
    if (database?.code === "42P01") return [];
    console.warn(
      "[Prospection] état illisible pour le bilan quotidien",
      database?.code ?? (error instanceof Error ? error.message : "unknown")
    );
    return [STATUS_UNREADABLE_FINDING];
  } finally {
    clearTimeout(timer);
  }
}
