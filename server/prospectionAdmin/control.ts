import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  prospAlerts,
  prospJobs,
  prospSettings,
} from "../../drizzle/prospectionSchema";
import {
  isRefusedFooterText,
  isRefusedRightsContactEmail,
} from "../../shared/prospection/sendChecks";
import { isPublicWebmailDomain } from "../../shared/prospection/webmailDomains";
import {
  normalizeEmail,
  ProspectionNormalizeError,
} from "../../shared/prospection/normalize";
import {
  adminActorRef,
  adminAuditInsert,
  changedByThisBatch,
  journalReason,
  type ProspectionDb,
} from "./journal";

/**
 * Les commandes du propriétaire (design § 8.1, décision 21) : arrêt
 * général, levée (propriétaire seul, motif obligatoire, double geste
 * vérifié par le routeur), plafonds de dépense et réglages. trigger_stop
 * et lift_stop écrivent leur ligne de journal eux-mêmes, dans la même
 * instruction ; plafonds et réglages partent avec la leur dans un lot.
 */

const rowsOf = <Row>(result: unknown): Row[] =>
  Array.isArray(result)
    ? (result as Row[])
    : (((result as { rows?: Row[] } | null)?.rows ?? []) as Row[]);

/** « Arrêt général » : rend false quand l'arrêt était déjà posé (rien ne change alors). */
export async function stopProspection(
  db: ProspectionDb,
  input: { openId: string; reason: string }
): Promise<{ changed: boolean }> {
  const [row] = rowsOf<{ changed: boolean }>(
    await db.execute(
      sql`SELECT prospection.trigger_stop('admin', ${adminActorRef(input.openId)}, ${input.reason.trim()}) AS changed`
    )
  );
  return { changed: row?.changed === true };
}

/** « Lever l'arrêt » : le routeur a vérifié le propriétaire et la confirmation. */
export async function liftProspectionStop(
  db: ProspectionDb,
  input: { openId: string; reason: string }
): Promise<{ changed: boolean }> {
  const [row] = rowsOf<{ changed: boolean }>(
    await db.execute(
      sql`SELECT prospection.lift_stop(${adminActorRef(input.openId)}, ${input.reason.trim()}) AS changed`
    )
  );
  return { changed: row?.changed === true };
}

export type ProspectionCaps = {
  monthlyCapCents: number;
  dailyCapCents: number;
  establishmentCapCents: number;
  softCapPercent: number;
};

/** Les plafonds de dépense d'IA, en centimes (OD-16 : 0 tant que le propriétaire n'en décide pas). */
export async function setProspectionCaps(
  db: ProspectionDb,
  input: ProspectionCaps & { openId: string }
) {
  if (
    input.dailyCapCents > input.monthlyCapCents ||
    input.establishmentCapCents > input.dailyCapCents
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Plafonds incohérents : le plafond du jour ne dépasse pas celui du mois, ni celui d'un établissement celui du jour.",
    });
  await db.batch([
    db
      .update(prospSettings)
      .set({
        monthlyCapCents: input.monthlyCapCents,
        dailyCapCents: input.dailyCapCents,
        establishmentCapCents: input.establishmentCapCents,
        softCapPercent: input.softCapPercent,
      })
      .where(eq(prospSettings.id, 1)),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "caps_changed",
      entityType: "settings",
      metadata: {
        monthly_cents: input.monthlyCapCents,
        daily_cents: input.dailyCapCents,
        establishment_cents: input.establishmentCapCents,
        soft_percent: input.softCapPercent,
      },
    }),
  ]);
  return { ok: true as const };
}

export type ProspectionSettingsInput = Partial<{
  infoDeadlineDays: number;
  day28WritesSuppression: boolean;
  maxPagesPerEstablishment: number;
  dailyPushCap: number;
  silenceMarginMinutes: number;
  extractionMinFillPercent: number;
  senderSignature: string | null;
  rightsContactEmail: string | null;
  /** Les campagnes du séquenceur, par langue (allowlist du rapprochement). */
  sequencerCampaigns: { fr: string | null; en: string | null };
  /** La fenêtre d'envoi du séquenceur (jours ISO 1 à 7, heures de Paris). */
  sequencerSendWindow: { days: number[]; start: string; end: string };
}>;

/** Deux valeurs de réglage égales (les objets JSON par leur forme, clés triées). */
function sameSetting(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  )
    return false;
  const canonical = (value: object) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      )
    );
  return canonical(left) === canonical(right);
}

export const WEBMAIL_RIGHTS_CONTACT_MESSAGE =
  "L'adresse de contact pour les droits doit être une adresse professionnelle, pas une messagerie publique.";
const INVALID_RIGHTS_CONTACT_MESSAGE =
  "Adresse de contact pour les droits invalide : avant le @, seulement des lettres, chiffres, points, plus, tirets ou soulignés.";
export const REFUSED_SIGNATURE_MESSAGE =
  "Signature refusée : elle part dans chaque message, en texte brut, sans lien, balise, gabarit, caractère invisible ni terme interdit.";

/**
 * Les réglages du robot. L'adresse de contact pour les droits figure dans
 * chaque message : jamais une messagerie publique (gmail.com…), et une
 * partie locale simple (isRefusedRightsContactEmail : ni gabarit ni
 * caractère qu'un séquenceur lirait comme une variable). La
 * signature aussi : elle passe les contrôles du contenu d'un message
 * (isRefusedFooterText). Seuls les
 * réglages dont la valeur diffère de celle enregistrée sont écrits (le
 * formulaire les envoie tous) ; la ligne de journal les nomme, jamais
 * leur valeur. Campagnes et fenêtre d'envoi se comparent par leur forme
 * JSON (une campagne vide n'est pas inscrite, les jours sont triés).
 */
export async function setProspectionSettings(
  db: ProspectionDb,
  input: ProspectionSettingsInput & { openId: string }
) {
  const { openId, ...changes } = input;
  const values: Partial<typeof prospSettings.$inferInsert> = {};
  for (const [key, value] of Object.entries(changes))
    if (value !== undefined)
      (values as Record<string, unknown>)[key] =
        typeof value === "string" ? value.trim() || null : value;
  if (changes.sequencerCampaigns !== undefined) {
    const campaigns: Record<string, string> = {};
    for (const [language, ref] of Object.entries(changes.sequencerCampaigns))
      if (ref?.trim()) campaigns[language] = ref.trim();
    values.sequencerCampaigns = campaigns;
  }
  if (changes.sequencerSendWindow !== undefined)
    values.sequencerSendWindow = {
      ...changes.sequencerSendWindow,
      days: [...new Set(changes.sequencerSendWindow.days)].sort(
        (a, b) => a - b
      ),
    };
  if (
    typeof values.senderSignature === "string" &&
    isRefusedFooterText(values.senderSignature)
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: REFUSED_SIGNATURE_MESSAGE,
    });
  if (typeof values.rightsContactEmail === "string") {
    let email: string;
    try {
      email = normalizeEmail(values.rightsContactEmail);
    } catch (error) {
      if (!(error instanceof ProspectionNormalizeError)) throw error;
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: INVALID_RIGHTS_CONTACT_MESSAGE,
      });
    }
    // Elle part dans chaque pied : une partie locale simple, sans marque de gabarit.
    if (isRefusedRightsContactEmail(email))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: INVALID_RIGHTS_CONTACT_MESSAGE,
      });
    if (isPublicWebmailDomain(email.slice(email.lastIndexOf("@") + 1)))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: WEBMAIL_RIGHTS_CONTACT_MESSAGE,
      });
    values.rightsContactEmail = email;
  }
  const [current] = await db
    .select({
      infoDeadlineDays: prospSettings.infoDeadlineDays,
      day28WritesSuppression: prospSettings.day28WritesSuppression,
      maxPagesPerEstablishment: prospSettings.maxPagesPerEstablishment,
      dailyPushCap: prospSettings.dailyPushCap,
      silenceMarginMinutes: prospSettings.silenceMarginMinutes,
      extractionMinFillPercent: prospSettings.extractionMinFillPercent,
      senderSignature: prospSettings.senderSignature,
      rightsContactEmail: prospSettings.rightsContactEmail,
      sequencerCampaigns: prospSettings.sequencerCampaigns,
      sequencerSendWindow: prospSettings.sequencerSendWindow,
    })
    .from(prospSettings)
    .where(eq(prospSettings.id, 1))
    .limit(1);
  if (current)
    for (const key of Object.keys(values) as Array<keyof typeof current>)
      if (sameSetting(current[key], values[key])) delete values[key];
  const changed = Object.keys(values);
  if (changed.length === 0)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Aucun réglage à changer.",
    });
  await db.batch([
    db.update(prospSettings).set(values).where(eq(prospSettings.id, 1)),
    adminAuditInsert(db, {
      openId,
      action: "settings_changed",
      entityType: "settings",
      metadata: { changed: journalReason(changed.sort().join(",")) },
    }),
  ]);
  return { ok: true as const, changed };
}

const ALERT_ALREADY_CLOSED_MESSAGE = "Alerte introuvable ou déjà close.";

/**
 * Clore une alerte traitée (journal alert_resolved, dans le même lot). Une
 * alerte close entre la lecture et le lot (deux comptes, deux onglets) :
 * « déjà close », sans ligne de journal.
 */
export async function resolveAlert(
  db: ProspectionDb,
  input: { openId: string; reference: string }
) {
  const [alert] = await db
    .select({ id: prospAlerts.id, kind: prospAlerts.kind })
    .from(prospAlerts)
    .where(
      and(
        eq(prospAlerts.reference, input.reference),
        isNull(prospAlerts.resolvedAt)
      )
    )
    .limit(1);
  if (!alert)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: ALERT_ALREADY_CLOSED_MESSAGE,
    });
  const [updated] = await db.batch([
    db
      .update(prospAlerts)
      .set({
        resolvedAt: new Date(),
        resolvedBy: `admin:${adminActorRef(input.openId)}`,
      })
      .where(and(eq(prospAlerts.id, alert.id), isNull(prospAlerts.resolvedAt)))
      .returning({ id: prospAlerts.id }),
    // Écrite seulement si ce lot-ci a clos l'alerte (deux résolutions simultanées : une ligne).
    adminAuditInsert(db, {
      openId: input.openId,
      action: "alert_resolved",
      entityType: "alert",
      entityRef: input.reference,
      when: changedByThisBatch("prosp_alerts", alert.id),
      metadata: { kind: alert.kind },
    }),
  ]);
  if (updated.length === 0)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: ALERT_ALREADY_CLOSED_MESSAGE,
    });
  return { ok: true as const };
}

/**
 * Relancer une tâche en quarantaine : elle repart de zéro tentative, avec
 * sa ligne de journal job_retried (type et clé de la tâche, jamais son
 * contenu) dans le même lot. La tâche garde sa dernière erreur jusqu'à la
 * reprise.
 */
export async function retryJob(
  db: ProspectionDb,
  input: { openId: string; id: number }
) {
  const [job] = await db
    .select({ jobType: prospJobs.jobType, dedupeKey: prospJobs.dedupeKey })
    .from(prospJobs)
    .where(and(eq(prospJobs.id, input.id), eq(prospJobs.status, "quarantined")))
    .limit(1);
  if (!job)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Tâche introuvable ou déjà relancée.",
    });
  const [updated] = await db.batch([
    db
      .update(prospJobs)
      .set({ status: "pending", attempts: 0, scheduledFor: new Date() })
      .where(
        and(eq(prospJobs.id, input.id), eq(prospJobs.status, "quarantined"))
      )
      .returning({ id: prospJobs.id }),
    // Écrite seulement si ce lot-ci a relancé la tâche (deux clics simultanés : une ligne).
    adminAuditInsert(db, {
      openId: input.openId,
      action: "job_retried",
      entityType: "job",
      when: changedByThisBatch("prosp_jobs", input.id),
      metadata: {
        job: input.id,
        type: job.jobType,
        key: journalReason(job.dedupeKey),
      },
    }),
  ]);
  if (updated.length === 0)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Tâche introuvable ou déjà relancée.",
    });
  return { ok: true as const };
}

/** Les tâches en quarantaine, pour « Relancer » (type, clé, dernière erreur ; jamais le contenu de la tâche). */
export async function listQuarantinedJobs(db: ProspectionDb, limit = 50) {
  return db
    .select({
      id: prospJobs.id,
      jobType: prospJobs.jobType,
      dedupeKey: prospJobs.dedupeKey,
      attempts: prospJobs.attempts,
      lastError: prospJobs.lastError,
      finishedAt: prospJobs.finishedAt,
    })
    .from(prospJobs)
    .where(eq(prospJobs.status, "quarantined"))
    .orderBy(desc(prospJobs.id))
    .limit(limit);
}
