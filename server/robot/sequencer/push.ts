import { sql, type SQL } from "drizzle-orm";
import { PROSPECTION_FOOTER_VERSION } from "../../../shared/prospection/outgoingMessage";
import { normalizeEmail } from "../../../shared/prospection/normalize";
import {
  isRefusedFooterText,
  isRefusedRightsContactEmail,
  sendChecks,
} from "../../../shared/prospection/sendChecks";
import {
  endOfNextSendingWindow,
  latestExpectedSend,
  parseSendWindow,
  parseSequencerCampaigns,
  type SendWindow,
} from "../../../shared/prospection/sequencerSettings";
import type { MessageLanguage } from "../../../shared/prospection/constants";
import { mutationRowCount } from "../../dbMutation";
import { logError } from "../../_core/logError";
import { raiseAlert } from "../db/alerts";
import { auditEntryProblem } from "../db/audit";
import { databaseError, rowsOf, type RobotDb } from "../db/client";
import { readGuard, triggerStop } from "../db/guard";
import { fingerprint } from "../exclusion";
import { messageBodySha256 } from "../messageHash";
import { sequencerErrorCode, type SequencerPort } from "./port";

/**
 * La transmission des messages approuvés au séquenceur (design § 6.2,
 * § 7.6 ; tick, porte complète seulement). Réserver, envoyer, marquer :
 *  1. le robot relit l'arrêt, le plafond du jour (daily_push_cap, en heure
 *     de Paris, réglé au plus à la capacité quotidienne du séquenceur) et au
 *     plus PUSH_PER_TICK messages approuvés ;
 *  2. pour chacun, les contrôles du code : le contenu (sendChecks, pied
 *     compris), la version du pied, l'empreinte approuvée du texte et celle
 *     du message qui part, pied compris (une signature, une adresse des
 *     droits ou un libellé de source changés depuis l'approbation annulent
 *     le message : push_refused:footer_changed), le destinataire (contrôle
 *     n° 3 : l'empreinte recalculée de l'adresse, celle du contact et celle
 *     liée à l'approbation sont la même, sinon arrêt général,
 *     recipient_mismatch), la liste d'exclusion, la campagne de la langue ;
 *  3. approved → queued, que la base n'accepte qu'avec send_allowed
 *     (approbation, destinataire, arrêt, exclusions, pays, rapprochement
 *     frais), journal message_queued dans le même lot ;
 *  4. addLead (idempotent par référence MSG-…) ;
 *  5. queued → pushed avec la référence du lead, l'empreinte du texte qui
 *     part (pied compris) et l'heure d'envoi attendue, journal message_pushed.
 * Un refus définitif annule le message (failure_code push_refused:<code>,
 * journal message_cancelled) ; un manque de réglage (signature, adresse des
 * droits, campagne, séquenceur non configuré) le laisse approuvé, sans
 * compter d'essai, avec une alerte. Un séquenceur qui ne répond pas
 * (SEQUENCER_WIDE_CODES : indisponible, trop d'appels, délai dépassé,
 * erreur inconnue) remet le message « approved » sans compter d'essai et
 * arrête la transmission pour ce tick : une panne ne fait jamais échouer
 * les messages. Un refus du séquenceur qui porte sur le message remet
 * celui-ci « approved », essai compté ; au troisième, il passe « failed »
 * (alerte urgente push_failed). L'heure d'envoi attendue est celle que
 * donne le séquenceur, bornée par latestExpectedSend. Un message resté
 * « queued » (instance coupée entre l'envoi et le marquage) est repris au
 * bout de QUEUED_RECOVERY_MS : findLeadByRef dit s'il est arrivé.
 */

export const PUSH_PER_TICK = 10;
export const PUSH_MAX_ATTEMPTS = 3;
export const QUEUED_RECOVERY_MS = 15 * 60_000;
/**
 * Les erreurs du séquenceur tout entier, pas du message : aucun essai
 * compté, la transmission s'arrête pour ce tick. Une erreur sans code
 * (sequencer_error) en fait partie : le robot ne peut pas dire qu'elle
 * porte sur le message.
 */
export const SEQUENCER_WIDE_CODES: ReadonlySet<string> = new Set([
  "sequencer_unavailable",
  "sequencer_rate_limited",
  "sequencer_timeout",
  "sequencer_error",
]);

const ACTOR = "robot:push";

export type PushOutcome =
  | { pushed: number; cancelled: number; held: number; failed: number }
  | { skipped: string };

type MessageRow = {
  id: number | string;
  reference: string;
  subject: string;
  body: string;
  body_sha256: string;
  message_language: MessageLanguage;
  legal_footer_version: string;
  evidence_ids: Array<number | string> | null;
  push_attempts: number | string;
  approved_sha256: string | null;
  approved_outgoing_sha256: string | null;
  recipient_fingerprint: string | null;
  email: string | null;
  email_fingerprint: string | null;
  source_label: string | null;
  suppressed: boolean;
};

type Settings = {
  daily_push_cap: number | string;
  sequencer_campaigns: unknown;
  sequencer_send_window: unknown;
  sender_signature: string | null;
  rights_contact_email: string | null;
  pushed_today: number | string;
};

type Context = {
  db: RobotDb;
  sequencer: SequencerPort;
  pepper: Buffer;
  now: Date;
  settings: Settings;
  window: SendWindow;
};

/** Ce que la base répond à « queued » : laisser approuvé (réglage ou état passager) ou annuler. */
const TRANSIENT_DATABASE_REFUSALS = new Set([
  "general_stop",
  "settings_unreadable",
  "reconciliation_stale",
]);

/** Une ligne de journal du robot sur un message, posée si `when` tient au moment du lot. */
function messageJournal(
  action:
    | "message_queued"
    | "message_pushed"
    | "message_cancelled"
    | "message_failed",
  reference: string,
  metadata: Record<string, string | number | boolean | null>,
  when: SQL
): SQL {
  const problem = auditEntryProblem({
    actorKind: "robot",
    actorRef: ACTOR,
    action,
    entityType: "message",
    entityRef: reference,
    ruleVersion: PROSPECTION_FOOTER_VERSION,
    metadata,
  });
  if (problem) throw new Error(`audit_refused:${problem}`);
  return sql`INSERT INTO prospection.prosp_audit_logs
      (actor_kind, actor_ref, action, entity_type, entity_ref, rule_version, metadata)
    SELECT 'robot', ${ACTOR}, ${action}, 'message', ${reference}, ${PROSPECTION_FOOTER_VERSION},
      ${JSON.stringify(metadata)}::jsonb
    WHERE ${when}`;
}

/** Le message vient d'être changé par cette transaction-ci, et il est dans cet état. */
const changedHere = (id: number, status: string) =>
  sql`EXISTS (SELECT 1 FROM prospection.prosp_messages
    WHERE id = ${id} AND status = ${status} AND xmin = pg_current_xact_id()::xid)`;

const at = (date: Date) => sql`${date.toISOString()}::timestamptz`;

/** Un code de refus qui tient dans failure_code (60 caractères, [a-z0-9_:.-]). */
function failureCode(prefix: string, code: string): string {
  const clean = code.replace(/[^a-z0-9_:.-]/g, "").slice(0, 60 - prefix.length);
  return `${prefix}${clean || "error"}`;
}

/** Annule un message approuvé ou en file, journal message_cancelled ; rend vrai s'il l'a été. */
async function cancel(
  db: RobotDb,
  message: { id: number; reference: string },
  from: "approved" | "queued",
  code: string
): Promise<boolean> {
  const failure = failureCode("push_refused:", code);
  const [result] = await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_messages SET status = 'cancelled', failure_code = ${failure}
      WHERE id = ${message.id} AND status = ${from}`),
    db.execute(
      messageJournal(
        "message_cancelled",
        message.reference,
        { cause: "push_refused", code: failure },
        changedHere(message.id, "cancelled")
      )
    ),
  ]);
  return mutationRowCount(result) === 1;
}

async function readSettings(db: RobotDb, now: Date): Promise<Settings | null> {
  const [row] = rowsOf<Settings>(
    await db.execute(sql`
      SELECT s.daily_push_cap, s.sequencer_campaigns, s.sequencer_send_window, s.sender_signature,
        s.rights_contact_email,
        (SELECT count(*) FROM prospection.prosp_messages m
         WHERE (m.pushed_at IS NOT NULL OR m.status = 'queued')
           AND (coalesce(m.pushed_at, m.queued_at) AT TIME ZONE 'Europe/Paris')::date
             = (${at(now)} AT TIME ZONE 'Europe/Paris')::date) AS pushed_today
      FROM prospection.prosp_settings s WHERE s.id = 1`)
  );
  return row ?? null;
}

/** Transmet au séquenceur les messages approuvés que le plafond du jour permet. */
export async function pushApprovedMessages(
  db: RobotDb,
  sequencer: SequencerPort | null,
  deps: { pepper: Buffer; now: () => number }
): Promise<PushOutcome> {
  const guard = await readGuard(db);
  if (guard.stopped) return { skipped: guard.reason };
  const now = new Date(deps.now());
  const settings = await readSettings(db, now);
  if (!settings) return { skipped: "settings_unreadable" };
  const remaining = Math.min(
    PUSH_PER_TICK,
    Number(settings.daily_push_cap) - Number(settings.pushed_today)
  );
  if (remaining <= 0) return { skipped: "daily_push_cap" };
  const messages = rowsOf<MessageRow>(
    await db.execute(sql`
      SELECT m.id, m.reference, m.subject, m.body, m.body_sha256, m.message_language,
        m.legal_footer_version, m.evidence_ids, m.push_attempts,
        a.body_sha256 AS approved_sha256, a.checks ->> 'outgoing_sha256' AS approved_outgoing_sha256,
        a.recipient_fingerprint, c.email, c.email_fingerprint, src.public_label AS source_label,
        EXISTS (SELECT 1 FROM prospection.prosp_suppressions s
                WHERE (s.scope = 'email' AND s.fingerprint = c.email_fingerprint)
                   OR (s.scope = 'domain' AND s.fingerprint IN (c.domain_fingerprint, e.domain_fingerprint)))
          AS suppressed
      FROM prospection.prosp_messages m
      JOIN prospection.prosp_contacts c ON c.id = m.contact_id
      JOIN prospection.prosp_establishments e ON e.id = m.establishment_id
      LEFT JOIN prospection.prosp_sources src ON src.id = c.source_id
      LEFT JOIN prospection.prosp_message_approvals a ON a.message_id = m.id
      WHERE m.status = 'approved'
      ORDER BY m.decided_at NULLS LAST, m.id
      LIMIT ${remaining}`)
  );
  if (messages.length === 0)
    return { pushed: 0, cancelled: 0, held: 0, failed: 0 };
  if (sequencer === null || sequencer.adapter === "none") {
    await raiseAlert(db, {
      kind: "sequencer_unconfigured",
      dedupeKey: "sequencer_unconfigured",
      details: {
        adapter: sequencer?.adapter ?? null,
        approved: messages.length,
      },
    });
    return { skipped: "sequencer_unconfigured" };
  }
  const context: Context = {
    db,
    sequencer,
    pepper: deps.pepper,
    now,
    settings,
    window: parseSendWindow(settings.sequencer_send_window),
  };
  const outcome = { pushed: 0, cancelled: 0, held: 0, failed: 0 };
  for (const message of messages) {
    let result: "pushed" | "cancelled" | "held" | "failed" | "halt";
    try {
      result = await pushOne(context, message);
    } catch (error) {
      logError(`[Robot] push of ${message.reference} failed`, error);
      result = "held";
    }
    if (result === "halt") {
      outcome.held += 1;
      break;
    }
    outcome[result] += 1;
  }
  return outcome;
}

async function evidenceOf(db: RobotDb, ids: ReadonlyArray<number | string>) {
  if (ids.length === 0) return [];
  return rowsOf<{ status: string; value: string; excerpt: string | null }>(
    await db.execute(sql`
      SELECT status, value, excerpt FROM prospection.prosp_evidence
      WHERE id IN (${sql.join(
        ids.map(id => sql`${Number(id)}`),
        sql`, `
      )})`)
  );
}

/** Le contrôle n° 3 a échoué : arrêt général, alerte urgente, message annulé. */
async function recipientMismatch(
  db: RobotDb,
  message: { id: number; reference: string },
  from: "approved" | "queued",
  code: string
) {
  await triggerStop(db, {
    actorKind: "system",
    actorRef: "recipient_mismatch",
    reason: `Destinataire différent de celui approuvé (${message.reference}) : le robot est arrêté`,
  });
  await raiseAlert(db, {
    kind: "recipient_mismatch",
    dedupeKey: `recipient_mismatch:${message.reference}`,
    entityRef: message.reference,
    details: { code },
  });
  await cancel(db, message, from, "recipient_mismatch");
}

async function pushOne(
  context: Context,
  row: MessageRow
): Promise<"pushed" | "cancelled" | "held" | "failed" | "halt"> {
  const { db, settings } = context;
  const message = { id: Number(row.id), reference: row.reference };
  const language = row.message_language;
  const checks = sendChecks({
    subject: row.subject,
    body: row.body,
    language,
    evidence: await evidenceOf(db, row.evidence_ids ?? []),
    footer: {
      senderSignature: settings.sender_signature,
      rightsContactEmail: settings.rights_contact_email,
      sourceLabel: row.source_label,
    },
  });
  // Un réglage manquant ou refusé (signature, adresse des droits) retient tout l'envoi, sans rien annuler.
  if (
    checks.codes.includes("signature_missing") ||
    checks.codes.includes("rights_contact_missing") ||
    (checks.codes.includes("footer_content") &&
      (isRefusedFooterText(settings.sender_signature ?? "") ||
        isRefusedRightsContactEmail(settings.rights_contact_email ?? "")))
  ) {
    await raiseAlert(db, {
      kind: "configuration_incomplete",
      dedupeKey: "configuration_incomplete:footer",
      details: { codes: checks.codes.join(",") },
    });
    return "halt";
  }
  if (!checks.ok || !checks.outgoing)
    return (await cancel(db, message, "approved", `check:${checks.codes[0]}`))
      ? "cancelled"
      : "held";
  if (row.legal_footer_version !== PROSPECTION_FOOTER_VERSION)
    return (await cancel(db, message, "approved", "footer_version"))
      ? "cancelled"
      : "held";
  // L'approbation lie ce texte-ci (contrôle n° 2, déjà tenu par la base).
  if (
    row.approved_sha256 === null ||
    row.approved_sha256 !== row.body_sha256 ||
    messageBodySha256(row.subject, row.body) !== row.body_sha256
  )
    return (await cancel(db, message, "approved", "approval_mismatch"))
      ? "cancelled"
      : "held";
  // L'approbation lie aussi le pied : le message qui part est celui que le validateur a vu.
  if (
    row.approved_outgoing_sha256 !==
    messageBodySha256(checks.outgoing.subject, checks.outgoing.text)
  )
    return (await cancel(db, message, "approved", "footer_changed"))
      ? "cancelled"
      : "held";
  // Contrôle n° 3 : l'adresse qui part est celle approuvée.
  if (row.email === null)
    return (await cancel(db, message, "approved", "email_missing"))
      ? "cancelled"
      : "held";
  let email: string;
  let recipient: string | null = null;
  try {
    email = normalizeEmail(row.email);
    recipient = fingerprint(context.pepper, "email", email);
  } catch {
    email = "";
  }
  if (
    recipient === null ||
    recipient !== row.email_fingerprint ||
    recipient !== row.recipient_fingerprint
  ) {
    await recipientMismatch(db, message, "approved", "code_check");
    return "cancelled";
  }
  if (row.suppressed)
    return (await cancel(db, message, "approved", "suppressed"))
      ? "cancelled"
      : "held";
  const campaignRef = parseSequencerCampaigns(settings.sequencer_campaigns)[
    language
  ];
  if (!campaignRef) {
    await raiseAlert(db, {
      kind: "configuration_incomplete",
      dedupeKey: `configuration_incomplete:sequencer_campaign:${language}`,
      details: { language },
    });
    return "held";
  }

  // Réserver : la base décide (send_allowed, étape « queue »).
  try {
    const [reserved] = await db.batch([
      db.execute(sql`
        UPDATE prospection.prosp_messages SET status = 'queued'
        WHERE id = ${message.id} AND status = 'approved'`),
      db.execute(
        messageJournal(
          "message_queued",
          message.reference,
          { campaign: campaignRef },
          changedHere(message.id, "queued")
        )
      ),
    ]);
    if (mutationRowCount(reserved) !== 1) return "held";
  } catch (error) {
    const refused = /^send_refused:([a-z_]+)/.exec(
      databaseError(error)?.message ?? ""
    )?.[1];
    if (!refused) throw error;
    if (TRANSIENT_DATABASE_REFUSALS.has(refused)) return "halt";
    if (refused === "recipient_changed") {
      await recipientMismatch(db, message, "approved", "database_check");
      return "cancelled";
    }
    return (await cancel(db, message, "approved", refused))
      ? "cancelled"
      : "held";
  }

  const outgoing = checks.outgoing;
  try {
    const lead = await context.sequencer.addLead({
      ref: message.reference,
      email,
      subject: outgoing.subject,
      text: outgoing.text,
      language,
      campaignRef,
    });
    await markPushed(context, message, {
      leadRef: lead.leadRef,
      scheduledFor: lead.scheduledFor ?? null,
      pushedSha256: messageBodySha256(outgoing.subject, outgoing.text),
      recovered: false,
    });
    return "pushed";
  } catch (error) {
    const code = sequencerErrorCode(error);
    // Un séquenceur non configuré ou qui ne répond pas n'est pas un échec du message : aucun essai compté.
    if (code === "sequencer_unconfigured" || SEQUENCER_WIDE_CODES.has(code)) {
      await db.execute(sql`
        UPDATE prospection.prosp_messages SET status = 'approved'
        WHERE id = ${message.id} AND status = 'queued'`);
      if (code === "sequencer_unconfigured")
        await raiseAlert(db, {
          kind: "sequencer_unconfigured",
          dedupeKey: "sequencer_unconfigured",
          details: { adapter: context.sequencer.adapter, code },
        });
      else
        logError(
          `[Robot] push of ${message.reference} held: sequencer ${code}`,
          error
        );
      return "halt";
    }
    return (await pushFailed(context, message, Number(row.push_attempts), code))
      ? "failed"
      : "held";
  }
}

/** queued → pushed, journal message_pushed (en dernier). */
async function markPushed(
  context: Context,
  message: { id: number; reference: string },
  lead: {
    leadRef: string;
    scheduledFor: Date | null;
    pushedSha256: string;
    recovered: boolean;
  }
) {
  const { db } = context;
  const valid =
    lead.scheduledFor instanceof Date &&
    !Number.isNaN(lead.scheduledFor.getTime());
  // Une date lointaine du séquenceur ne repousse pas la règle de silence au-delà de la borne.
  const latest = latestExpectedSend(context.now, context.window);
  const expected = valid
    ? new Date(Math.min(lead.scheduledFor!.getTime(), latest.getTime()))
    : endOfNextSendingWindow(context.now, context.window);
  await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_messages SET status = 'pushed',
        sequencer_lead_ref = ${lead.leadRef.slice(0, 200)}, pushed_sha256 = ${lead.pushedSha256},
        expected_send_by = ${at(expected)}, push_attempts = push_attempts + 1
      WHERE id = ${message.id} AND status = 'queued'`),
    db.execute(
      messageJournal(
        "message_pushed",
        message.reference,
        { adapter: context.sequencer.adapter, recovered: lead.recovered },
        changedHere(message.id, "pushed")
      )
    ),
  ]);
}

/**
 * addLead a échoué : retour à « approved » (essai compté), ou « failed »
 * au PUSH_MAX_ATTEMPTS-ième, alerte urgente push_failed et journal
 * message_failed. Rend vrai quand le message a échoué pour de bon.
 */
async function pushFailed(
  context: Context,
  message: { id: number; reference: string },
  attempts: number,
  code: string
): Promise<boolean> {
  const { db } = context;
  const failed = attempts + 1;
  if (failed < PUSH_MAX_ATTEMPTS) {
    await db.execute(sql`
      UPDATE prospection.prosp_messages SET status = 'approved', push_attempts = ${failed}
      WHERE id = ${message.id} AND status = 'queued'`);
    return false;
  }
  const failure = failureCode("push_failed:", code);
  await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_messages SET status = 'failed', push_attempts = ${failed},
        failure_code = ${failure}
      WHERE id = ${message.id} AND status = 'queued'`),
    db.execute(
      messageJournal(
        "message_failed",
        message.reference,
        { code: failure, attempts: failed },
        changedHere(message.id, "failed")
      )
    ),
  ]);
  await raiseAlert(db, {
    kind: "push_failed",
    dedupeKey: `push_failed:${message.reference}`,
    entityRef: message.reference,
    details: { code: failure, attempts: failed },
  });
  return true;
}

/**
 * Les messages restés « queued » plus de QUEUED_RECOVERY_MS (instance
 * coupée entre addLead et le marquage) : arrivés chez le séquenceur, ils
 * deviennent « pushed » ; sinon ils redeviennent « approved » (essai
 * compté), et addLead, idempotent par référence, ne créera jamais un
 * second lead. Sans réponse du séquenceur, ils attendent. Sans condition
 * de porte : c'est l'état d'un message déjà parti peut-être.
 */
export async function recoverQueuedMessages(
  db: RobotDb,
  sequencer: SequencerPort | null,
  deps: { pepper: Buffer; now: () => number }
): Promise<{
  pushed: number;
  requeued: number;
  failed: number;
  waiting: number;
}> {
  const result = { pushed: 0, requeued: 0, failed: 0, waiting: 0 };
  const now = new Date(deps.now());
  const rows = rowsOf<
    Pick<
      MessageRow,
      "id" | "reference" | "push_attempts" | "approved_outgoing_sha256"
    >
  >(
    await db.execute(sql`
      SELECT m.id, m.reference, m.push_attempts,
        a.checks ->> 'outgoing_sha256' AS approved_outgoing_sha256
      FROM prospection.prosp_messages m
      LEFT JOIN prospection.prosp_message_approvals a ON a.message_id = m.id
      WHERE m.status = 'queued' AND m.queued_at < ${at(new Date(now.getTime() - QUEUED_RECOVERY_MS))}
      ORDER BY m.queued_at LIMIT ${PUSH_PER_TICK}`)
  );
  if (rows.length === 0 || sequencer === null) {
    result.waiting = rows.length;
    return result;
  }
  const settings = await readSettings(db, now);
  if (!settings) {
    result.waiting = rows.length;
    return result;
  }
  const context: Context = {
    db,
    sequencer,
    pepper: deps.pepper,
    now,
    settings,
    window: parseSendWindow(settings.sequencer_send_window),
  };
  for (const row of rows) {
    const message = { id: Number(row.id), reference: row.reference };
    try {
      const lead = await sequencer.findLeadByRef(row.reference);
      if (lead) {
        await markPushed(context, message, {
          leadRef: lead.leadRef,
          scheduledFor: lead.scheduledFor ?? null,
          // Mis en file, le message a passé la comparaison avec l'empreinte
          // approuvée du message qui part (pied compris) : c'est elle qui est
          // partie. Sans elle, un écart text_mismatch ressort au rapprochement.
          pushedSha256: row.approved_outgoing_sha256 ?? "0".repeat(64),
          recovered: true,
        });
        result.pushed += 1;
      } else if (
        await pushFailed(
          context,
          message,
          Number(row.push_attempts),
          "lead_missing"
        )
      )
        result.failed += 1;
      else result.requeued += 1;
    } catch (error) {
      logError(`[Robot] queued ${row.reference} not recovered`, error);
      result.waiting += 1;
    }
  }
  return result;
}
