import { sql } from "drizzle-orm";
import { appointments, medicalQuestions } from "../../drizzle/schema";
import { prospSuppressionInbox } from "../../drizzle/prospectionSchema";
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
 * Adresse patient : présente dans les questions santé ou les rendez-vous,
 * quel qu'en soit l'état (design § 7.5.3). Pour les chemins qui n'ont pas
 * déjà lu ces tables (demande RGPD, message de contact).
 */
export async function isPatientAddress(db: Database, email: string) {
  const normalized = email.trim().toLowerCase();
  const [question] = await db
    .select({ id: medicalQuestions.id })
    .from(medicalQuestions)
    .where(sql`lower(${medicalQuestions.email}) = ${normalized}`)
    .limit(1);
  if (question) return true;
  const [booking] = await db
    .select({ id: appointments.id })
    .from(appointments)
    .where(sql`lower(${appointments.customerEmail}) = ${normalized}`)
    .limit(1);
  return Boolean(booking);
}
