import { sql, type SQL } from "drizzle-orm";
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  AUDIT_METADATA_MAX_BYTES,
  AUDIT_OVERRIDE_REASON_MAX_CHARS,
  type AuditAction,
  type AuditEntityType,
} from "../../../shared/prospection/constants";
import { databaseError, rowsOf, type RobotDb } from "./client";

/**
 * Le journal (design § 5.5.2, § 6.7) : ajout seul, chaîné par la base
 * (audit_chain). Le robot n'écrit que les colonnes que 0007 lui accorde ;
 * le numéro, la date et les empreintes sont posés par le déclencheur.
 * Contenu : des références et des comptes, jamais une adresse ; la seule
 * phrase admise est `metadata.reason` (200 caractères au plus).
 *
 * Règle : une insertion au journal est la dernière requête de son lot
 * (`db.batch([..., auditInsert(db, entry)])`), car elle verrouille la tête de
 * la chaîne jusqu'à la fin de la transaction.
 */

export type AuditMetadata = Readonly<
  Record<string, string | number | boolean | null>
>;

export type AuditEntry = {
  /** Une session du robot n'écrit que robot ou system (audit_chain le vérifie). */
  actorKind: "robot" | "system";
  actorRef: string;
  action: AuditAction;
  entityType?: AuditEntityType | null;
  entityRef?: string | null;
  ruleVersion?: string | null;
  metadata?: AuditMetadata;
  /** Une condition SQL : la ligne n'est écrite que si elle tient au moment du lot. */
  when?: SQL;
};

const ACTOR_REF = /^[a-z0-9_:.-]{1,160}$/;
const ENTITY_REF = /^[A-Za-z0-9_.:-]{1,40}$/;
const RULE_VERSION = /^[A-Za-z0-9_.:-]{1,40}$/;

/** Pourquoi une ligne serait refusée, ou null. */
export function auditEntryProblem(entry: AuditEntry): string | null {
  if (!AUDIT_ACTIONS.includes(entry.action)) return "action";
  if (!ACTOR_REF.test(entry.actorRef)) return "actor_ref";
  if (
    entry.entityType != null &&
    !AUDIT_ENTITY_TYPES.includes(entry.entityType)
  )
    return "entity_type";
  if (entry.entityRef != null && !ENTITY_REF.test(entry.entityRef))
    return "entity_ref";
  if (entry.ruleVersion != null && !RULE_VERSION.test(entry.ruleVersion))
    return "rule_version";
  const metadata = JSON.stringify(entry.metadata ?? {});
  if (metadata.includes("@")) return "metadata_address";
  if (Buffer.byteLength(metadata, "utf8") > AUDIT_METADATA_MAX_BYTES)
    return "metadata_size";
  const reason = entry.metadata?.reason;
  if (
    reason !== undefined &&
    (typeof reason !== "string" ||
      reason.length > AUDIT_OVERRIDE_REASON_MAX_CHARS)
  )
    return "metadata_reason";
  return null;
}

/**
 * L'insertion, non envoyée : à attendre seule ou à placer en dernier dans un
 * `db.batch`. Une ligne invalide lève `audit_refused:<raison>` sans rien envoyer.
 * Avec `when`, la ligne n'est écrite que si la condition tient dans le lot.
 */
export function auditInsert(db: RobotDb, entry: AuditEntry) {
  const problem = auditEntryProblem(entry);
  if (problem) throw new Error(`audit_refused:${problem}`);
  const metadata = JSON.stringify(entry.metadata ?? {});
  if (entry.when)
    return db.execute(sql`
      INSERT INTO prospection.prosp_audit_logs
        (actor_kind, actor_ref, action, entity_type, entity_ref, rule_version, metadata)
      SELECT ${entry.actorKind}, ${entry.actorRef}, ${entry.action},
        ${entry.entityType ?? null}, ${entry.entityRef ?? null}, ${entry.ruleVersion ?? null},
        ${metadata}::jsonb
      WHERE ${entry.when}`);
  return db.execute(sql`
    INSERT INTO prospection.prosp_audit_logs
      (actor_kind, actor_ref, action, entity_type, entity_ref, rule_version, metadata)
    VALUES (${entry.actorKind}, ${entry.actorRef}, ${entry.action},
      ${entry.entityType ?? null}, ${entry.entityRef ?? null}, ${entry.ruleVersion ?? null},
      ${metadata}::jsonb)`);
}

/** Une ligne seule ; un interblocage sur la tête de la chaîne (40P01) est retenté une fois. */
export async function appendAudit(
  db: RobotDb,
  entry: AuditEntry
): Promise<void> {
  try {
    await auditInsert(db, entry);
  } catch (error) {
    if (databaseError(error)?.code !== "40P01") throw error;
    await auditInsert(db, entry);
  }
}

/** null quand la chaîne est intacte ; sinon le premier numéro faux, ou -1 quand la tête ne suit pas. */
export async function verifyAuditChain(db: RobotDb): Promise<number | null> {
  const [row] = rowsOf<{ broken: string | number | null }>(
    await db.execute(sql`SELECT prospection.verify_audit_chain() AS broken`)
  );
  return row?.broken == null ? null : Number(row.broken);
}
