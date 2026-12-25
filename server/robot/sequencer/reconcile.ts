import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  MAX_AUTOMATED_MESSAGES_PER_SEQUENCE,
  type SuppressionScope,
} from "../../../shared/prospection/constants";
import { parisDateKey } from "../../../shared/parisTime";
import {
  reconciliationGap,
  type GapKind,
  type ReconciliationGap,
} from "../../../shared/prospection/reconciliation";
import { parseSequencerCampaigns } from "../../../shared/prospection/sequencerSettings";
import { logError } from "../../_core/logError";
import { raiseAlert } from "../db/alerts";
import { auditInsert } from "../db/audit";
import { newReference, rowsOf, type RobotDb } from "../db/client";
import { triggerStop } from "../db/guard";
import {
  addToSequencer,
  fingerprint,
  normalizeExclusionValue,
  suppressionForwarded,
} from "../exclusion";
import { messageBodySha256 } from "../messageHash";
import { SILENCE_EVENT_PREFIX } from "./events";
import {
  sequencerErrorCode,
  type SequencerPort,
  type SequencerSnapshot,
  type SequencerSnapshotLead,
} from "./port";

/**
 * Le rapprochement avec le séquenceur (design § 7.6.3) : une ligne
 * prosp_reconciliation_runs « running », puis l'état du compte
 * (reconciliationSnapshot) comparé à la base. Les écarts :
 *  - missing_at_sequencer : un message poussé ou envoyé que le séquenceur
 *    ne connaît pas ;
 *  - unknown_at_sequencer : un lead que le robot n'a jamais poussé ;
 *  - text_mismatch : le texte du lead n'a plus l'empreinte poussée ;
 *  - count_mismatch : par jour de Paris (les 7 jours d'avant), les envois du
 *    séquenceur et les envois que le robot connaît diffèrent ;
 *  - sends_to_suppressed : un envoi après l'exclusion de l'adresse ou du
 *    domaine ;
 *  - followups_over_limit : plus de MAX_AUTOMATED_MESSAGES_PER_SEQUENCE
 *    envois pour un lead ;
 *  - sends_after_reply_or_unsubscribe : un envoi après une réponse ou une
 *    désinscription ;
 *  - tracking_on : suivi des ouvertures ou des clics sur une campagne du
 *    robot ;
 *  - foreign_campaigns : une campagne hors de la liste autorisée
 *    (prosp_settings.sequencer_campaigns) ;
 *  - suppressions_missing_at_sequencer : une exclusion transmise que la
 *    liste du séquenceur n'a plus. Le robot la transmet de nouveau
 *    (forwardAgain) : tout de suite quand il en tient la valeur en mémoire
 *    (le domaine, gardé en clair, ou l'adresse d'un lead du séquenceur) ;
 *    sinon sa ligne scellée, si elle reste, est remise à transmettre (tick
 *    suivant) ; sinon (une opposition importée : plus aucune copie, et aucun
 *    lead du séquenceur à cette adresse, qui ne peut donc pas lui écrire)
 *    elle redevient « à transmettre » : une réimportation de l'adresse ou
 *    son ajout par le site la transmet, et l'alerte de l'écart porte
 *    remedy: manual (EXPLOITATION.md, « Procédure de reprise »).
 * La clé d'un écart porte l'état vu quand il peut changer (empreinte du
 * texte du lead, nombre d'envois, comptes du jour) : un acquittement ne
 * couvre que ce que le propriétaire a vu, et un nouveau changement ressort.
 * Les écarts acquittés (prosp_reconciliation_acks) sont comptés et laissés
 * de côté. Issue « gap » : arrêt général trigger_stop('robot', 'reconcile')
 * et pauseAll d'abord (avant toute écriture du passage : un échec de
 * l'écriture ne laisse jamais le robot en marche), puis une alerte urgente
 * reconciliation_gap par écart gardé (et une pour le reste quand la ligne
 * ne peut pas tous les garder). « ok » sans écart, « unavailable » quand le
 * séquenceur ne répond pas (ou au-delà du budget, code deadline),
 * « not_applicable » sans séquenceur et sans rien de poussé. Journal
 * reconciliation_run en fin de lot.
 */

/** Le budget du rapprochement demandé par le propriétaire, au tick (sur 50 s). */
export const RECONCILE_TICK_BUDGET_MS = 40_000;
/** En deçà de ce reste du tick, la demande attend le tick suivant (elle reste due). */
export const RECONCILE_TICK_MIN_MS = 10_000;
export const RECONCILE_DAILY_BUDGET_MS = 120_000;
/**
 * Les écarts gardés dans une ligne et levés en alertes : la colonne gaps est
 * bornée par pg_column_size (16 384 octets du jsonb, plus gros que son texte
 * JSON) ; la taille est mesurée par la base, avec une marge.
 */
const GAPS_STORED_MAX_BYTES = 16_000;
const GAPS_TEXT_FIRST_BYTES = 15_000;
const COUNT_DAYS = 7;
const ACTOR = "robot:reconcile";

export type ReconcileOutcome = {
  reference: string;
  outcome: "ok" | "gap" | "unavailable" | "not_applicable";
  gaps: number;
  acknowledged: number;
};

type MessageRow = {
  reference: string;
  sequencer_lead_ref: string | null;
  pushed_sha256: string | null;
  status: string;
  replied_at: unknown;
  unsubscribed_at: unknown;
};

type SuppressionRow = {
  id: number | string;
  reference: string;
  scope: SuppressionScope;
  fingerprint: string;
  domain: string | null;
  created_at: unknown;
  sequencer_required: boolean;
  forwarded_at: unknown;
};

/** Une exclusion transmise que le séquenceur n'a plus, et sa valeur quand le robot la tient en mémoire. */
type MissingSuppression = {
  id: number;
  reference: string;
  scope: SuppressionScope;
  value: string | null;
};

/** Ce que forwardAgain a fait des exclusions manquantes : la clé est leur référence OPP-…. */
type Remedy = "forwarded_again" | "inbox" | "manual" | "retry";

const ENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/;

/** Une référence d'écart : la valeur quand elle a la forme permise, sinon une empreinte courte. */
function entityOf(value: string, prefix: string): string {
  return ENTITY.test(value) && !value.includes("@")
    ? value
    : `${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

const dateOf = (value: unknown): Date | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

/** Les empreintes d'une adresse (adresse et domaine) et leur valeur, en mémoire, sans jamais lever. */
function fingerprintsOf(
  pepper: Buffer,
  email: string
): Array<{ scope: SuppressionScope; print: string; value: string }> {
  const prints: Array<{
    scope: SuppressionScope;
    print: string;
    value: string;
  }> = [];
  try {
    const address = normalizeExclusionValue("email", email);
    prints.push({
      scope: "email",
      print: fingerprint(pepper, "email", address),
      value: address,
    });
    const domain = normalizeExclusionValue(
      "domain",
      address.slice(address.lastIndexOf("@") + 1)
    );
    prints.push({
      scope: "domain",
      print: fingerprint(pepper, "domain", domain),
      value: domain,
    });
  } catch {
    // Messagerie publique (pas d'exclusion de domaine) ou adresse illisible.
  }
  return prints;
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error("deadline")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Les écarts entre la base et l'état du séquenceur, avant les acquittements. */
async function findGaps(
  db: RobotDb,
  snapshot: SequencerSnapshot,
  pepper: Buffer,
  now: Date
): Promise<{
  gaps: ReconciliationGap[];
  missingSuppressions: MissingSuppression[];
}> {
  const gaps = new Map<string, ReconciliationGap>();
  const add = (kind: GapKind, entity: string, state?: string) => {
    const gap = reconciliationGap(kind, entity, state);
    gaps.set(gap.gap_key, gap);
  };
  const [settings] = rowsOf<{ sequencer_campaigns: unknown }>(
    await db.execute(
      sql`SELECT sequencer_campaigns FROM prospection.prosp_settings WHERE id = 1`
    )
  );
  const allowed = new Set(
    Object.values(parseSequencerCampaigns(settings?.sequencer_campaigns))
  );
  const messages = rowsOf<MessageRow>(
    await db.execute(sql`
      SELECT reference, sequencer_lead_ref, pushed_sha256, status, replied_at, unsubscribed_at
      FROM prospection.prosp_messages
      WHERE pushed_at IS NOT NULL OR sequencer_lead_ref IS NOT NULL OR status IN ('queued', 'pushed', 'sent')`)
  );
  const suppressions = rowsOf<SuppressionRow>(
    await db.execute(sql`
      SELECT id, reference, scope, fingerprint, domain, created_at, sequencer_required, forwarded_at
      FROM prospection.prosp_suppressions WHERE scope IN ('email', 'domain')`)
  );

  const leadByRef = new Map<string, SequencerSnapshotLead>();
  for (const lead of snapshot.leads) {
    leadByRef.set(lead.leadRef, lead);
    if (lead.ref) leadByRef.set(lead.ref, lead);
  }
  const messageByRef = new Map<string, MessageRow>();
  for (const message of messages) {
    messageByRef.set(message.reference, message);
    if (message.sequencer_lead_ref)
      messageByRef.set(message.sequencer_lead_ref, message);
  }

  for (const message of messages) {
    if (message.status !== "pushed" && message.status !== "sent") continue;
    const lead =
      leadByRef.get(message.reference) ??
      (message.sequencer_lead_ref
        ? leadByRef.get(message.sequencer_lead_ref)
        : undefined);
    if (!lead) {
      add("missing_at_sequencer", message.reference);
      continue;
    }
    const leadSha256 = messageBodySha256(lead.subject, lead.text);
    if (leadSha256 !== message.pushed_sha256)
      add("text_mismatch", message.reference, leadSha256.slice(0, 16));
  }

  const suppressedAt = new Map<string, Date>();
  for (const row of suppressions) {
    const created = dateOf(row.created_at);
    if (created) suppressedAt.set(row.fingerprint, created);
  }
  const campaignOfLeads = new Set<string>();
  // Les adresses et domaines des leads, par empreinte (en mémoire seulement) :
  // de quoi transmettre de nouveau une exclusion que le séquenceur n'a plus.
  const valueOfPrint = new Map<string, string>();
  for (const lead of snapshot.leads) {
    campaignOfLeads.add(lead.campaignRef);
    const message =
      (lead.ref ? messageByRef.get(lead.ref) : undefined) ??
      messageByRef.get(lead.leadRef);
    const entity =
      message?.reference ?? entityOf(lead.ref ?? lead.leadRef, "L");
    if (!message) add("unknown_at_sequencer", entity, `n${lead.sentAt.length}`);
    if (lead.sentAt.length > MAX_AUTOMATED_MESSAGES_PER_SEQUENCE)
      add("followups_over_limit", entity, `n${lead.sentAt.length}`);
    const stoppedAt = [
      dateOf(message?.replied_at),
      dateOf(message?.unsubscribed_at),
    ].filter((date): date is Date => date !== null);
    const firstStop = stoppedAt.length
      ? Math.min(...stoppedAt.map(date => date.getTime()))
      : null;
    const afterStop =
      firstStop === null
        ? 0
        : lead.sentAt.filter(sent => sent.getTime() > firstStop).length;
    if (afterStop > 0)
      add("sends_after_reply_or_unsubscribe", entity, `n${afterStop}`);
    const prints = fingerprintsOf(pepper, lead.email);
    for (const { scope, print, value } of prints)
      valueOfPrint.set(`${scope}:${print}`, value);
    const toSuppressed = lead.sentAt.filter(sent =>
      prints.some(({ print }) => {
        const since = suppressedAt.get(print);
        return since !== undefined && since.getTime() < sent.getTime();
      })
    ).length;
    if (toSuppressed > 0)
      add("sends_to_suppressed", entity, `n${toSuppressed}`);
  }

  for (const campaign of snapshot.campaigns) {
    if (!allowed.has(campaign.ref))
      add("foreign_campaigns", entityOf(campaign.ref, "C"));
    else if (campaign.openTracking || campaign.linkTracking)
      add("tracking_on", entityOf(campaign.ref, "C"));
  }
  for (const ref of campaignOfLeads)
    if (
      !allowed.has(ref) &&
      !snapshot.campaigns.some(campaign => campaign.ref === ref)
    )
      add("foreign_campaigns", entityOf(ref, "C"));

  // Les envois par jour de Paris : 7 jours révolus, jamais le jour en cours.
  const today = parisDateKey(now);
  const sequencerDays = new Map<string, number>();
  for (const lead of snapshot.leads)
    for (const sent of lead.sentAt) {
      const day = parisDateKey(sent);
      if (day >= today) continue;
      if (now.getTime() - sent.getTime() > (COUNT_DAYS + 1) * 86_400_000)
        continue;
      sequencerDays.set(day, (sequencerDays.get(day) ?? 0) + 1);
    }
  const robotDays = new Map<string, number>();
  for (const row of rowsOf<{ day: string; sends: number | string }>(
    await db.execute(sql`
      SELECT to_char(occurred_at AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD') AS day, count(*) AS sends
      FROM prospection.prosp_message_events
      WHERE event_type = 'sent' AND provider_event_id NOT LIKE ${`${SILENCE_EVENT_PREFIX}%`}
        AND occurred_at >= ${new Date(now.getTime() - (COUNT_DAYS + 1) * 86_400_000).toISOString()}::timestamptz
      GROUP BY 1`)
  ))
    robotDays.set(row.day, Number(row.sends));
  const oldest = parisDateKey(
    new Date(now.getTime() - COUNT_DAYS * 86_400_000)
  );
  for (const day of new Set([...sequencerDays.keys(), ...robotDays.keys()])) {
    const atSequencer = sequencerDays.get(day) ?? 0;
    const known = robotDays.get(day) ?? 0;
    if (day < today && day >= oldest && atSequencer !== known)
      add("count_mismatch", day, `${atSequencer}-${known}`);
  }

  // Les exclusions transmises que la liste du séquenceur n'a plus.
  const atSequencer = new Set<string>();
  for (const entry of snapshot.suppressions)
    try {
      atSequencer.add(
        fingerprint(
          pepper,
          entry.scope,
          normalizeExclusionValue(entry.scope, entry.value)
        )
      );
    } catch {
      // Valeur illisible : elle ne couvre rien.
    }
  const missingSuppressions: MissingSuppression[] = [];
  for (const row of suppressions)
    if (
      row.sequencer_required &&
      row.forwarded_at !== null &&
      !atSequencer.has(row.fingerprint)
    ) {
      add("suppressions_missing_at_sequencer", row.reference);
      missingSuppressions.push({
        id: Number(row.id),
        reference: row.reference,
        scope: row.scope,
        value:
          (row.scope === "domain" ? row.domain : null) ??
          valueOfPrint.get(`${row.scope}:${row.fingerprint}`) ??
          null,
      });
    }
  return { gaps: [...gaps.values()], missingSuppressions };
}

/**
 * Les exclusions que la liste du séquenceur n'a plus, transmises de nouveau :
 *  - la valeur en mémoire (domaine gardé en clair, adresse d'un lead du
 *    séquenceur) : addSuppression tout de suite, journal
 *    opposition_forwarded ; un échec la laisse telle quelle, et l'écart
 *    ressort au passage suivant (« retry ») ;
 *  - sinon, sa ligne scellée remise à transmettre (« inbox ») et l'exclusion
 *    « à transmettre » (forwarded_at vide) : le tick suivant la transmet ;
 *  - sinon (« manual ») : plus aucune copie, et aucun lead du séquenceur à
 *    cette adresse. L'exclusion redevient « à transmettre » : la même
 *    adresse réimportée dans un fichier d'oppositions, ou ajoutée de nouveau
 *    par le site, est transmise (ces chemins ne transmettent que ce qui
 *    attend) ; le propriétaire peut aussi l'ajouter à la main chez le
 *    séquenceur. Le rapprochement suivant ne la compte plus parmi les
 *    exclusions transmises.
 */
async function forwardAgain(
  db: RobotDb,
  sequencer: SequencerPort,
  missing: readonly MissingSuppression[],
  now: Date
): Promise<Map<string, Remedy>> {
  const remedies = new Map<string, Remedy>();
  const left: string[] = [];
  for (const item of missing) {
    if (item.value === null) {
      left.push(item.reference);
      continue;
    }
    const error = await addToSequencer(sequencer, item.scope, item.value);
    if (error !== null) {
      remedies.set(item.reference, "retry");
      continue;
    }
    await db.batch([
      ...suppressionForwarded(db, {
        suppressionId: item.id,
        adapter: sequencer.adapter,
        attempts: 1,
        now,
      }),
    ]);
    remedies.set(item.reference, "forwarded_again");
  }
  if (left.length === 0) return remedies;
  const list = sql.join(
    left.map(reference => sql`${reference}`),
    sql`, `
  );
  const sealed = new Set(
    rowsOf<{ reference: string }>(
      await db.execute(sql`
        SELECT s.reference FROM prospection.prosp_suppressions s
        WHERE s.reference IN (${list})
          AND EXISTS (SELECT 1 FROM prospection.prosp_suppression_inbox i
                      WHERE i.suppression_id = s.id AND i.status IN ('forwarded', 'registered'))`)
    ).map(row => row.reference)
  );
  await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_suppression_inbox i
      SET status = 'registered', forwarded_at = NULL, next_forward_at = now(), forward_attempts = 0,
          last_forward_error = 'missing_at_sequencer'
      FROM prospection.prosp_suppressions s
      WHERE s.id = i.suppression_id AND s.reference IN (${list}) AND i.status = 'forwarded'`),
    db.execute(sql`
      UPDATE prospection.prosp_suppressions s SET forwarded_at = NULL
      WHERE s.reference IN (${list})`),
  ]);
  for (const reference of left)
    remedies.set(reference, sealed.has(reference) ? "inbox" : "manual");
  return remedies;
}

/**
 * Les écarts que la ligne du passage peut garder : d'abord au plus
 * GAPS_TEXT_FIRST_BYTES de texte JSON, puis réduits tant que la base les
 * mesure au-delà de GAPS_STORED_MAX_BYTES (la mesure du CHECK).
 */
async function storableGaps(
  db: RobotDb,
  gaps: readonly ReconciliationGap[]
): Promise<ReconciliationGap[]> {
  let stored: ReconciliationGap[] = [];
  let bytes = 2;
  for (const gap of gaps) {
    bytes += Buffer.byteLength(JSON.stringify(gap), "utf8") + 1;
    if (bytes > GAPS_TEXT_FIRST_BYTES) break;
    stored.push(gap);
  }
  while (stored.length > 0) {
    const [row] = rowsOf<{ size: number | string }>(
      await db.execute(
        sql`SELECT pg_column_size(${JSON.stringify(stored)}::jsonb) AS size`
      )
    );
    if (Number(row?.size) <= GAPS_STORED_MAX_BYTES) break;
    stored = stored.slice(0, Math.floor(stored.length * 0.9));
  }
  return stored;
}

async function finish(
  db: RobotDb,
  run: { id: number; reference: string },
  result: {
    outcome: ReconcileOutcome["outcome"];
    counts: Record<string, number | string | null>;
    gaps: ReconciliationGap[];
    acknowledged: number;
    trigger: string;
  }
) {
  await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_reconciliation_runs
      SET finished_at = now(), outcome = ${result.outcome}, counts = ${JSON.stringify(result.counts)}::jsonb,
          gaps = ${JSON.stringify(result.gaps)}::jsonb, acknowledged_count = ${result.acknowledged}
      WHERE id = ${run.id} AND outcome = 'running'`),
    auditInsert(db, {
      actorKind: "robot",
      actorRef: ACTOR,
      action: "reconciliation_run",
      entityType: "reconciliation",
      entityRef: run.reference,
      metadata: {
        trigger: result.trigger,
        outcome: result.outcome,
        gaps: result.gaps.length,
        acknowledged: result.acknowledged,
      },
    }),
  ]);
}

export async function reconcileWithSequencer(
  db: RobotDb,
  sequencer: SequencerPort | null,
  deps: {
    trigger: "daily" | "owner_request";
    pepper: Buffer;
    now: () => number;
    budgetMs: number;
  }
): Promise<ReconcileOutcome> {
  const started = deps.now();
  // Un rapprochement resté « running » (instance coupée) est clos, indisponible.
  await db.execute(sql`
    UPDATE prospection.prosp_reconciliation_runs
    SET finished_at = now(), outcome = 'unavailable', counts = '{"code":"interrupted"}'::jsonb
    WHERE outcome = 'running' AND started_at < now() - interval '10 minutes'`);
  const [run] = rowsOf<{ id: number; reference: string }>(
    await db.execute(sql`
      INSERT INTO prospection.prosp_reconciliation_runs (reference, trigger)
      VALUES (${newReference("REC-")}, ${deps.trigger})
      RETURNING id, reference`)
  );
  if (!run) throw new Error("reconciliation_run_not_created");
  const [pushed] = rowsOf<{ ever: boolean }>(
    await db.execute(sql`
      SELECT EXISTS (SELECT 1 FROM prospection.prosp_messages
                     WHERE pushed_at IS NOT NULL OR sequencer_lead_ref IS NOT NULL) AS ever`)
  );
  const unavailable = async (code: string) => {
    if (code === "sequencer_unconfigured" && !pushed?.ever) {
      await finish(db, run, {
        outcome: "not_applicable",
        counts: { adapter: sequencer?.adapter ?? null },
        gaps: [],
        acknowledged: 0,
        trigger: deps.trigger,
      });
      return {
        reference: run.reference,
        outcome: "not_applicable" as const,
        gaps: 0,
        acknowledged: 0,
      };
    }
    await finish(db, run, {
      outcome: "unavailable",
      counts: { code, adapter: sequencer?.adapter ?? null },
      gaps: [],
      acknowledged: 0,
      trigger: deps.trigger,
    });
    await raiseAlert(db, {
      kind: "reconciliation_unavailable",
      dedupeKey: "reconciliation_unavailable",
      entityRef: run.reference,
      details: { code },
    });
    return {
      reference: run.reference,
      outcome: "unavailable" as const,
      gaps: 0,
      acknowledged: 0,
    };
  };
  if (sequencer === null || sequencer.adapter === "none")
    return unavailable("sequencer_unconfigured");
  let snapshot: SequencerSnapshot;
  try {
    snapshot = await withDeadline(
      sequencer.reconciliationSnapshot(),
      Math.max(1, deps.budgetMs - (deps.now() - started))
    );
  } catch (error) {
    const code =
      error instanceof Error && error.message === "deadline"
        ? "deadline"
        : sequencerErrorCode(error);
    logError(
      `[Robot] reconciliation ${run.reference} unavailable (${code})`,
      error
    );
    return unavailable(code);
  }
  const now = new Date(deps.now());
  const found = await findGaps(db, snapshot, deps.pepper, now);
  const acked = new Set(
    found.gaps.length === 0
      ? []
      : rowsOf<{ gap_key: string }>(
          await db.execute(sql`
            SELECT gap_key FROM prospection.prosp_reconciliation_acks
            WHERE gap_key IN (${sql.join(
              found.gaps.map(gap => sql`${gap.gap_key}`),
              sql`, `
            )})`)
        ).map(row => row.gap_key)
  );
  const open = found.gaps.filter(gap => !acked.has(gap.gap_key));
  const kinds: Record<string, number> = {};
  for (const gap of open) kinds[gap.kind] = (kinds[gap.kind] ?? 0) + 1;
  const outcome = open.length > 0 ? "gap" : "ok";
  // Arrêter et mettre en pause avant d'écrire le passage : plus il y a
  // d'écarts, plus l'écriture peut échouer, et le robot ne doit pas rester en
  // marche pour autant.
  if (outcome === "gap") {
    await triggerStop(db, {
      actorKind: "robot",
      actorRef: "reconcile",
      reason: `Rapprochement ${run.reference} : ${open.length} écart(s) avec le séquenceur, le robot est arrêté`,
    });
    try {
      await sequencer.pauseAll();
    } catch (error) {
      logError("[Robot] reconciliation: pauseAll failed", error);
    }
  }
  const remedies = await forwardAgain(
    db,
    sequencer,
    found.missingSuppressions,
    now
  );
  let stored = await storableGaps(db, open);
  const counts = {
    leads: snapshot.leads.length,
    campaigns: snapshot.campaigns.length,
    suppressions: snapshot.suppressions.length,
    gaps: open.length,
    ...kinds,
  };
  const acknowledged = found.gaps.length - open.length;
  try {
    await finish(db, run, {
      outcome,
      counts: { ...counts, stored: stored.length },
      gaps: stored,
      acknowledged,
      trigger: deps.trigger,
    });
  } catch (error) {
    // La ligne refuse la liste : le passage se clôt quand même, sans liste.
    logError(`[Robot] reconciliation ${run.reference}: gaps not stored`, error);
    stored = [];
    await finish(db, run, {
      outcome,
      counts: { ...counts, stored: 0 },
      gaps: [],
      acknowledged,
      trigger: deps.trigger,
    });
  }
  if (outcome === "gap") {
    for (const gap of stored) {
      const remedy =
        gap.kind === "suppressions_missing_at_sequencer"
          ? remedies.get(gap.entity_ref)
          : undefined;
      await raiseAlert(db, {
        kind: "reconciliation_gap",
        dedupeKey: `reconciliation_gap:${gap.gap_key}`,
        entityRef: gap.entity_ref,
        details: {
          kind: gap.kind,
          run: run.reference,
          ...(remedy ? { remedy } : {}),
        },
      });
    }
    if (stored.length < open.length)
      await raiseAlert(db, {
        kind: "reconciliation_gap",
        dedupeKey: `reconciliation_gap:${run.reference}:not_stored`,
        entityRef: run.reference,
        details: {
          run: run.reference,
          not_stored: open.length - stored.length,
        },
      });
  }
  return {
    reference: run.reference,
    outcome,
    gaps: open.length,
    acknowledged,
  };
}

/**
 * Le rapprochement demandé par le propriétaire (reconciliation.rerun) :
 * au tick suivant la demande, dans RECONCILE_TICK_BUDGET_MS, ou dans ce
 * qui reste du tick (`budgetMs`) quand c'est moins ; rien quand aucune
 * demande n'est plus récente que le dernier rapprochement. Avec moins de
 * RECONCILE_TICK_MIN_MS, la demande attend le tick suivant (« deferred »).
 */
export async function runRequestedReconciliation(
  db: RobotDb,
  sequencer: SequencerPort | null,
  deps: { pepper: Buffer; now: () => number; budgetMs?: number }
): Promise<ReconcileOutcome | "deferred" | null> {
  const [row] = rowsOf<{ due: boolean }>(
    await db.execute(sql`
      SELECT s.reconciliation_requested_at IS NOT NULL
        AND s.reconciliation_requested_at > coalesce(
          (SELECT max(started_at) FROM prospection.prosp_reconciliation_runs), '-infinity') AS due
      FROM prospection.prosp_settings s WHERE s.id = 1`)
  );
  if (!row?.due) return null;
  const budgetMs = Math.min(
    RECONCILE_TICK_BUDGET_MS,
    deps.budgetMs ?? RECONCILE_TICK_BUDGET_MS
  );
  if (budgetMs < RECONCILE_TICK_MIN_MS) return "deferred";
  return reconcileWithSequencer(db, sequencer, {
    trigger: "owner_request",
    pepper: deps.pepper,
    now: deps.now,
    budgetMs,
  });
}
