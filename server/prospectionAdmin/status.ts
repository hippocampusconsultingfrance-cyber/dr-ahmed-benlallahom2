import { desc, eq, sql } from "drizzle-orm";
import {
  prospAuditLogs,
  prospSettings,
  prospStatus,
} from "../../drizzle/prospectionSchema";
import {
  parseSendWindow,
  parseSequencerCampaigns,
} from "../../shared/prospection/sequencerSettings";
import type { getDb } from "../db";

/**
 * L'état de la prospection lu par l'administration (design § 8.1) :
 * l'arrêt général, les plafonds et réglages, les dépenses du mois et du
 * jour (heure de Paris, au montant réservé tant qu'un appel n'est pas
 * soldé, comme reserve_ai_spend), et l'état précalculé par le robot
 * (battement, passe quotidienne, tête du journal, constats). La tête du
 * journal est celle relevée par la passe quotidienne ; tant qu'elle n'a
 * rien relevé (robot jamais passé), la tête actuelle, lue ici.
 */

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

/**
 * La vérification du journal chaîné par la base : null quand la chaîne est
 * intacte, sinon le premier rang faux (-1 : la tête ne désigne plus la
 * dernière ligne).
 */
export async function verifyJournalChain(db: Database): Promise<number | null> {
  const [row] = rowsOf<{ broken: string | number | null }>(
    await db.execute(sql`SELECT prospection.verify_audit_chain() AS broken`)
  );
  return row?.broken === null || row?.broken === undefined
    ? null
    : Number(row.broken);
}

/** Les dépenses d'IA, en centimes : mois et jour de Paris. */
export async function readSpend(
  db: Database
): Promise<{ monthCents: number; dayCents: number }> {
  const [row] = rowsOf<{ month: string | number; day: string | number }>(
    await db.execute(sql`
      SELECT
        coalesce(sum(spent), 0) AS month,
        coalesce(sum(spent) FILTER (WHERE (reserved_at AT TIME ZONE 'Europe/Paris')::date
          = (now() AT TIME ZONE 'Europe/Paris')::date), 0) AS day
      FROM (SELECT reserved_at, CASE status WHEN 'released' THEN 0
              WHEN 'completed' THEN coalesce(cost_cents, reserved_cents)
              WHEN 'failed' THEN coalesce(cost_cents, reserved_cents)
              ELSE reserved_cents END AS spent
            FROM prospection.prosp_ai_calls
            WHERE reserved_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'Europe/Paris')) a`)
  );
  return {
    monthCents: Number(row?.month ?? 0),
    dayCents: Number(row?.day ?? 0),
  };
}

export type ProspectionStatus = Awaited<
  ReturnType<typeof readProspectionStatus>
>;

/**
 * Les 16 premiers caractères de la dernière empreinte du journal, comme la
 * passe quotidienne les relève (writeDailyMark) ; `daily_pass` : relevée
 * par le robot, `live` : lue par le site à l'instant, faute de relevé.
 */
export type JournalHead = {
  head: string;
  source: "daily_pass" | "live";
} | null;

async function readJournalHead(
  db: Database,
  relayed: string | null
): Promise<JournalHead> {
  if (relayed) return { head: relayed, source: "daily_pass" };
  // prosp_audit_logs se lit sous le rôle propriétaire comme sous prosp_site (prosp_audit_chain_head non).
  const [last] = await db
    .select({ rowHash: prospAuditLogs.rowHash })
    .from(prospAuditLogs)
    .orderBy(desc(prospAuditLogs.chainSeq))
    .limit(1);
  return last ? { head: last.rowHash.slice(0, 16), source: "live" } : null;
}

/** L'état affiché en tête de l'onglet ; isOwner : le compte connecté est celui du propriétaire. */
export async function readProspectionStatus(
  db: Database,
  options: { isOwner: boolean }
) {
  const [settings] = await db
    .select()
    .from(prospSettings)
    .where(eq(prospSettings.id, 1))
    .limit(1);
  const [status] = await db
    .select()
    .from(prospStatus)
    .where(eq(prospStatus.id, 1))
    .limit(1);
  if (!settings) throw new Error("prospection_settings_missing");
  const spend = await readSpend(db);
  const chainHead = await readJournalHead(db, status?.chainHead ?? null);
  return {
    installed: true as const,
    isOwner: options.isOwner,
    stop: {
      active: settings.generalStop,
      reason: settings.stopReason,
      by: settings.stoppedBy,
      since: settings.stoppedAt,
      liftedBy: settings.liftedBy,
      liftedAt: settings.liftedAt,
      liftReason: settings.liftReason,
    },
    caps: {
      monthlyCapCents: settings.monthlyCapCents,
      dailyCapCents: settings.dailyCapCents,
      establishmentCapCents: settings.establishmentCapCents,
      softCapPercent: settings.softCapPercent,
    },
    settings: {
      infoDeadlineDays: settings.infoDeadlineDays,
      day28WritesSuppression: settings.day28WritesSuppression,
      maxPagesPerEstablishment: settings.maxPagesPerEstablishment,
      dailyPushCap: settings.dailyPushCap,
      silenceMarginMinutes: settings.silenceMarginMinutes,
      extractionMinFillPercent: settings.extractionMinFillPercent,
      senderSignature: settings.senderSignature,
      rightsContactEmail: settings.rightsContactEmail,
      sequencerCampaigns: parseSequencerCampaigns(settings.sequencerCampaigns),
      sequencerSendWindow: parseSendWindow(settings.sequencerSendWindow),
    },
    spend,
    robot: {
      heartbeatAt: status?.heartbeatAt ?? null,
      dailyAt: status?.dailyAt ?? null,
      chainHead,
      findings: Array.isArray(status?.findings) ? status.findings : [],
    },
  };
}
