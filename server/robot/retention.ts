import { sql } from "drizzle-orm";
import { DOCUMENT_TEXT_MAX_DAYS } from "../../shared/prospection/constants";
import { mutationRowCount } from "../dbMutation";
import { raiseAlert } from "./db/alerts";
import { appendAudit } from "./db/audit";
import { rowsOf, type RobotDb } from "./db/client";

/**
 * Les effacements et purges de la passe quotidienne (design § 3.4, § 7.8,
 * décision 17 point 8), jamais retenus par l'arrêt général :
 *  - jour 28 : une personne qui n'a pas reçu l'information dans le délai
 *    est effacée par erase_contact('day28'), que la base revérifie
 *    (personne, non informée, échéance passée, aucun message en file ou
 *    poussé), avec l'empreinte gardée dans la liste d'exclusion quand le
 *    réglage day28_writes_suppression le demande ; une personne dont un
 *    message est en file ou poussé est laissée (alerte
 *    pushed_not_sent_at_deadline) ; journal purge_day28 avec la requête de
 *    contrôle et son résultat (0 attendu) ;
 *  - conservation : un contact au-delà de sa date de conservation est
 *    effacé (erase_contact('retention')), par lots dans un budget de
 *    temps, un refus n'arrêtant pas les autres, journal purge_contacts ;
 *  - pages : le texte d'une page lue est purgé à son échéance (90 jours au
 *    plus), la ligne du journal de lecture restant ; journal purge_pages avec
 *    la requête de contrôle et son résultat (0 attendu) ;
 *  - ménage : tâches finies et recherches de droits traitées de plus de
 *    30 jours ; alerte contacts_near_deadline pour les personnes à informer
 *    sous 3 jours ;
 *  - faits : un fait extrait ou confirmé il y a plus de 12 mois devient
 *    « outdated » (EX-M4-05) : il ne sert plus à un message sans être
 *    revérifié, journal facts_outdated ;
 *  - dépenses d'IA : une réservation restée ouverte plus de 15 minutes
 *    (instance coupée pendant l'appel) devient « expired », toujours comptée
 *    à son montant réservé (design § 6.4).
 */

export const DAY28_BATCH = 200;
export const DAY28_BUDGET_MS = 20_000;
const DAILY_ACTOR = "robot:daily";
/** La requête de contrôle du jour 28, nommée au journal (jamais son résultat détaillé). */
export const DAY28_CONTROL_QUERY =
  "uninformed_persons_due_without_live_message";
const CLEANUP_DAYS = 30;

const dueCondition = sql`c.kind = 'person' AND c.status <> 'erased' AND c.info_notice_sent_at IS NULL
  AND c.info_deadline_at <= now()`;
const liveMessage = sql`EXISTS (SELECT 1 FROM prospection.prosp_messages m
  WHERE m.contact_id = c.id AND m.status IN ('queued', 'pushed'))`;

export type Day28Result = {
  erased: number;
  skippedPushed: number;
  failed: number;
  controlResult: number;
  complete: boolean;
};

export async function eraseUninformedContacts(
  db: RobotDb,
  options: { now?: () => number; budgetMs?: number; batch?: number } = {}
): Promise<Day28Result> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? DAY28_BUDGET_MS);
  const [settings] = rowsOf<{ day28_writes_suppression: boolean }>(
    await db.execute(sql`
      SELECT day28_writes_suppression FROM prospection.prosp_settings WHERE id = 1`)
  );
  const suppression =
    settings?.day28_writes_suppression === false ? null : "day28_erasure";
  const result: Day28Result = {
    erased: 0,
    skippedPushed: 0,
    failed: 0,
    controlResult: 0,
    complete: true,
  };
  const skipped = new Set<number>();
  for (;;) {
    if (now() > deadline) {
      result.complete = false;
      break;
    }
    const due = rowsOf<{
      id: number | string;
      reference: string;
      live: boolean;
    }>(
      await db.execute(sql`
        SELECT c.id, c.reference, ${liveMessage} AS live
        FROM prospection.prosp_contacts c
        WHERE ${dueCondition}
          ${
            skipped.size > 0
              ? sql`AND c.id NOT IN (${sql.join(
                  [...skipped].map(id => sql`${id}`),
                  sql`, `
                )})`
              : sql``
          }
        ORDER BY c.info_deadline_at, c.id
        LIMIT ${options.batch ?? DAY28_BATCH}`)
    );
    if (due.length === 0) break;
    for (const contact of due) {
      const id = Number(contact.id);
      if (now() > deadline) {
        result.complete = false;
        break;
      }
      if (contact.live) {
        // Un message en file ou poussé : le séquenceur peut encore l'envoyer ; l'effacer ici perdrait le lien.
        skipped.add(id);
        result.skippedPushed += 1;
        await raiseAlert(db, {
          kind: "pushed_not_sent_at_deadline",
          dedupeKey: `pushed_not_sent_at_deadline:${contact.reference}`,
          entityRef: contact.reference,
        });
        continue;
      }
      try {
        await db.execute(
          sql`SELECT prospection.erase_contact(${id}, 'day28', ${DAILY_ACTOR}, ${suppression}) AS erased`
        );
        result.erased += 1;
      } catch (error) {
        // La base a refusé (message poussé entre-temps, contact informé) : laissé pour le prochain passage.
        console.warn(
          `[Robot] day28 ${contact.reference} refused`,
          error instanceof Error ? error.message : ""
        );
        skipped.add(id);
        result.failed += 1;
      }
    }
    if (!result.complete) break;
  }
  const [control] = rowsOf<{ count: number | string }>(
    await db.execute(sql`
      SELECT count(*) AS count FROM prospection.prosp_contacts c
      WHERE ${dueCondition} AND NOT ${liveMessage}`)
  );
  result.controlResult = Number(control?.count ?? 0);
  if (result.controlResult > 0)
    await raiseAlert(db, {
      kind: "day28_incomplete",
      dedupeKey: `day28_incomplete:${new Date(now()).toISOString().slice(0, 10)}`,
      details: { remaining: result.controlResult },
    });
  await appendAudit(db, {
    actorKind: "robot",
    actorRef: DAILY_ACTOR,
    action: "purge_day28",
    entityType: "contact",
    metadata: {
      rows: result.erased,
      skipped_pushed: result.skippedPushed,
      failed: result.failed,
      control_query: DAY28_CONTROL_QUERY,
      control_result: result.controlResult,
      complete: result.complete && result.controlResult === 0,
      suppression: suppression !== null,
    },
  });
  return result;
}

export type RetentionPurgeResult = {
  erased: number;
  failed: number;
  complete: boolean;
};

/**
 * Les contacts au-delà de leur date de conservation (trois ans après la
 * collecte ou le dernier message reçu), par lots de 200 dans le même
 * budget de temps que le jour 28. Un effacement refusé est compté et
 * laissé pour le passage suivant, sans retenir les autres ; la ligne de
 * journal purge_contacts est toujours écrite.
 */
export async function purgeExpiredContacts(
  db: RobotDb,
  options: { now?: () => number; budgetMs?: number; batch?: number } = {}
): Promise<RetentionPurgeResult> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? DAY28_BUDGET_MS);
  const result: RetentionPurgeResult = { erased: 0, failed: 0, complete: true };
  const skipped = new Set<number>();
  for (;;) {
    if (now() > deadline) {
      result.complete = false;
      break;
    }
    const expired = rowsOf<{ id: number | string; reference: string }>(
      await db.execute(sql`
        SELECT id, reference FROM prospection.prosp_contacts
        WHERE status <> 'erased' AND retention_until < now()
          ${
            skipped.size > 0
              ? sql`AND id NOT IN (${sql.join(
                  [...skipped].map(id => sql`${id}`),
                  sql`, `
                )})`
              : sql``
          }
        ORDER BY retention_until, id LIMIT ${options.batch ?? DAY28_BATCH}`)
    );
    if (expired.length === 0) break;
    for (const contact of expired) {
      if (now() > deadline) {
        result.complete = false;
        break;
      }
      const id = Number(contact.id);
      try {
        await db.execute(
          sql`SELECT prospection.erase_contact(${id}, 'retention', ${DAILY_ACTOR}, NULL)`
        );
        result.erased += 1;
      } catch (error) {
        console.warn(
          `[Robot] retention ${contact.reference} refused`,
          error instanceof Error ? error.message : ""
        );
        skipped.add(id);
        result.failed += 1;
      }
    }
    if (!result.complete) break;
  }
  await appendAudit(db, {
    actorKind: "robot",
    actorRef: DAILY_ACTOR,
    action: "purge_contacts",
    entityType: "contact",
    metadata: {
      rows: result.erased,
      failed: result.failed,
      complete: result.complete && result.failed === 0,
    },
  });
  return result;
}

/** La requête de contrôle des pages, nommée au journal : textes gardés au-delà de leur échéance ou de 90 jours. */
export const PAGES_CONTROL_QUERY = "page_texts_past_deadline_or_90_days";

// Un jour de marge : la purge passe une fois par jour, et un texte dû avant la prochaine passe part
// dès celle-ci, si bien qu'aucun texte ne dépasse 90 jours.
const pageTextDue = sql`text IS NOT NULL AND (text_purge_at <= now() + interval '1 day'
  OR fetched_at <= now() - make_interval(days => ${DOCUMENT_TEXT_MAX_DAYS}) + interval '1 day')`;

/**
 * Le texte des pages lues, purgé à son échéance (90 jours au plus, EX-M3-03),
 * avec un jour d'avance pour qu'aucun texte n'attende la passe suivante :
 * seul le texte part ; la ligne reste, journal durable de la lecture (URL,
 * date, empreinte, décision, issue) et source des preuves qui la citent.
 * La requête de contrôle doit rendre 0 (journal purge_pages).
 */
export async function purgePages(db: RobotDb): Promise<number> {
  const purged = mutationRowCount(
    await db.execute(sql`
      UPDATE prospection.prosp_documents SET text = NULL, text_purged_at = now()
      WHERE ${pageTextDue}`)
  );
  const [control] = rowsOf<{ count: number | string }>(
    await db.execute(sql`
      SELECT count(*) AS count FROM prospection.prosp_documents WHERE ${pageTextDue}`)
  );
  const controlResult = Number(control?.count ?? 0);
  await appendAudit(db, {
    actorKind: "robot",
    actorRef: DAILY_ACTOR,
    action: "purge_pages",
    entityType: "document",
    metadata: {
      rows: purged,
      control_query: PAGES_CONTROL_QUERY,
      control_result: controlResult,
      complete: controlResult === 0,
    },
  });
  return purged;
}

/** Le ménage : tâches finies et recherches de droits traitées depuis plus de 30 jours. */
export async function cleanupJobs(
  db: RobotDb
): Promise<{ jobs: number; rightsLookups: number }> {
  const jobs = mutationRowCount(
    await db.execute(sql`
      DELETE FROM prospection.prosp_jobs
      WHERE status = 'done' AND finished_at < now() - make_interval(days => ${CLEANUP_DAYS})`)
  );
  const rightsLookups = mutationRowCount(
    await db.execute(sql`
      DELETE FROM prospection.prosp_rights_lookups
      WHERE processed_at IS NOT NULL AND processed_at < now() - make_interval(days => ${CLEANUP_DAYS})`)
  );
  return { jobs, rightsLookups };
}

/** L'alerte des personnes à informer sous 3 jours (une par jour) ; rend leur nombre. */
export async function alertContactsNearDeadline(
  db: RobotDb,
  now: () => number = Date.now
): Promise<number> {
  const [row] = rowsOf<{ count: number | string }>(
    await db.execute(sql`
      SELECT count(*) AS count FROM prospection.prosp_contacts c
      WHERE c.kind = 'person' AND c.status <> 'erased' AND c.info_notice_sent_at IS NULL
        AND c.info_deadline_at > now() AND c.info_deadline_at <= now() + interval '3 days'`)
  );
  const count = Number(row?.count ?? 0);
  if (count > 0)
    await raiseAlert(db, {
      kind: "contacts_near_deadline",
      dedupeKey: `contacts_near_deadline:${new Date(now()).toISOString().slice(0, 10)}`,
      details: { count },
    });
  return count;
}

/** Un fait vu ou confirmé il y a plus de ce nombre de mois est à revérifier (EX-M4-05). */
export const FACT_FRESHNESS_MONTHS = 12;

/** Les faits de plus de 12 mois deviennent « outdated » ; journal facts_outdated quand il y en a. */
export async function outdateFacts(db: RobotDb): Promise<number> {
  const [row] = rowsOf<{ count: number | string }>(
    await db.execute(sql`
      WITH outdated AS (
        UPDATE prospection.prosp_evidence SET status = 'outdated'
        WHERE status IN ('extracted', 'confirmed')
          AND coalesce(confirmed_at, captured_at) < now() - make_interval(months => ${FACT_FRESHNESS_MONTHS})
        RETURNING id),
      journal AS (
        INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, metadata)
        SELECT 'robot', ${DAILY_ACTOR}, 'facts_outdated', 'evidence',
          jsonb_build_object('rows', count(*), 'months', ${FACT_FRESHNESS_MONTHS}::int)
        FROM outdated HAVING count(*) > 0
        RETURNING 1)
      SELECT (SELECT count(*) FROM outdated) AS count`)
  );
  return Number(row?.count ?? 0);
}

/** Les réservations d'IA restées ouvertes après 15 minutes : expirées, toujours comptées. */
export async function expireAiReservations(db: RobotDb): Promise<number> {
  return mutationRowCount(
    await db.execute(sql`
      UPDATE prospection.prosp_ai_calls SET status = 'expired', completed_at = now()
      WHERE status = 'reserved' AND expires_at < now()`)
  );
}
