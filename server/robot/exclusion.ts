import { createHmac, type KeyObject } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import {
  type ErasureReason,
  type HandoffOrigin,
  type HandoffReason,
  type SuppressionScope,
} from "../../shared/prospection/constants";
import {
  normalizeDomain,
  normalizeEmail,
  ProspectionNormalizeError,
} from "../../shared/prospection/normalize";
import { isPublicWebmailDomain } from "../../shared/prospection/webmailDomains";
import { mutationRowCount } from "../dbMutation";
import { logError } from "../_core/logError";
import { HandoffError, openSealed } from "../exclusionHandoff";
import { raiseAlert } from "./db/alerts";
import { auditEntryProblem, type AuditMetadata } from "./db/audit";
import { databaseError, newReference, rowsOf, type RobotDb } from "./db/client";
import { triggerStop } from "./db/guard";
import { sequencerErrorCode, type SequencerPort } from "./sequencer/port";

/**
 * La liste d'exclusion côté robot (design § 7.5) : empreintes, boîte de
 * dépôt scellée du site, transmission au séquenceur. Ces chemins tournent à
 * chaque tick sur la seule porte principale : arrêt général, plafonds à 0,
 * pays fermé ou configuration incomplète ne les retiennent jamais (décision
 * 21), et ils ne lisent ni l'arrêt (readGuard) ni le budget IA.
 *
 * Aucune adresse en clair ne se pose dans le schéma prospection : l'adresse
 * scellée s'ouvre en mémoire, le temps d'en prendre l'empreinte (et, pour la
 * transmission, de la donner au séquenceur) ; la ligne scellée reste jusqu'à
 * sa transmission confirmée.
 */

/** Empreinte d'une exclusion : hex(HMAC-SHA256(poivre, "v1:" + portée + ":" + forme normalisée)). */
export function fingerprint(
  pepper: Buffer,
  scope: SuppressionScope,
  value: string
): string {
  return createHmac("sha256", pepper)
    .update(`v1:${scope}:${normalizeExclusionValue(scope, value)}`)
    .digest("hex");
}

export class ExclusionValueError extends Error {
  readonly code: "domain_webmail";
  constructor(code: "domain_webmail") {
    super(code);
    this.name = "ExclusionValueError";
    this.code = code;
  }
}

/**
 * La forme sur laquelle l'empreinte se prend : adresse ou domaine
 * normalisé. Un domaine de messagerie publique (gmail.com…) n'est jamais
 * une exclusion de domaine : il exclurait des millions de personnes.
 */
export function normalizeExclusionValue(
  scope: SuppressionScope,
  value: string
): string {
  if (scope === "email") return normalizeEmail(value);
  const domain = normalizeDomain(value);
  if (isPublicWebmailDomain(domain))
    throw new ExclusionValueError("domain_webmail");
  return domain;
}

/** Le code d'une adresse scellée qui ne s'ouvre pas ou ne se normalise pas. */
function unreadableCode(error: unknown): string {
  if (
    error instanceof HandoffError ||
    error instanceof ProspectionNormalizeError ||
    error instanceof ExclusionValueError
  )
    return error.code;
  return "handoff_unreadable";
}

/** Lignes prises par tick ; une ligne prise et non traitée se reprend au bout de 5 minutes. */
export const INBOX_CLAIM_LIMIT = 20;
export const INBOX_RECLAIM_MS = 5 * 60_000;
/** Au-delà, une ligne non transmise lève inbox_stale. */
export const INBOX_STALE_MS = 15 * 60_000;
/** Le 5e échec de transmission lève opposition_forward_failed et arrête le robot ; les essais continuent. */
export const FORWARD_ESCALATION_ATTEMPTS = 5;
const FORWARD_BACKOFF_BASE_MS = 30_000;
export const FORWARD_BACKOFF_MAX_MS = 5 * 60_000;

/** Le délai avant le prochain essai de transmission : min(5 min, 30 s × 2^(essais-1)). */
export function forwardBackoffMs(attempts: number): number {
  return Math.min(
    FORWARD_BACKOFF_MAX_MS,
    FORWARD_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1)
  );
}

/** Pourquoi le robot efface les contacts d'une opposition reçue du site (journal contact_erased). */
function erasureReasonOf(
  reason: HandoffReason,
  origin: HandoffOrigin
): ErasureReason {
  if (origin === "rights_request") return "rights_request";
  if (reason === "erasure") return "erasure";
  if (reason === "manual") return "manual";
  return "opposition";
}

const ERASE_ACTOR = "robot:opposition";

/** Les contacts que couvre une empreinte : l'adresse, ou le domaine (le leur ou celui de leur établissement). */
export function contactsMatching(
  scope: SuppressionScope,
  fingerprints: readonly string[]
): SQL {
  const list = sql.join(
    fingerprints.map(value => sql`${value}`),
    sql`, `
  );
  return scope === "email"
    ? sql`c.email_fingerprint IN (${list})`
    : sql`(c.domain_fingerprint IN (${list}) OR EXISTS (
        SELECT 1 FROM prospection.prosp_establishments e
        WHERE e.id = c.establishment_id AND e.domain_fingerprint IN (${list})))`;
}

/**
 * Un contact couvert a un message poussé ou envoyé (design § 7.5.2 étape 4) :
 * le séquenceur connaît l'adresse, l'exclusion doit lui être transmise. Un
 * message encore « queued » compte aussi (l'appel addLead peut être en
 * route) ; un message échoué ou annulé avant d'avoir atteint le séquenceur
 * (ni poussé, ni envoyé, ni lead connu) ne compte pas : sans quoi une
 * transmission impossible (adaptateur `none`) arrêterait le robot sans fin.
 */
export function sequencerKnows(
  scope: SuppressionScope,
  fingerprints: readonly string[]
): SQL {
  return sql`EXISTS (SELECT 1 FROM prospection.prosp_messages m
    JOIN prospection.prosp_contacts c ON c.id = m.contact_id
    WHERE (m.status IN ('queued', 'pushed', 'sent') OR m.pushed_at IS NOT NULL OR m.sent_at IS NOT NULL
           OR m.sequencer_lead_ref IS NOT NULL)
      AND ${contactsMatching(scope, fingerprints)})`;
}

/** Une ligne de journal du robot, posée par une sous-requête (référence d'une exclusion lue dans le même lot). */
export function auditSelect(
  entry: {
    actorRef: string;
    action: "opposition_recorded" | "opposition_forwarded";
    metadata: AuditMetadata;
  },
  from: SQL
): SQL {
  const problem = auditEntryProblem({
    actorKind: "robot",
    actorRef: entry.actorRef,
    action: entry.action,
    entityType: "suppression",
    metadata: entry.metadata,
  });
  if (problem) throw new Error(`audit_refused:${problem}`);
  return sql`INSERT INTO prospection.prosp_audit_logs
      (actor_kind, actor_ref, action, entity_type, entity_ref, metadata)
    SELECT 'robot', ${entry.actorRef}, ${entry.action}, 'suppression', s.reference,
      ${JSON.stringify(entry.metadata)}::jsonb
    ${from}`;
}

const at = (date: Date) => sql`${date.toISOString()}::timestamptz`;

/** Un lot retenté une fois sur un interblocage (40P01). */
export async function batchWithRetry(
  run: () => Promise<unknown>
): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (databaseError(error)?.code !== "40P01") throw error;
    await run();
  }
}

type InboxRow = {
  id: number | string;
  sealed_address: string;
  scope: SuppressionScope;
  reason: HandoffReason;
  origin: HandoffOrigin;
  source_ref: string | null;
};

export type DrainResult = {
  recorded: number;
  unreadable: number;
  /** Lignes dont le lot a échoué : reprises au bout de 5 minutes, sans retenir les suivantes. */
  failed: number;
};

/**
 * Vide la boîte de dépôt scellée (tick, sans condition) : prend jusqu'à 20
 * lignes « pending » (prise par date, reprise au bout de 5 minutes), ouvre
 * chacune en mémoire, en prend l'empreinte et, en un lot : l'exclusion
 * (ON CONFLICT DO NOTHING, avec sa source et son origine), sequencer_required
 * quand le séquenceur connaît l'adresse, la ligne « registered » (ou
 * supprimée s'il n'y a rien à transmettre), l'effacement des contacts
 * couverts (OD-21 : l'identité part dès l'inscription, la ligne scellée
 * garde l'adresse pour la transmission) et la ligne de journal
 * opposition_recorded. Une ligne qui ne s'ouvre pas lève l'alerte urgente
 * handoff_unreadable et reste en place. Une ligne dont le lot échoue est
 * journalisée et reprise plus tard ; les lignes suivantes passent quand même.
 */
export async function drainSuppressionInbox(
  db: RobotDb,
  deps: { pepper: Buffer; privateKey: KeyObject; now: () => number }
): Promise<DrainResult> {
  const claimedAt = new Date(deps.now());
  const rows = rowsOf<InboxRow>(
    await db.execute(sql`
      UPDATE prospection.prosp_suppression_inbox SET claimed_at = ${at(claimedAt)}
      WHERE id IN (
        SELECT id FROM prospection.prosp_suppression_inbox
        WHERE status = 'pending'
          AND (claimed_at IS NULL OR claimed_at <= ${at(new Date(claimedAt.getTime() - INBOX_RECLAIM_MS))})
        ORDER BY id
        LIMIT ${INBOX_CLAIM_LIMIT}
        FOR UPDATE SKIP LOCKED)
      RETURNING id, sealed_address, scope, reason, origin, source_ref`)
  ).sort((left, right) => Number(left.id) - Number(right.id));

  const result: DrainResult = { recorded: 0, unreadable: 0, failed: 0 };
  for (const row of rows) {
    try {
      if (await drainRow(db, row, deps.pepper, deps.privateKey, claimedAt))
        result.recorded += 1;
      else result.unreadable += 1;
    } catch (error) {
      // La ligne reste « pending » : reprise au bout de 5 minutes (inbox_stale au-delà de 15).
      logError(`[Robot] inbox:${Number(row.id)} not recorded`, error);
      result.failed += 1;
    }
  }
  return result;
}

/** Une ligne : true quand elle est inscrite, false quand elle ne s'ouvre pas (alerte levée). */
async function drainRow(
  db: RobotDb,
  row: InboxRow,
  pepper: Buffer,
  privateKey: KeyObject,
  claimedAt: Date
): Promise<boolean> {
  const id = Number(row.id);
  let normalized: string;
  try {
    normalized = normalizeExclusionValue(
      row.scope,
      openSealed({ sealed: row.sealed_address, scope: row.scope }, privateKey)
    );
  } catch (error) {
    await raiseAlert(db, {
      kind: "handoff_unreadable",
      dedupeKey: `handoff_unreadable:inbox:${id}`,
      entityRef: `inbox:${id}`,
      details: { code: unreadableCode(error), origin: row.origin },
    });
    return false;
  }
  const value = fingerprint(pepper, row.scope, normalized);
  const scope = row.scope;
  const domain = scope === "domain" ? normalized : null;
  const suppression = sql`FROM prospection.prosp_suppressions s
      WHERE s.scope = ${scope} AND s.fingerprint = ${value}`;
  await batchWithRetry(() =>
    db.batch([
      db.execute(sql`
          INSERT INTO prospection.prosp_suppressions
            (reference, scope, fingerprint, domain, reason, origin, source_ref, sequencer_required)
          VALUES (${newReference("OPP-")}, ${scope}, ${value}, ${domain}, ${row.reason}, ${row.origin},
            ${row.source_ref}, ${sequencerKnows(scope, [value])})
          ON CONFLICT (scope, fingerprint) DO NOTHING`),
      // Déjà inscrite : la transmission devient nécessaire si le séquenceur connaît l'adresse.
      db.execute(sql`
          UPDATE prospection.prosp_suppressions SET sequencer_required = true
          WHERE scope = ${scope} AND fingerprint = ${value} AND NOT sequencer_required
            AND ${sequencerKnows(scope, [value])}`),
      db.execute(sql`
          UPDATE prospection.prosp_suppression_inbox
          SET status = 'registered', processed_at = ${at(claimedAt)}, next_forward_at = ${at(claimedAt)},
              suppression_id = (SELECT s.id ${suppression})
          WHERE id = ${id} AND status = 'pending'`),
      db.execute(sql`
          DELETE FROM prospection.prosp_suppression_inbox i
          WHERE i.id = ${id} AND i.status = 'registered'
            AND NOT EXISTS (SELECT 1 FROM prospection.prosp_suppressions s
                            WHERE s.id = i.suppression_id AND s.sequencer_required AND s.forwarded_at IS NULL)`),
      db.execute(sql`
          SELECT prospection.erase_contact(c.id, ${erasureReasonOf(row.reason, row.origin)}, ${ERASE_ACTOR}, NULL)
          FROM prospection.prosp_contacts c
          WHERE c.status <> 'erased' AND ${contactsMatching(scope, [value])}
          ORDER BY c.id`),
      db.execute(
        auditSelect(
          {
            actorRef: ERASE_ACTOR,
            action: "opposition_recorded",
            metadata: { origin: row.origin, reason: row.reason, scope },
          },
          suppression
        )
      ),
    ])
  );
  return true;
}

type ForwardRow = {
  id: number | string;
  sealed_address: string;
  scope: SuppressionScope;
  forward_attempts: number | string;
  suppression_id: number | string;
  reference: string;
};

export type ForwardResult = { forwarded: number; failed: number };

const STOP_REASON =
  "Transmission d'une opposition au séquenceur en échec (5 essais) : le robot est arrêté, les essais continuent";
const IMPORT_STOP_REASON =
  "Import d'oppositions en échec (3 essais de suite) : le robot est arrêté, les essais continuent";

/**
 * Transmet au séquenceur les exclusions qu'il doit connaître (tick, sans
 * condition) : les lignes « registered » dont l'exclusion porte
 * sequencer_required et n'est pas encore transmise, à leur échéance (celles
 * d'une exclusion transmise entre-temps sont closes). Succès : la ligne passe
 * « forwarded », l'exclusion garde la date, journal opposition_forwarded.
 * Échec : délai de min(5 min, 30 s × 2^(essais-1)) ; au 5e échec, alerte
 * urgente opposition_forward_failed et arrêt général, et les essais
 * continuent. Sans adaptateur (none ou valeur refusée), l'alerte
 * sequencer_unconfigured s'y ajoute.
 */
export async function forwardFromInbox(
  db: RobotDb,
  sequencer: SequencerPort | null,
  deps: { privateKey: KeyObject; now: () => number }
): Promise<ForwardResult> {
  const now = new Date(deps.now());
  // Une exclusion déjà transmise par un autre chemin (la même opposition
  // reçue de nouveau, par exemple réinscrite après une perte de la clé) :
  // ses lignes en attente de transmission sont closes sans être ouvertes.
  await db.execute(sql`
    UPDATE prospection.prosp_suppression_inbox i
    SET status = 'forwarded', forwarded_at = s.forwarded_at, next_forward_at = NULL, last_forward_error = NULL
    FROM prospection.prosp_suppressions s
    WHERE s.id = i.suppression_id AND i.status = 'registered' AND s.forwarded_at IS NOT NULL`);
  const rows = rowsOf<ForwardRow>(
    await db.execute(sql`
      SELECT i.id, i.sealed_address, i.scope, i.forward_attempts, s.id AS suppression_id, s.reference
      FROM prospection.prosp_suppression_inbox i
      JOIN prospection.prosp_suppressions s ON s.id = i.suppression_id
      WHERE i.status = 'registered' AND s.sequencer_required AND s.forwarded_at IS NULL
        AND (i.next_forward_at IS NULL OR i.next_forward_at <= ${at(now)})
      ORDER BY i.next_forward_at NULLS FIRST, i.id
      LIMIT ${INBOX_CLAIM_LIMIT}`)
  );
  const result: ForwardResult = { forwarded: 0, failed: 0 };
  for (const row of rows) {
    try {
      if (await forwardRow(db, row, sequencer, deps.privateKey, now))
        result.forwarded += 1;
      else result.failed += 1;
    } catch (error) {
      // Une erreur de la base sur une ligne ne retient pas les suivantes ;
      // son échéance avance quand même, au mieux, pour qu'elle ne passe pas
      // toujours en tête. La transmission (idempotente) sera refaite.
      logError(`[Robot] inbox:${Number(row.id)} not forwarded`, error);
      result.failed += 1;
      await db
        .execute(
          sql`
          UPDATE prospection.prosp_suppression_inbox
          SET next_forward_at = ${at(new Date(now.getTime() + forwardBackoffMs(Number(row.forward_attempts) + 1)))}
          WHERE id = ${Number(row.id)} AND status = 'registered'`
        )
        .catch(() => undefined);
    }
  }
  return result;
}

/** Une ligne : true quand elle est transmise, false sur un échec compté (délai, escalade). */
async function forwardRow(
  db: RobotDb,
  row: ForwardRow,
  sequencer: SequencerPort | null,
  privateKey: KeyObject,
  now: Date
): Promise<boolean> {
  const id = Number(row.id);
  const attempts = Number(row.forward_attempts);
  let failure: string | null = null;
  let value: string | null = null;
  try {
    value = normalizeExclusionValue(
      row.scope,
      openSealed({ sealed: row.sealed_address, scope: row.scope }, privateKey)
    );
  } catch (error) {
    failure = unreadableCode(error);
    await raiseAlert(db, {
      kind: "handoff_unreadable",
      dedupeKey: `handoff_unreadable:inbox:${id}`,
      entityRef: `inbox:${id}`,
      details: { code: failure },
    });
  }
  if (value !== null)
    failure = await addToSequencer(sequencer, row.scope, value);

  if (failure === null) {
    await batchWithRetry(() =>
      db.batch([
        db.execute(sql`
          UPDATE prospection.prosp_suppression_inbox
          SET status = 'forwarded', forwarded_at = ${at(now)}, next_forward_at = NULL, last_forward_error = NULL
          WHERE id = ${id} AND status = 'registered'`),
        ...suppressionForwarded(db, {
          suppressionId: Number(row.suppression_id),
          adapter: sequencer?.adapter ?? null,
          attempts: attempts + 1,
          now,
        }),
      ])
    );
    return true;
  }

  const failed = attempts + 1;
  const code = forwardErrorCode(failure);
  const recorded =
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_suppression_inbox
        SET forward_attempts = ${failed}, last_forward_error = ${code},
            next_forward_at = ${at(new Date(now.getTime() + forwardBackoffMs(failed)))}
        WHERE id = ${id} AND status = 'registered' AND forward_attempts = ${attempts}`)
    ) === 1;
  if (recorded)
    await escalateForwardFailure(db, {
      failures: failed,
      code,
      entityRef: row.reference,
      adapter: sequencer?.adapter ?? null,
    });
  return false;
}

/** Une transmission au séquenceur : null quand elle est faite, sinon le code de l'échec. */
export async function addToSequencer(
  sequencer: SequencerPort | null,
  scope: SuppressionScope,
  value: string
): Promise<string | null> {
  if (sequencer === null) return "sequencer_unconfigured";
  try {
    await sequencer.addSuppression({ scope, value });
    return null;
  } catch (error) {
    return sequencerErrorCode(error);
  }
}

/** Un code d'échec de transmission tel que les colonnes et les alertes l'acceptent. */
export function forwardErrorCode(failure: string): string {
  return /^[a-z0-9_:.-]{1,80}$/.test(failure) ? failure : "error";
}

/**
 * Les requêtes d'une transmission faite, pour le lot de son appelant :
 * l'exclusion garde la date (la première), journal opposition_forwarded
 * (en dernier : il verrouille la tête de la chaîne).
 */
export function suppressionForwarded(
  db: RobotDb,
  forwarded: {
    suppressionId: number;
    adapter: string | null;
    attempts: number;
    now: Date;
  }
) {
  return [
    db.execute(sql`
      UPDATE prospection.prosp_suppressions SET forwarded_at = coalesce(forwarded_at, ${at(forwarded.now)})
      WHERE id = ${forwarded.suppressionId}`),
    db.execute(
      auditSelect(
        {
          actorRef: "robot:forward",
          action: "opposition_forwarded",
          metadata: {
            adapter: forwarded.adapter,
            attempts: forwarded.attempts,
          },
        },
        sql`FROM prospection.prosp_suppressions s WHERE s.id = ${forwarded.suppressionId}`
      )
    ),
  ] as const;
}

/**
 * Après un échec de transmission compté : alerte sequencer_unconfigured
 * sans adaptateur ; au 5e échec et à chacun des suivants, alerte urgente
 * opposition_forward_failed (dédoublonnée par référence) et arrêt général
 * (posé une fois, trigger_stop est idempotent). Les essais continuent.
 * `escalateFrom` : un autre seuil (le 3e échec de suite d'une tâche
 * d'import, que la file aurait mise en quarantaine).
 */
export async function escalateForwardFailure(
  db: RobotDb,
  failure: {
    failures: number;
    code: string;
    /** La référence suivie : OPP-… de l'exclusion, ou IMP-… du fichier importé. */
    entityRef: string;
    adapter: string | null;
    escalateFrom?: number;
  }
): Promise<void> {
  if (failure.code === "sequencer_unconfigured")
    await raiseAlert(db, {
      kind: "sequencer_unconfigured",
      dedupeKey: "sequencer_unconfigured",
      details: { adapter: failure.adapter },
    });
  const threshold = failure.escalateFrom ?? FORWARD_ESCALATION_ATTEMPTS;
  if (failure.failures < threshold) return;
  await raiseAlert(db, {
    kind: "opposition_forward_failed",
    dedupeKey: `opposition_forward_failed:${failure.entityRef}`,
    entityRef: failure.entityRef,
    details: { attempts: failure.failures, error: failure.code },
  });
  await triggerStop(db, {
    actorKind: "system",
    actorRef: "robot:opposition_forward",
    reason:
      failure.escalateFrom === undefined ? STOP_REASON : IMPORT_STOP_REASON,
  });
}

/** Lève inbox_stale quand des lignes attendent depuis plus de 15 minutes sans être transmises ; rend leur nombre. */
export async function alertStaleInbox(
  db: RobotDb,
  now: () => number
): Promise<number> {
  const [row] = rowsOf<{ stale: number | string }>(
    await db.execute(sql`
      SELECT count(*) AS stale FROM prospection.prosp_suppression_inbox
      WHERE status <> 'forwarded' AND created_at <= ${at(new Date(now() - INBOX_STALE_MS))}`)
  );
  const stale = Number(row?.stale ?? 0);
  if (stale > 0)
    await raiseAlert(db, {
      kind: "inbox_stale",
      dedupeKey: "inbox_stale",
      details: { count: stale },
    });
  return stale;
}

/** Recherches de droits traitées par tick. */
export const RIGHTS_LOOKUPS_PER_TICK = 20;

export type RightsLookupResult = Array<{
  reference: string;
  /** `email` : l'adresse elle-même ; `domain` : le domaine de son établissement. */
  scope: SuppressionScope;
  reason: string;
  origin: string;
  created_at: string;
}>;

/**
 * Les recherches « Droits des personnes » (design § 7.10), au tick, sans
 * condition : l'adresse scellée par le site s'ouvre en mémoire, le temps
 * d'en prendre les empreintes (adresse et domaine) ; le résultat ne garde
 * que les références, portées (l'adresse, ou le domaine de son
 * établissement), motifs, origines et dates des exclusions trouvées,
 * l'adresse scellée est effacée et la recherche marquée traitée. Une
 * adresse qui ne s'ouvre pas est traitée avec le résultat
 * `{ "unreadable": true }`. Rend le nombre de recherches traitées.
 */
export async function processRightsLookups(
  db: RobotDb,
  deps: { pepper: Buffer; privateKey: KeyObject; limit?: number }
): Promise<number> {
  const pending = rowsOf<{ id: number | string; sealed_address: string }>(
    await db.execute(sql`
      SELECT id, sealed_address FROM prospection.prosp_rights_lookups
      WHERE processed_at IS NULL AND sealed_address IS NOT NULL
      ORDER BY id LIMIT ${deps.limit ?? RIGHTS_LOOKUPS_PER_TICK}`)
  );
  let processed = 0;
  for (const row of pending) {
    let result: RightsLookupResult | { unreadable: true };
    try {
      const email = normalizeEmail(
        openSealed(
          { sealed: row.sealed_address, scope: "email" },
          deps.privateKey
        )
      );
      const domain = email.slice(email.lastIndexOf("@") + 1);
      const prints = [
        sql`(scope = 'email' AND fingerprint = ${fingerprint(deps.pepper, "email", email)})`,
        ...(isPublicWebmailDomain(domain)
          ? []
          : [
              sql`(scope = 'domain' AND fingerprint = ${fingerprint(deps.pepper, "domain", domain)})`,
            ]),
      ];
      result = rowsOf<{
        reference: string;
        scope: SuppressionScope;
        reason: string;
        origin: string;
        created_at: string | Date;
      }>(
        await db.execute(sql`
          SELECT reference, scope, reason, origin, created_at FROM prospection.prosp_suppressions
          WHERE ${sql.join(prints, sql` OR `)}
          ORDER BY id LIMIT 20`)
      ).map(found => ({
        reference: found.reference,
        scope: found.scope,
        reason: found.reason,
        origin: found.origin,
        created_at: new Date(found.created_at).toISOString(),
      }));
    } catch (error) {
      if (
        !(error instanceof HandoffError) &&
        !(error instanceof ProspectionNormalizeError)
      )
        throw error;
      result = { unreadable: true };
    }
    processed += mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_rights_lookups
        SET result = ${JSON.stringify(result)}::jsonb, sealed_address = NULL, processed_at = now()
        WHERE id = ${Number(row.id)} AND processed_at IS NULL`)
    );
  }
  return processed;
}
