import {
  and,
  desc,
  eq,
  inArray,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { appointments, medicalQuestions } from "../../drizzle/schema";
import {
  prospAuditLogs,
  prospSuppressionInbox,
  prospSuppressions,
} from "../../drizzle/prospectionSchema";
import {
  SEALED_ADDRESS_MAX_LENGTH,
  SEALED_ADDRESS_PATTERN,
  type HandoffOrigin,
  type HandoffReason,
  type SuppressionScope,
} from "../../shared/prospection/constants";
import {
  normalizeDomain,
  normalizeEmail,
} from "../../shared/prospection/normalize";
import { isPublicWebmailDomain } from "../../shared/prospection/webmailDomains";
import type { getDb } from "../db";
import {
  EXCLUSION_HANDOFF_PUBLIC_KEY,
  HandoffError,
  sealForRobot,
} from "../exclusionHandoff";

/**
 * Transmission scellée d'une opposition du site au robot de prospection
 * (design § 7.5.2 et § 7.5.3, OD-3, OD-24). Le site n'écrit jamais une
 * adresse en clair dans le schéma prospection : il la scelle pour le robot
 * (server/exclusionHandoff.ts) et l'ajoute à la boîte de dépôt
 * prosp_suppression_inbox, dans le même lot que son propre changement
 * (effacement RGPD, demande RGPD, message de contact), tout ou rien. Seul le
 * robot, qui a la clé privée et le poivre, l'ouvre, en prend l'empreinte et
 * l'inscrit dans la liste d'exclusion.
 *
 * Une seule règle patient, pour tous les chemins automatiques : une adresse
 * connue par une question santé ou un rendez-vous (quel qu'en soit l'état)
 * n'est jamais transmise d'office ; aucune donnée patient, ni le fait
 * qu'une adresse est celle d'un patient, n'entre dans le schéma prospection.
 * Les messages de contact et les demandes RGPD ne bloquent pas.
 *
 * Seuls les modules du site listés dans handOffCallSites.test.ts appellent
 * prospectionHandOffInsert.
 */

type Database = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/**
 * Ce que l'effacement RGPD a fait de la transmission, quand l'adresse est
 * le contact d'au moins une mission employeur :
 *  - `queued` : ligne scellée ajoutée dans le lot de l'effacement ;
 *  - `patient_address_manual` : adresse aussi connue comme patient, rien
 *    n'est transmis (PATIENT_ADDRESS_NOTICE) ;
 *  - `schema_missing` : le schéma prospection n'est pas installé, l'effacement
 *    est fait sans transmission ;
 *  - `not_configured` : aucune clé publique inscrite dans le code, rien à
 *    sceller (aucune transmission) ;
 *  - `not_applicable` : une adresse que le robot refuserait (partie locale
 *    de plus de 64 caractères, plus de 254 au total…) : aucun prospect ne
 *    peut la porter, rien n'est transmis.
 */
export type ProspectionHandOff =
  | "queued"
  | "patient_address_manual"
  | "schema_missing"
  | "not_configured"
  | "not_applicable";

/** Le texte que l'écran montre pour `patient_address_manual` (design § 7.5.2). */
export const PATIENT_ADDRESS_NOTICE =
  "Adresse aussi connue comme patient (consultation ou question santé) : aucune transmission automatique. Si la personne s'oppose aussi à la prospection, inscrivez-la depuis l'onglet Prospection en confirmant qu'il s'agit de son adresse professionnelle.";

/** Le message journalisé quand la boîte de dépôt n'existe pas (schéma non installé). */
export const PROSPECTION_SCHEMA_MISSING_LOG =
  "[Prospection] schéma absent : transmission ignorée";

const SEALED = new RegExp(SEALED_ADDRESS_PATTERN);
/** prosp_suppression_inbox.source_ref (CHECK) : G…, C…, BRIEF…. */
const SOURCE_REF = /^[A-Za-z0-9-]{1,40}$/;
const REQUESTED_BY_MAX_CHARS = 160;

/** Une référence du site utilisable comme source_ref, ou null. */
export function handOffSourceRef(reference: string | null | undefined) {
  return reference && SOURCE_REF.test(reference) ? reference : null;
}

/**
 * La forme qu'aura la valeur chez le robot (shared/prospection/normalize,
 * la même que les imports et les contacts), ou null quand il la refuserait :
 * une adresse ou un domaine mal formé, ou un domaine de messagerie publique.
 * Aucun prospect ne peut porter une telle valeur ; la sceller laisserait
 * une ligne que le robot ne pourrait jamais inscrire.
 */
export function handOffValue(
  scope: SuppressionScope,
  value: string
): string | null {
  try {
    if (scope === "email") return normalizeEmail(value);
    const domain = normalizeDomain(value);
    return isPublicWebmailDomain(domain) ? null : domain;
  } catch {
    return null;
  }
}

/**
 * Scelle une valeur pour le robot, sous sa forme normalisée, avec la clé
 * publique inscrite (ou celle donnée par un test), ou null quand il n'y en
 * a pas ou que le robot refuserait la valeur (handOffValue) : jamais
 * d'erreur, car la configuration du robot ne doit jamais bloquer un
 * effacement RGPD.
 */
export function sealForHandOff(
  scope: SuppressionScope,
  value: string,
  publicKeyX: string | null = EXCLUSION_HANDOFF_PUBLIC_KEY
): string | null {
  if (publicKeyX === null) return null;
  const normalized = handOffValue(scope, value);
  if (normalized === null) return null;
  try {
    return sealForRobot({ scope, value: normalized }, publicKeyX);
  } catch (error) {
    console.error(
      "[Prospection] transmission non scellée",
      error instanceof HandoffError ? error.code : "UnknownError"
    );
    return null;
  }
}

/**
 * L'insertion (non envoyée) d'une ligne scellée dans la boîte de dépôt du
 * robot, à placer dans le lot de l'action du site qui la motive. Sans
 * RETURNING : le site ne relit jamais une adresse scellée (il n'a pas le
 * droit de lire cette colonne).
 */
export function prospectionHandOffInsert(
  db: Database,
  row: {
    sealed: string;
    scope: SuppressionScope;
    reason: HandoffReason;
    origin: HandoffOrigin;
    sourceRef: string | null;
    requestedBy: string;
  }
) {
  if (row.sealed.length > SEALED_ADDRESS_MAX_LENGTH || !SEALED.test(row.sealed))
    throw new HandoffError("handoff_sealed_invalid");
  if (row.sourceRef !== null && !SOURCE_REF.test(row.sourceRef))
    throw new Error("prospection_handoff_source_ref_invalid");
  return db.insert(prospSuppressionInbox).values({
    sealedAddress: row.sealed,
    scope: row.scope,
    reason: row.reason,
    origin: row.origin,
    sourceRef: row.sourceRef,
    requestedBy: row.requestedBy.slice(0, REQUESTED_BY_MAX_CHARS),
  });
}

/**
 * La forme qu'a une adresse chez le robot (handOffValue), ou à défaut sa
 * forme en minuscules : celle sous laquelle deux écritures d'une même
 * adresse se comparent.
 */
function comparableEmail(value: string): string {
  return handOffValue("email", value) ?? value.trim().toLowerCase();
}

/** Les lignes dont l'adresse peut avoir cette partie locale (filtre large, vérifié ensuite par comparableEmail). */
function sameLocalPart(column: SQLWrapper, email: string): SQL {
  const at = email.lastIndexOf("@");
  const local = at > 0 ? email.slice(0, at) : email;
  const pattern = `${local.replace(/[\\%_]/g, character => `\\${character}`)}@%`;
  return sql`(lower(${column}) = ${email} OR lower(${column}) LIKE ${pattern}
    OR lower(normalize(${column}, NFKC)) LIKE ${pattern})`;
}

/** Le nombre d'adresses cherchées par lecture (patientAddresses). */
const PATIENT_LOOKUP_CHUNK = 100;

/**
 * Parmi ces adresses, celles connues comme patient : présentes dans les
 * questions santé ou les rendez-vous, quel qu'en soit l'état (design
 * § 7.5.3). La comparaison se fait sur la forme que le robot recevrait
 * (pleine chasse repliée, point final du domaine retiré, nom de domaine
 * international en punycode…), de part et d'autre : une autre écriture de
 * l'adresse d'un patient reste celle d'un patient. Deux lectures par lot de
 * 100 adresses. Rend les adresses telles qu'elles ont été données.
 */
export async function patientAddresses(
  db: Database,
  emails: readonly string[]
): Promise<Set<string>> {
  const wanted = [...new Set(emails.map(comparableEmail))];
  const found = new Set<string>();
  for (let start = 0; start < wanted.length; start += PATIENT_LOOKUP_CHUNK) {
    const chunk = wanted.slice(start, start + PATIENT_LOOKUP_CHUNK);
    const questions = await db
      .select({ email: medicalQuestions.email })
      .from(medicalQuestions)
      .where(
        or(...chunk.map(email => sameLocalPart(medicalQuestions.email, email)))
      );
    const bookings = await db
      .select({ email: appointments.customerEmail })
      .from(appointments)
      .where(
        or(
          ...chunk.map(email =>
            sameLocalPart(appointments.customerEmail, email)
          )
        )
      );
    for (const row of [...questions, ...bookings])
      found.add(comparableEmail(row.email));
  }
  return new Set(emails.filter(email => found.has(comparableEmail(email))));
}

/**
 * Adresse patient (patientAddresses), pour les chemins qui n'ont pas déjà
 * lu ces tables (demande RGPD, message de contact, ajout manuel,
 * effacement au titre des droits, import contrôlé).
 */
export async function isPatientAddress(db: Database, email: string) {
  return (await patientAddresses(db, [email])).size > 0;
}

/**
 * Les lignes de journal qui nomment une référence du site transmise au
 * robot (entity_ref = G…, C…), écrites dans le lot de la transmission. Le
 * journal ne s'efface pas : la trace reste quand le robot a supprimé la
 * ligne de dépôt sans rien inscrire (adresse déjà dans la liste
 * d'exclusion, dont l'inscription garde sa propre référence).
 */
export const HANDED_OFF_AUDIT_ACTIONS = [
  "opposition_handed_off",
  "opposition_override",
  "rights_erasure_requested",
] as const;

/**
 * Une référence du site (G…, C…) déjà transmise : une ligne de la boîte de
 * dépôt, une exclusion inscrite par le robot depuis une telle ligne, ou la
 * ligne de journal de la transmission (design § 7.5.4, « Déjà transmise »).
 */
export async function isHandedOff(db: Database, sourceRef: string) {
  const [pending] = await db
    .select({ id: prospSuppressionInbox.id })
    .from(prospSuppressionInbox)
    .where(eq(prospSuppressionInbox.sourceRef, sourceRef))
    .limit(1);
  if (pending) return true;
  const [recorded] = await db
    .select({ id: prospSuppressions.id })
    .from(prospSuppressions)
    .where(eq(prospSuppressions.sourceRef, sourceRef))
    .limit(1);
  if (recorded) return true;
  const [journaled] = await db
    .select({ id: prospAuditLogs.id })
    .from(prospAuditLogs)
    .where(
      and(
        inArray(prospAuditLogs.action, HANDED_OFF_AUDIT_ACTIONS),
        eq(prospAuditLogs.entityRef, sourceRef)
      )
    )
    .limit(1);
  return Boolean(journaled);
}

/**
 * La condition SQL « cette référence du site a été transmise », pour les
 * listes et les comptes : trois sous-requêtes sans corrélation (calculées
 * une fois chacune), sans valeur nulle (un NOT IN sur une liste qui en
 * contient une ne serait jamais vrai).
 */
export function handedOffCondition(sourceRef: SQLWrapper) {
  const inbox = prospSuppressionInbox.sourceRef;
  const suppression = prospSuppressions.sourceRef;
  const journal = prospAuditLogs.entityRef;
  return sql`(${sourceRef} IN (SELECT ${inbox} FROM ${prospSuppressionInbox} WHERE ${inbox} IS NOT NULL)
    OR ${sourceRef} IN (SELECT ${suppression} FROM ${prospSuppressions} WHERE ${suppression} IS NOT NULL)
    OR ${sourceRef} IN (SELECT ${journal} FROM ${prospAuditLogs}
      WHERE ${journal} IS NOT NULL AND ${prospAuditLogs.action} IN (${sql.join(
        HANDED_OFF_AUDIT_ACTIONS.map(action => sql`${action}`),
        sql`, `
      )})))`;
}

/**
 * Les oppositions transmises que le robot n'a pas encore toutes menées à
 * leur terme (inscription, puis transmission au séquenceur) : leur nombre
 * et la date de la plus ancienne (résumé quotidien, panneau d'attention).
 */
export function pendingHandOffsQuery(db: Database) {
  return db.execute(sql`
    SELECT count(*)::int AS pending, min(created_at) AS oldest
    FROM prospection.prosp_suppression_inbox WHERE status <> 'forwarded'`);
}

/** Les dernières transmissions, sans l'adresse scellée (que le site n'a pas le droit de lire). */
export function recentHandOffs(db: Database, limit: number) {
  return db
    .select({
      id: prospSuppressionInbox.id,
      scope: prospSuppressionInbox.scope,
      reason: prospSuppressionInbox.reason,
      origin: prospSuppressionInbox.origin,
      sourceRef: prospSuppressionInbox.sourceRef,
      status: prospSuppressionInbox.status,
      createdAt: prospSuppressionInbox.createdAt,
      forwardedAt: prospSuppressionInbox.forwardedAt,
      lastForwardError: prospSuppressionInbox.lastForwardError,
    })
    .from(prospSuppressionInbox)
    .orderBy(desc(prospSuppressionInbox.id))
    .limit(limit);
}
