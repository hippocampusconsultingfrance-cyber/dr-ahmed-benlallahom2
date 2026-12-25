import { sql } from "drizzle-orm";
import { logError } from "../../_core/logError";
import { raiseAlert } from "../db/alerts";
import { auditEntryProblem } from "../db/audit";
import { rowsOf, type RobotDb } from "../db/client";
import { triggerStop } from "../db/guard";
import { applySequencerEvents, SILENCE_EVENT_PREFIX } from "./events";
import type { LeadState, SequencerPort } from "./port";
import {
  endOfNextSendingWindow,
  latestExpectedSend,
  parseSendWindow,
  SEND_DELAY_MAX_DAYS,
} from "../../../shared/prospection/sequencerSettings";

/**
 * La règle de silence, message par message (design § 7.6.2 ; tick, sans
 * condition de porte). Un message « pushed » sans envoi connu dont l'heure
 * attendue (expected_send_by, ou un jour après sa transmission quand elle
 * manque) est dépassée de plus de silence_margin_minutes est demandé au
 * séquenceur :
 *  - envoyé : appliqué comme un événement (identifiant robot-silence:MSG-…,
 *    jamais compté comme une relance) ;
 *  - arrêté chez le séquenceur : « cancelled », sans arrêt du robot ;
 *  - prévu plus tard, au plus tard SEND_DELAY_MAX_DAYS jours après la fin
 *    de la fenêtre d'envoi qui suit sa transmission (latestExpectedSend) :
 *    l'heure attendue avance, sans arrêt ;
 *  - inconnu, absent, prévu sans heure plus tardive ou au-delà de cette
 *    borne, ou pas de réponse : alerte urgente message_not_sent (une par
 *    message) et arrêt général trigger_stop('system',
 *    'message_not_sent:MSG-…'), une fois par message (EXPLOITATION.md,
 *    « Envoi erroné »).
 * Le robot ne se fie pas au silence qu'il a lui-même causé :
 *  - pendant un arrêt général (le séquenceur est mis en pause), rien n'est
 *    demandé ni signalé ;
 *  - après la levée d'un arrêt pendant lequel le robot a mis le séquenceur
 *    en pause (sequencer_paused_at postérieur à stopped_at), un message
 *    transmis avant la levée a jusqu'à la fin de la deuxième fenêtre
 *    d'envoi qui suit la levée (le propriétaire relance le séquenceur à la
 *    main, puis il rattrape l'attente), marge comprise.
 * Au tick, seuls les messages pas encore signalés sont demandés ; un message
 * déjà signalé (alerte ouverte ou close) reste demandé une fois par jour, à
 * la passe quotidienne (`reported: true`) : son envoi ou son arrêt s'applique,
 * sans jamais arrêter de nouveau le robot.
 * Une période calme, sans message en retard, ne fait rien : le silence
 * d'une journée sans envoi n'arrête jamais le robot.
 */

const SILENCE_PER_TICK = 20;
const SILENCE_REPORTED_PER_DAY = 100;
const ACTOR = "robot:silence";

export type SilenceOutcome = {
  checked: number;
  sent: number;
  cancelled: number;
  rescheduled: number;
  notSent: number;
  /** Arrêt général en cours : rien n'est demandé. */
  stopped: boolean;
};

type LateRow = {
  id: number | string;
  reference: string;
  sequencer_lead_ref: string | null;
  pushed_at: unknown;
  expected: unknown;
};

type SilenceSettings = {
  general_stop: boolean;
  lifted_at: unknown;
  paused_this_episode: boolean;
  sequencer_send_window: unknown;
};

const at = (date: Date) => sql`${date.toISOString()}::timestamptz`;

const dateOf = (value: unknown): Date | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

export async function checkSilence(
  db: RobotDb,
  sequencer: SequencerPort | null,
  deps: { pepper: Buffer; now: () => number; reported?: boolean }
): Promise<SilenceOutcome> {
  const now = new Date(deps.now());
  const reported = deps.reported === true;
  const outcome: SilenceOutcome = {
    checked: 0,
    sent: 0,
    cancelled: 0,
    rescheduled: 0,
    notSent: 0,
    stopped: false,
  };
  const [settings] = rowsOf<SilenceSettings>(
    await db.execute(sql`
      SELECT general_stop, lifted_at, sequencer_send_window,
        (sequencer_paused_at IS NOT NULL AND sequencer_paused_at >= stopped_at) AS paused_this_episode
      FROM prospection.prosp_settings WHERE id = 1`)
  );
  if (!settings) throw new Error("settings_unreadable");
  // Arrêt en cours : le séquenceur est en pause, le silence vient du robot.
  if (settings.general_stop) return { ...outcome, stopped: true };
  const window = parseSendWindow(settings.sequencer_send_window);
  const lifted = settings.paused_this_episode
    ? dateOf(settings.lifted_at)
    : null;
  const resumeBy = lifted
    ? endOfNextSendingWindow(
        new Date(endOfNextSendingWindow(lifted, window).getTime() + 60_000),
        window
      )
    : null;
  const expectedSql = sql`greatest(coalesce(m.expected_send_by, m.pushed_at + interval '1 day'),
    CASE WHEN m.pushed_at < ${lifted ? at(lifted) : sql`NULL::timestamptz`}
         THEN ${resumeBy ? at(resumeBy) : sql`NULL::timestamptz`} END)`;
  const alerted = sql`EXISTS (SELECT 1 FROM prospection.prosp_alerts a
                WHERE a.dedupe_key = 'message_not_sent:' || m.reference)`;
  const late = rowsOf<LateRow>(
    await db.execute(sql`
      SELECT m.id, m.reference, m.sequencer_lead_ref, m.pushed_at, ${expectedSql} AS expected
      FROM prospection.prosp_messages m CROSS JOIN prospection.prosp_settings s
      WHERE s.id = 1 AND m.status = 'pushed'
        AND NOT EXISTS (SELECT 1 FROM prospection.prosp_message_events e
                        WHERE e.message_id = m.id AND e.event_type = 'sent')
        AND ${reported ? alerted : sql`NOT ${alerted}`}
        AND ${at(now)} > ${expectedSql} + make_interval(mins => s.silence_margin_minutes)
      ORDER BY 5, m.id LIMIT ${reported ? SILENCE_REPORTED_PER_DAY : SILENCE_PER_TICK}`)
  );
  for (const row of late) {
    outcome.checked += 1;
    const message = { id: Number(row.id), reference: row.reference };
    const expected = new Date(String(row.expected));
    const pushedAt = dateOf(row.pushed_at) ?? expected;
    // Au-delà, « prévu plus tard » ne s'entend plus (report sans fin, date lointaine).
    const limit = Math.max(
      latestExpectedSend(pushedAt, window).getTime(),
      resumeBy && lifted && pushedAt < lifted
        ? resumeBy.getTime() + SEND_DELAY_MAX_DAYS * 86_400_000
        : 0
    );
    let lead: LeadState | null = null;
    let failure: string | null = null;
    if (sequencer === null) failure = "sequencer_unconfigured";
    else
      try {
        // La référence MSG-… donnée à addLead (idempotence), sinon celle du lead.
        lead =
          (await sequencer.findLeadByRef(row.reference)) ??
          (row.sequencer_lead_ref
            ? await sequencer.findLeadByRef(row.sequencer_lead_ref)
            : null);
      } catch (error) {
        logError(`[Robot] silence: ${row.reference} unreadable`, error);
        failure = "sequencer_unavailable";
      }
    if (lead?.state === "sent") {
      await applySequencerEvents(
        db,
        [
          {
            id: `${SILENCE_EVENT_PREFIX}${row.reference}`,
            type: "sent",
            ref: row.reference,
            occurredAt: now,
          },
        ],
        { via: "poll", pepper: deps.pepper, silenceRule: true }
      );
      outcome.sent += 1;
      continue;
    }
    if (lead?.state === "stopped") {
      await cancelStopped(db, message);
      outcome.cancelled += 1;
      continue;
    }
    if (
      lead?.state === "scheduled" &&
      lead.scheduledFor instanceof Date &&
      lead.scheduledFor.getTime() > expected.getTime()
    ) {
      if (lead.scheduledFor.getTime() <= limit) {
        await db.execute(sql`
          UPDATE prospection.prosp_messages SET expected_send_by = ${at(lead.scheduledFor)}
          WHERE id = ${message.id} AND status = 'pushed'`);
        outcome.rescheduled += 1;
        continue;
      }
      failure = "lead_scheduled_past_limit";
    }
    // Déjà signalé (alerte ouverte ou close) : le propriétaire en a la charge, le robot ne s'arrête qu'une fois par message.
    if (reported) continue;
    await notSent(
      db,
      message,
      failure ?? (lead ? `lead_${lead.state}` : "lead_missing")
    );
    outcome.notSent += 1;
  }
  return outcome;
}

/** Arrêté chez le séquenceur : le message est annulé, journal message_cancelled ; le robot continue. */
async function cancelStopped(
  db: RobotDb,
  message: { id: number; reference: string }
) {
  const metadata = { cause: "sequencer_stopped", via: "silence" };
  const problem = auditEntryProblem({
    actorKind: "robot",
    actorRef: ACTOR,
    action: "message_cancelled",
    entityType: "message",
    entityRef: message.reference,
    metadata,
  });
  if (problem) throw new Error(`audit_refused:${problem}`);
  await db.execute(sql`
    WITH cancelled AS (
      UPDATE prospection.prosp_messages SET status = 'cancelled'
      WHERE id = ${message.id} AND status = 'pushed'
      RETURNING reference)
    INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, entity_ref, metadata)
    SELECT 'robot', ${ACTOR}, 'message_cancelled', 'message', cancelled.reference, ${JSON.stringify(metadata)}::jsonb
    FROM cancelled`);
}

/**
 * Ni envoyé, ni arrêté, ni prévu plus tard : arrêt général, puis alerte
 * urgente, pour ce message. L'alerte marque le message comme signalé :
 * posée en dernier, un échec de l'arrêt laisse le message à signaler au
 * tick suivant (jamais d'alerte sans arrêt).
 */
async function notSent(
  db: RobotDb,
  message: { id: number; reference: string },
  code: string
) {
  await triggerStop(db, {
    actorKind: "system",
    actorRef: `message_not_sent:${message.reference}`,
    reason: `Message ${message.reference} transmis au séquenceur et non envoyé à l'heure attendue (${code}) : le robot est arrêté`,
  });
  await raiseAlert(db, {
    kind: "message_not_sent",
    dedupeKey: `message_not_sent:${message.reference}`,
    entityRef: message.reference,
    details: { code },
  });
}
