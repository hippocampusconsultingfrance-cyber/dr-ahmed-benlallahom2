import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import {
  MESSAGE_EVENT_TYPES,
  referencePattern,
  type MessageEventChannel,
  type MessageEventType,
} from "../../../shared/prospection/constants";
import { normalizeEmail } from "../../../shared/prospection/normalize";
import { logError } from "../../_core/logError";
import { raiseAlert, raiseAlertQuery } from "../db/alerts";
import { auditEntryProblem } from "../db/audit";
import { databaseError, rowsOf, type RobotDb } from "../db/client";
import { auditSelect, fingerprint } from "../exclusion";
import { SEQUENCER_EVENT_ID, type SequencerEvent } from "./port";

/**
 * Préfixe des événements posés par la règle de silence (silence.ts) : jamais
 * une relance. Un événement du webhook ou du relevé qui le porte est mal
 * formé (« skipped ») : seul le robot écrit ce préfixe.
 */
export const SILENCE_EVENT_PREFIX = "robot-silence:";

/**
 * Les événements du séquenceur (design § 7.6.1), reçus par webhook ou
 * relevés : chacun s'applique une fois (provider_event_id unique), dans un
 * lot.
 *  - Le statut avance par rang et ne recule jamais : un événement d'envoi,
 *    de remise, de réponse, de rebond ou de désinscription vaut « envoyé »
 *    pour un message poussé ; `failed` et `stopped` ne valent que pour un
 *    message encore poussé (`stopped` : annulé, journal message_cancelled).
 *    Les dates ne se posent qu'une fois (coalesce) ; followups_seen compte
 *    les envois au-delà du premier.
 *  - Premier envoi : la personne est informée (info_notice_sent_at, une
 *    fois : le pied du message porte l'information de l'article 14).
 *  - Réponse : contact « replied », date du dernier message reçu, alerte
 *    reply_received ; les brouillons et messages approuvés des autres
 *    contacts du même établissement sont annulés (journal
 *    message_cancelled), et l'alerte other_contact_active signale un autre
 *    contact encore actif. Rebond : adresse et contact « bounced ».
 *  - Désinscription ou plainte : l'adresse (en mémoire seulement) devient
 *    une empreinte, exclusion d'origine `sequencer` ; l'adresse du contact
 *    du message, si elle diffère (alias, variante chez le séquenceur), est
 *    exclue aussi ; effacement des contacts couverts ; journal
 *    opposition_recorded pour chaque nouvelle exclusion ; une plainte lève
 *    aussi l'alerte urgente `complaint`.
 *  - Journal message_event : références et type seulement.
 *  - L'identifiant d'un événement ne sert jamais de clé ni de référence
 *    (il peut contenir une @) : une empreinte le remplace.
 *  - Un événement mal formé (identifiant hors de SEQUENCER_EVENT_ID,
 *    référence vide ou de plus de 200 caractères, date invalide) ou que la
 *    base refuse pour lui-même (donnée, contrainte ou garde : codes 22…,
 *    23…, P0001) est compté « skipped » sans retenir les suivants. Une
 *    désinscription ou une plainte n'est jamais perdue en silence : sa part
 *    « opposition » (exclusions, effacement, journal) s'inscrit seule, sans
 *    la ligne d'événement ni les statuts ; si rien ne peut être exclu (ni
 *    adresse lisible, ni message retrouvé), alerte urgente
 *    handoff_unreadable, avec la référence MSG-… quand il y en a une. Une
 *    désinscription bien formée qui ne vise personne lève la même alerte.
 *    Une autre erreur (base injoignable) remonte : le webhook répond 503 et
 *    le relevé garde son curseur.
 * Chaque effet porte la condition « l'événement vient d'être inscrit par
 * cette transaction » : deux livraisons simultanées du même événement
 * (webhook et relevé) n'en appliquent qu'une.
 */

export type ApplyResult = {
  applied: number;
  duplicates: number;
  skipped: number;
};

/** Les événements qui supposent le message parti. */
const IMPLIES_SENT: ReadonlySet<MessageEventType> = new Set([
  "sent",
  "delivered",
  "replied",
  "bounced",
  "unsubscribed",
  "complained",
]);

const ACTOR = "robot:sequencer";
const MESSAGE_REFERENCE = new RegExp(referencePattern("MSG-"));

type MessageRow = {
  id: number | string;
  reference: string;
  contact_id: number | string;
};

const at = (date: Date) => sql`${date.toISOString()}::timestamptz`;

function journal(
  action: "message_event" | "message_cancelled",
  metadata: Record<string, string | boolean>,
  from: SQL,
  entityRef: SQL
): SQL {
  const problem = auditEntryProblem({
    actorKind: "robot",
    actorRef: ACTOR,
    action,
    entityType: "message",
    metadata,
  });
  if (problem) throw new Error(`audit_refused:${problem}`);
  return sql`INSERT INTO prospection.prosp_audit_logs
      (actor_kind, actor_ref, action, entity_type, entity_ref, metadata)
    SELECT 'robot', ${ACTOR}, ${action}, 'message', ${entityRef}, ${JSON.stringify(metadata)}::jsonb
    ${from}`;
}

type OppositionType = "unsubscribed" | "complained";

const isOpposition = (type: unknown): type is OppositionType =>
  type === "unsubscribed" || type === "complained";

/** Une référence d'événement utilisable (1 à 200 caractères), ou null. */
function usableRef(ref: unknown): string | null {
  return typeof ref === "string" && ref.length > 0 && ref.length <= 200
    ? ref
    : null;
}

/** Rejoue une fois sur un interblocage (40P01). */
async function withDeadlockRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (databaseError(error)?.code !== "40P01") throw error;
    return run();
  }
}

/**
 * Applique des événements du séquenceur ; un doublon n'a aucun effet, un
 * événement mal formé seulement sa part « opposition ». `silenceRule` : les
 * événements viennent de la règle de silence, seuls à porter
 * SILENCE_EVENT_PREFIX.
 */
export async function applySequencerEvents(
  db: RobotDb,
  events: readonly SequencerEvent[],
  deps: { via: MessageEventChannel; pepper: Buffer; silenceRule?: boolean }
): Promise<ApplyResult> {
  const result: ApplyResult = { applied: 0, duplicates: 0, skipped: 0 };
  for (const event of events) {
    if (
      typeof event.id !== "string" ||
      !SEQUENCER_EVENT_ID.test(event.id) ||
      event.id.startsWith(SILENCE_EVENT_PREFIX) !==
        (deps.silenceRule === true) ||
      !(MESSAGE_EVENT_TYPES as readonly string[]).includes(event.type) ||
      !(event.occurredAt instanceof Date) ||
      Number.isNaN(event.occurredAt.getTime()) ||
      usableRef(event.ref) === null
    ) {
      result.skipped += 1;
      if (isOpposition(event.type))
        await keepOpposition(db, event, deps, "event_malformed");
      continue;
    }
    const [known] = rowsOf<{ id: number }>(
      await db.execute(sql`
        SELECT id FROM prospection.prosp_message_events WHERE provider_event_id = ${event.id}`)
    );
    if (known) {
      result.duplicates += 1;
      continue;
    }
    try {
      await withDeadlockRetry(() => applyOne(db, event, deps));
    } catch (error) {
      const code = refusalCode(error);
      if (code === null) throw error;
      logError(`[Robot] sequencer event refused (${code})`, error);
      result.skipped += 1;
      if (isOpposition(event.type)) await keepOpposition(db, event, deps, code);
      continue;
    }
    result.applied += 1;
  }
  return result;
}

/** Une empreinte courte de l'identifiant d'un événement, sans @ ni longueur imprévue. */
function eventDigest(id: unknown): string {
  return createHash("sha256")
    .update(typeof id === "string" ? id : "")
    .digest("hex")
    .slice(0, 32);
}

/**
 * Le code d'un refus propre à l'événement (rejouer ne changerait rien), ou
 * null pour une erreur à remonter : une ligne refusée par nos propres
 * contrôles avant l'envoi, ou par la base pour une donnée, une contrainte ou
 * une garde.
 */
function refusalCode(error: unknown): string | null {
  if (
    error instanceof Error &&
    /^(?:alert|audit)_refused:[a-z_]+$/.test(error.message)
  )
    return error.message;
  const code = databaseError(error)?.code;
  if (code && /^(?:22|23)[0-9A-Z]{3}$|^P0001$/.test(code))
    return `database_${code}`;
  return null;
}

/** L'alerte urgente d'une désinscription ou d'une plainte qui n'a rien pu exclure. */
function lostOpposition(
  event: SequencerEvent,
  messageRef: string | null,
  code: string,
  via: MessageEventChannel
) {
  const ref = usableRef(event.ref);
  return {
    kind: "handoff_unreadable" as const,
    dedupeKey: `handoff_unreadable:sequencer:${eventDigest(event.id)}`,
    // La référence MSG-… ne contient jamais de @ : de quoi retrouver la personne.
    entityRef:
      messageRef ?? (ref !== null && MESSAGE_REFERENCE.test(ref) ? ref : null),
    details: { code, type: event.type, via },
  };
}

/**
 * Une désinscription ou une plainte dont l'événement ne s'inscrit pas (mal
 * formé, ou refusé par la base) : sa part « opposition » seule ; si rien ne
 * peut être exclu, ou si la base la refuse aussi, alerte urgente.
 */
async function keepOpposition(
  db: RobotDb,
  event: SequencerEvent,
  deps: { via: MessageEventChannel; pepper: Buffer },
  code: string
): Promise<void> {
  let kept: { targeted: boolean; messageRef: string | null } = {
    targeted: false,
    messageRef: null,
  };
  let failure = code;
  try {
    kept = await withDeadlockRetry(() => applyOpposition(db, event, deps));
  } catch (error) {
    const refused = refusalCode(error);
    // Une base injoignable remonte : l'événement sera livré ou relevé de nouveau.
    if (refused === null) throw error;
    logError(`[Robot] sequencer opposition refused (${refused})`, error);
    failure = refused;
  }
  if (kept.targeted && failure === code) {
    console.warn(
      `[Robot] sequencer event skipped (${code}): opposition recorded without the event`
    );
    return;
  }
  await raiseAlert(
    db,
    lostOpposition(event, kept.messageRef, failure, deps.via)
  );
}

/** La part « opposition » seule (sans la ligne d'événement ni les statuts), en un lot. */
async function applyOpposition(
  db: RobotDb,
  event: SequencerEvent,
  deps: { via: MessageEventChannel; pepper: Buffer }
): Promise<{ targeted: boolean; messageRef: string | null }> {
  const ref = usableRef(event.ref);
  const [message] =
    ref === null
      ? []
      : rowsOf<MessageRow>(
          await db.execute(sql`
            SELECT id, reference, contact_id FROM prospection.prosp_messages
            WHERE reference = ${ref} OR sequencer_lead_ref = ${ref}
            ORDER BY id LIMIT 1`)
        );
  const part = oppositionPart(
    db,
    {
      type: event.type as OppositionType,
      email: event.email,
      contactId: message ? Number(message.contact_id) : null,
      messageRef: message?.reference ?? null,
      eventId: event.id,
    },
    deps,
    sql`TRUE`
  );
  if (part.targeted)
    await db.batch([
      ...part.statements,
      ...part.journals.map(entry => db.execute(entry)),
    ] as unknown as Parameters<typeof db.batch>[0]);
  return { targeted: part.targeted, messageRef: message?.reference ?? null };
}

/**
 * Les requêtes de la part « opposition » d'une désinscription ou d'une
 * plainte, sous la condition `fresh` : l'empreinte de l'adresse donnée et
 * celle du contact du message (si le séquenceur rend une variante de
 * l'adresse poussée, les deux sont exclues), l'effacement des contacts
 * couverts, l'alerte d'une plainte ; les lignes de journal à poser en fin de
 * lot. `targeted` : une adresse au moins a pu être visée.
 */
function oppositionPart(
  db: RobotDb,
  input: {
    type: OppositionType;
    email: string | undefined;
    contactId: number | null;
    messageRef: string | null;
    eventId: unknown;
  },
  deps: { via: MessageEventChannel; pepper: Buffer },
  fresh: SQL
): {
  statements: Array<ReturnType<RobotDb["execute"]>>;
  journals: SQL[];
  targeted: boolean;
} {
  const statements: Array<ReturnType<RobotDb["execute"]>> = [];
  const journals: SQL[] = [];
  const reason = input.type === "unsubscribed" ? "unsubscribe" : "complaint";
  let email: string | null = null;
  if (typeof input.email === "string")
    try {
      email = fingerprint(deps.pepper, "email", normalizeEmail(input.email));
    } catch {
      email = null;
    }
  const sources: SQL[] = [];
  if (email !== null) sources.push(sql`SELECT ${email}::text AS value`);
  if (input.contactId !== null)
    sources.push(
      sql`SELECT email_fingerprint::text AS value FROM prospection.prosp_contacts WHERE id = ${input.contactId}`
    );
  if (sources.length > 0) {
    const targets = sql`SELECT DISTINCT t.value FROM (${sql.join(sources, sql` UNION ALL `)}) t
      WHERE t.value IS NOT NULL`;
    statements.push(
      db.execute(sql`
        INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin, source_ref)
        SELECT prospection.new_reference('OPP-'), 'email', f.value, ${reason}, 'sequencer', ${input.messageRef}
        FROM (${targets}) f
        WHERE ${fresh}
        ON CONFLICT (scope, fingerprint) DO NOTHING`)
    );
    statements.push(
      db.execute(sql`
        SELECT prospection.erase_contact(c.id, ${reason}, ${ACTOR}, NULL)
        FROM prospection.prosp_contacts c
        WHERE c.status <> 'erased' AND ${fresh}
          AND (c.email_fingerprint IN (${targets})${input.contactId !== null ? sql` OR c.id = ${input.contactId}` : sql``})
        ORDER BY c.id`)
    );
    // Les exclusions créées par cette transaction-ci (l'effacement a déjà
    // retiré l'empreinte du contact) ; journal en fin de lot.
    journals.push(
      auditSelect(
        {
          actorRef: ACTOR,
          action: "opposition_recorded",
          metadata: { origin: "sequencer", reason, scope: "email" },
        },
        sql`FROM prospection.prosp_suppressions s
          WHERE s.origin = 'sequencer' AND s.xmin = pg_current_xact_id()::xid AND s.created_at = now()
            AND ${fresh}`
      )
    );
  }
  if (input.type === "complained")
    statements.push(
      raiseAlertQuery(db, {
        kind: "complaint",
        // Jamais l'identifiant de l'événement lui-même : il peut contenir une @ ou dépasser la colonne.
        dedupeKey: `complaint:${input.messageRef ?? `evt:${eventDigest(input.eventId)}`}`,
        entityRef: input.messageRef,
        details: { via: deps.via },
      })
    );
  return { statements, journals, targeted: sources.length > 0 };
}

async function applyOne(
  db: RobotDb,
  event: SequencerEvent,
  deps: { via: MessageEventChannel; pepper: Buffer }
) {
  const [message] = rowsOf<MessageRow>(
    await db.execute(sql`
      SELECT id, reference, contact_id FROM prospection.prosp_messages
      WHERE reference = ${event.ref} OR sequencer_lead_ref = ${event.ref}
      ORDER BY id LIMIT 1`)
  );
  const messageId = message ? Number(message.id) : null;
  const contactId = message ? Number(message.contact_id) : null;
  const occurred = at(event.occurredAt);
  // Inscrit par cette transaction-ci : le même événement livré deux fois à la fois ne s'applique qu'une.
  const fresh = sql`EXISTS (SELECT 1 FROM prospection.prosp_message_events fe
    WHERE fe.provider_event_id = ${event.id} AND fe.xmin = pg_current_xact_id()::xid)`;
  const statements: Array<ReturnType<RobotDb["execute"]>> = [];
  const push = (statement: SQL) => statements.push(db.execute(statement));
  /** Les lignes de journal, posées en fin de lot (elles verrouillent la tête de la chaîne). */
  const journals: SQL[] = [];
  push(sql`INSERT INTO prospection.prosp_message_events (provider_event_id, message_id, event_type, occurred_at, via)
      VALUES (${event.id}, ${messageId}, ${event.type}, ${occurred}, ${deps.via})
      ON CONFLICT (provider_event_id) DO NOTHING`);

  if (messageId !== null && contactId !== null) {
    if (IMPLIES_SENT.has(event.type)) {
      push(sql`
        UPDATE prospection.prosp_messages m SET
          status = CASE WHEN m.status = 'pushed' THEN 'sent' ELSE m.status END,
          sent_at = coalesce(m.sent_at, ${occurred}),
          followups_seen = greatest(m.followups_seen, (
            SELECT count(*) - 1 FROM prospection.prosp_message_events e
            WHERE e.message_id = m.id AND e.event_type = 'sent'
              AND e.provider_event_id NOT LIKE ${`${SILENCE_EVENT_PREFIX}%`})),
          replied_at = CASE WHEN ${event.type} = 'replied' THEN coalesce(m.replied_at, ${occurred}) ELSE m.replied_at END,
          bounced_at = CASE WHEN ${event.type} = 'bounced' THEN coalesce(m.bounced_at, ${occurred}) ELSE m.bounced_at END,
          unsubscribed_at = CASE WHEN ${event.type} = 'unsubscribed'
            THEN coalesce(m.unsubscribed_at, ${occurred}) ELSE m.unsubscribed_at END
        WHERE m.id = ${messageId} AND m.status IN ('pushed', 'sent', 'cancelled', 'failed') AND ${fresh}`);
      push(sql`
        UPDATE prospection.prosp_contacts SET status = 'in_sequence'
        WHERE id = ${contactId} AND status = 'new' AND ${fresh}`);
      // Le premier message porte l'information de l'article 14 (son pied) : la personne est informée, une fois.
      push(sql`
        UPDATE prospection.prosp_contacts SET info_notice_sent_at = least(${occurred}, now())
        WHERE id = ${contactId} AND kind = 'person' AND status <> 'erased'
          AND info_notice_sent_at IS NULL AND ${fresh}`);
    }
    if (event.type === "failed")
      push(sql`
        UPDATE prospection.prosp_messages SET status = 'failed', failure_code = 'sequencer_failed'
        WHERE id = ${messageId} AND status = 'pushed' AND ${fresh}`);
    if (event.type === "stopped")
      push(sql`
        WITH cancelled AS (
          UPDATE prospection.prosp_messages SET status = 'cancelled'
          WHERE id = ${messageId} AND status = 'pushed' AND ${fresh}
          RETURNING reference)
        ${journal("message_cancelled", { cause: "sequencer_stopped", via: deps.via }, sql`FROM cancelled`, sql`cancelled.reference`)}`);
    if (event.type === "replied") {
      // Jamais dans le futur, jamais en arrière (contacts_guard).
      const inbound = sql`least(${occurred}, now())`;
      push(sql`
        UPDATE prospection.prosp_contacts SET
          status = CASE WHEN status IN ('new', 'in_sequence') THEN 'replied' ELSE status END,
          last_inbound_at = greatest(coalesce(last_inbound_at, ${inbound}), ${inbound})
        WHERE id = ${contactId} AND status <> 'erased' AND ${fresh}`);
      statements.push(
        raiseAlertQuery(db, {
          kind: "reply_received",
          dedupeKey: `reply_received:${message!.reference}`,
          entityRef: message!.reference,
          details: { via: deps.via },
        })
      );
      // Une seule conversation par établissement : les autres contacts encore actifs le signalent,
      // et leurs brouillons ou messages approuvés (pas encore transmis) sont annulés.
      const others = sql`FROM prospection.prosp_messages o
        WHERE o.establishment_id = (SELECT establishment_id FROM prospection.prosp_messages WHERE id = ${messageId})
          AND o.contact_id <> ${contactId}`;
      statements.push(
        raiseAlertQuery(db, {
          kind: "other_contact_active",
          dedupeKey: `other_contact_active:${message!.reference}`,
          entityRef: message!.reference,
          details: { via: deps.via },
          when: sql`${fresh} AND EXISTS (SELECT 1 ${others}
            AND o.status IN ('draft', 'approved', 'queued', 'pushed', 'sent'))`,
        })
      );
      push(sql`
        WITH cancelled AS (
          UPDATE prospection.prosp_messages SET status = 'cancelled'
          WHERE id IN (SELECT o.id ${others} AND o.status IN ('draft', 'approved')) AND ${fresh}
          RETURNING reference)
        ${journal("message_cancelled", { cause: "other_contact_replied", via: deps.via }, sql`FROM cancelled`, sql`cancelled.reference`)}`);
    }
    if (event.type === "bounced")
      push(sql`
        UPDATE prospection.prosp_contacts SET email_status = 'bounced',
          status = CASE WHEN status IN ('new', 'in_sequence') THEN 'bounced' ELSE status END
        WHERE id = ${contactId} AND status NOT IN ('erased') AND ${fresh}`);
  }

  if (isOpposition(event.type)) {
    const part = oppositionPart(
      db,
      {
        type: event.type,
        email: event.email,
        contactId,
        messageRef: message?.reference ?? null,
        eventId: event.id,
      },
      deps,
      fresh
    );
    statements.push(...part.statements);
    journals.push(...part.journals);
    // Ni adresse lisible ni message retrouvé : rien ne peut être exclu.
    if (!part.targeted)
      statements.push(
        raiseAlertQuery(
          db,
          lostOpposition(
            event,
            message?.reference ?? null,
            "opposition_unmatched",
            deps.via
          )
        )
      );
  }

  for (const entry of journals) push(entry);
  push(
    journal(
      "message_event",
      { type: event.type, via: deps.via, matched: messageId !== null },
      sql`WHERE ${fresh}`,
      sql`${message?.reference ?? null}`
    )
  );
  await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);
}
