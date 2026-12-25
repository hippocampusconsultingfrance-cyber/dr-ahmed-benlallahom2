import { sql, type SQL } from "drizzle-orm";
import {
  COMPLIANCE_COUNTERS,
  SENDABLE_B2B_EMAIL_REGIMES,
  STOPPING_COMPLIANCE_COUNTERS,
  type ComplianceCounter,
} from "../../shared/prospection/constants";
import { auditInsert } from "./db/audit";
import { rowsOf, type RobotDb } from "./db/client";
import { triggerStop } from "./db/guard";

/**
 * Les compteurs quotidiens de conformité (design § 7.9 ; passe quotidienne,
 * sans condition de porte) : des requêtes en lecture seule, sous le rôle du
 * robot, qui recomptent ce que les déclencheurs de la base devaient
 * empêcher. Un compteur d'envoi non nul révèle donc aussi un déclencheur
 * désactivé (design § 5.4) :
 *  - sent_without_matching_approval : message poussé ou envoyé sans
 *    approbation du même texte et du même destinataire ; l'empreinte du
 *    texte est recalculée ici (la colonne body_sha256 n'est tenue à jour que
 *    par le déclencheur que ce compteur surveille). Un message dont le
 *    contact ou le contenu est effacé (désinscription, plainte, effacement)
 *    reste compté, avec ce qui en reste : une approbation de ce message à
 *    son empreinte gardée (la règle du marqueur la garde, et une
 *    approbation ne change jamais) ;
 *  - sent_to_suppressed : envoi dont l'adresse, le domaine ou celui de
 *    l'établissement étaient exclus quand la base l'a laissé partir ;
 *  - sent_to_blocked_country : transmis alors que la règle du pays n'était
 *    pas envoyable (fermée, régime non permis, ou version remplacée quand
 *    la base l'a laissé partir) ;
 *  - uninformed_over_one_month : personne non effacée et non informée
 *    30 jours après sa collecte ;
 *  - kept_past_retention : contact non effacé au-delà de sa conservation
 *    (plus un jour).
 * « Quand la base l'a laissé partir » : la mise en file (queued_at, où
 * send_allowed décide), et non le marquage « pushed », qui peut venir
 * jusqu'à 15 minutes plus tard (reprise d'un message resté en file) ; une
 * exclusion ou une fermeture arrivée entre les deux n'est pas un envoi
 * fautif (elle est transmise au séquenceur). Sans aucune date (déclencheur
 * désactivé), toute exclusion compte.
 *
 * Les cinq vont dans prosp_status.compliance et dans la ligne de journal
 * compliance_check, chaque jour, sur tout l'historique. Les trois premiers
 * arrêtent le robot (trigger_stop('system', 'compliance_counter:<nom>'))
 * une fois par message en cause : tous les messages nouvellement comptés
 * dans une passe lèvent ensemble, en une requête, l'alerte urgente
 * compliance_counter (clé compliance_counter:<nom>:MSG-…), qui les marque
 * comme signalés, après un seul arrêt. Un incident traité (procédure
 * « Envoi erroné ») reste compté dans l'historique sans arrêter de nouveau
 * le robot une fois l'arrêt levé, quel que soit le nombre de ses
 * messages ; un nouveau message en cause l'arrête de nouveau.
 */

export type ComplianceCounts = Record<ComplianceCounter, number>;
type StoppingCounter = (typeof STOPPING_COMPLIANCE_COUNTERS)[number];

const SENDABLE = sql.join(
  SENDABLE_B2B_EMAIL_REGIMES.map(regime => sql`${regime}`),
  sql`, `
);

/** Le moment où la base a laissé partir le message (send_allowed, à la mise en file). */
const ALLOWED_AT = sql`coalesce(least(m.queued_at, m.pushed_at), 'infinity'::timestamptz)`;
const SENT = sql`(m.pushed_at IS NOT NULL OR m.status IN ('pushed', 'sent'))`;

/** Les messages en cause de chaque compteur d'envoi : FROM … WHERE …, alias m. */
const OFFENDING: Readonly<Record<StoppingCounter, SQL>> = {
  sent_without_matching_approval: sql`
    FROM prospection.prosp_messages m
    JOIN prospection.prosp_contacts c ON c.id = m.contact_id
    WHERE ${SENT}
      AND NOT EXISTS (
        SELECT 1 FROM prospection.prosp_message_approvals a
        WHERE a.message_id = m.id AND a.body_sha256 = m.body_sha256
          AND (m.content_erased_at IS NOT NULL OR c.status = 'erased'
            OR (a.body_sha256 = encode(sha256(convert_to(m.subject || E'\\n' || m.body, 'UTF8')), 'hex')
                AND a.recipient_fingerprint = c.email_fingerprint)))`,
  sent_to_suppressed: sql`
    FROM prospection.prosp_messages m
    JOIN prospection.prosp_contacts c ON c.id = m.contact_id
    JOIN prospection.prosp_establishments e ON e.id = m.establishment_id
    LEFT JOIN prospection.prosp_message_approvals a ON a.message_id = m.id
    WHERE ${SENT}
      AND EXISTS (
        SELECT 1 FROM prospection.prosp_suppressions s
        WHERE s.created_at < ${ALLOWED_AT}
          AND ((s.scope = 'email' AND s.fingerprint IN (c.email_fingerprint, a.recipient_fingerprint))
            OR (s.scope = 'domain' AND s.fingerprint IN (c.domain_fingerprint, e.domain_fingerprint))))`,
  sent_to_blocked_country: sql`
    FROM prospection.prosp_messages m
    JOIN prospection.prosp_country_rules r ON r.id = m.country_rule_id
    WHERE ${SENT}
      AND (r.status <> 'active' OR r.b2b_email_regime NOT IN (${SENDABLE})
        OR EXISTS (SELECT 1 FROM prospection.prosp_country_rules n
                   WHERE n.jurisdiction = r.jurisdiction AND n.version > r.version
                     AND n.created_at < ${ALLOWED_AT}))`,
};

export async function complianceCounters(
  db: RobotDb
): Promise<ComplianceCounts> {
  const count = (name: StoppingCounter) =>
    sql`(SELECT count(DISTINCT m.id) ${OFFENDING[name]})`;
  const [row] = rowsOf<Record<ComplianceCounter, number | string>>(
    await db.execute(sql`
      SELECT
        ${count("sent_without_matching_approval")} AS sent_without_matching_approval,
        ${count("sent_to_suppressed")} AS sent_to_suppressed,
        ${count("sent_to_blocked_country")} AS sent_to_blocked_country,
        (SELECT count(*) FROM prospection.prosp_contacts
         WHERE kind = 'person' AND status <> 'erased' AND info_notice_sent_at IS NULL
           AND collected_at < now() - interval '30 days'
        ) AS uninformed_over_one_month,
        (SELECT count(*) FROM prospection.prosp_contacts
         WHERE status <> 'erased' AND retention_until + interval '1 day' < now()
        ) AS kept_past_retention`)
  );
  const counts = {} as ComplianceCounts;
  for (const name of COMPLIANCE_COUNTERS)
    counts[name] = Number(row?.[name] ?? 0);
  return counts;
}

const alertKey = (name: StoppingCounter, reference: string) =>
  `compliance_counter:${name}:${reference}`;

/** Les messages en cause de ce compteur qui n'ont pas encore été signalés (aucune alerte, même close). */
const unreported = (name: StoppingCounter) => sql`
  SELECT DISTINCT m.id, m.reference ${OFFENDING[name]}
    AND NOT EXISTS (SELECT 1 FROM prospection.prosp_alerts al
                    WHERE al.dedupe_key = ${alertKey(name, "")} || m.reference)`;

/**
 * Compte, écrit l'état et le journal ; un message nouvellement compté par
 * un compteur d'envoi arrête le robot (d'abord), puis lève son alerte
 * (ensuite : l'alerte le marque signalé, jamais sans l'arrêt).
 */
export async function runComplianceChecks(
  db: RobotDb
): Promise<ComplianceCounts> {
  const counts = await complianceCounters(db);
  await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_status
      SET compliance = ${JSON.stringify({ ...counts, checked_at: new Date().toISOString() })}::jsonb
      WHERE id = 1`),
    auditInsert(db, {
      actorKind: "robot",
      actorRef: "robot:compliance",
      action: "compliance_check",
      entityType: "journal",
      metadata: counts,
    }),
  ]);
  for (const name of STOPPING_COMPLIANCE_COUNTERS) {
    if (counts[name] === 0) continue;
    const [fresh] = rowsOf<{ count: number | string }>(
      await db.execute(
        sql`SELECT count(*) AS count FROM (${unreported(name)}) fresh`
      )
    );
    const newly = Number(fresh?.count ?? 0);
    if (newly === 0) continue;
    await triggerStop(db, {
      actorKind: "system",
      actorRef: `compliance_counter:${name}`,
      reason: `Contrôle de conformité « ${name} » : ${newly} message(s) nouvellement en cause (${counts[name]} au total), le robot est arrêté`,
    });
    // Tous ensemble, après l'arrêt : un incident ne réarrête pas le robot aux passes suivantes.
    await db.execute(sql`
      INSERT INTO prospection.prosp_alerts (reference, kind, severity, dedupe_key, entity_ref, details)
      SELECT prospection.new_reference('ALR-'), 'compliance_counter', 'urgent',
        ${alertKey(name, "")} || fresh.reference, fresh.reference,
        jsonb_build_object('counter', ${name}::text, 'count', ${counts[name]}::int)
      FROM (${unreported(name)}) fresh
      ON CONFLICT (dedupe_key) WHERE resolved_at IS NULL DO NOTHING`);
  }
  return counts;
}
