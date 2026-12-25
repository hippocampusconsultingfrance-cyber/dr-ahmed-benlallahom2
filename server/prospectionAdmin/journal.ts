import { TRPCError } from "@trpc/server";
import { and, asc, desc, gt, lte, sql, type SQL } from "drizzle-orm";
import { prospAuditLogs } from "../../drizzle/prospectionSchema";
import { csvSafeRow } from "../../shared/csvSafe";
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  AUDIT_METADATA_MAX_BYTES,
  AUDIT_OVERRIDE_REASON_MAX_CHARS,
  REFERENCE_RANDOM_LENGTH,
  type AuditAction,
  type AuditEntityType,
  type ReferencePrefix,
} from "../../shared/prospection/constants";
import { databaseRefusalLabel } from "../../shared/prospection/labels";
import { secureReference } from "../_core/secureReference";
import { getDb } from "../db";
import { verifyJournalChain } from "./status";

/**
 * Le socle des procédures « Prospection » de l'administration (design
 * § 8.1) : la base du site, les refus de la base de prospection en
 * français, les lignes du journal chaîné écrites par une session du site
 * (actor_kind « admin », jamais une adresse) et l'export du journal.
 *
 * Chaque écriture de l'administration part dans un seul lot avec sa ligne
 * de journal, placée en dernier (la ligne d'audit termine son lot).
 */

export type ProspectionDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** Le message d'un schéma prospection absent (migrations 0006 et 0007 non passées). */
export const PROSPECTION_NOT_INSTALLED_MESSAGE =
  "Le module de prospection n'est pas installé sur cette base (migrations 0006 et 0007).";

/** L'erreur de PostgreSQL derrière une erreur de requête : code SQLSTATE et message. */
export function prospectionDatabaseError(
  error: unknown
): { code: string; message: string } | null {
  for (
    let current: unknown = error, depth = 0;
    current && typeof current === "object" && depth < 5;
    depth += 1
  ) {
    const { code, message } = current as { code?: unknown; message?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code))
      return { code, message: typeof message === "string" ? message : "" };
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** Un code de refus levé par un déclencheur (`lift_refused:reason`) : jamais une valeur. */
const REFUSAL_CODE = /^[a-z0-9_]+(:[a-z0-9_.-]+)*$/;

/**
 * Une erreur de la base de prospection rendue à l'administration : schéma
 * absent, refus d'un déclencheur (libellé français de
 * shared/prospection/labels.ts), droit manquant. Les autres erreurs
 * (contraintes, panne) suivent le chemin commun de tRPC.
 */
export function prospectionFailure(error: unknown): unknown {
  if (error instanceof TRPCError) return error;
  const database = prospectionDatabaseError(error);
  if (database?.code === "42P01")
    return new TRPCError({
      code: "PRECONDITION_FAILED",
      message: PROSPECTION_NOT_INSTALLED_MESSAGE,
    });
  if (database?.code === "P0001" && REFUSAL_CODE.test(database.message))
    return new TRPCError({
      code: "BAD_REQUEST",
      message: databaseRefusalLabel(database.message),
    });
  if (database?.code === "42501")
    return new TRPCError({
      code: "FORBIDDEN",
      message: "Droits insuffisants sur la base de prospection.",
    });
  return error;
}

/** La base du site, ou une erreur claire quand elle manque. */
export async function requireProspectionDb(): Promise<ProspectionDb> {
  const db = await getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Base de données indisponible.",
    });
  return db;
}

/** Exécute une procédure sur la base du site ; les refus de la base reviennent en français. */
export async function withProspection<T>(
  run: (db: ProspectionDb) => Promise<T>
): Promise<T> {
  const db = await requireProspectionDb();
  try {
    return await run(db);
  } catch (error) {
    throw prospectionFailure(error);
  }
}

/** Une référence publique tirée comme celles de la base (RGT-…, IMP-…). */
export function prospectionReference(prefix: ReferencePrefix): string {
  return secureReference(prefix, REFERENCE_RANDOM_LENGTH);
}

/**
 * L'auteur d'une ligne de journal écrite depuis l'administration : son
 * identifiant de connexion, réduit aux caractères permis (jamais une
 * adresse, jamais « robot » ni « system » en tête), comme lift_stop et
 * close_country l'écrivent.
 */
export function adminActorRef(openId: string): string {
  const ref = openId.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120) || "admin";
  return /^(robot|system)(:|$)/i.test(ref) ? `admin:${ref}`.slice(0, 120) : ref;
}

export type AdminAuditMetadata = Readonly<
  Record<string, string | number | boolean | null>
>;

export type AdminAuditEntry = {
  openId: string;
  action: AuditAction;
  entityType?: AuditEntityType | null;
  entityRef?: string | null;
  ruleVersion?: string | null;
  metadata?: AdminAuditMetadata;
  /**
   * Une condition SQL : la ligne n'est écrite que si elle tient, au moment
   * où le lot l'exécute (un changement fait par ce lot-ci, par exemple).
   */
  when?: SQL;
};

const ENTITY_REF = /^[A-Za-z0-9_.:-]{1,40}$/;

/**
 * La ligne de journal d'une action de l'administration, à placer en
 * dernier dans le lot de l'action. La session du site n'a le droit
 * d'insérer que ces sept colonnes : le déclencheur audit_chain calcule le
 * reste (rang, empreintes) et refuse une action du robot.
 */
export function adminAuditInsert(db: ProspectionDb, entry: AdminAuditEntry) {
  if (!AUDIT_ACTIONS.includes(entry.action))
    throw new Error("audit_refused:action");
  if (
    entry.entityType != null &&
    !AUDIT_ENTITY_TYPES.includes(entry.entityType)
  )
    throw new Error("audit_refused:entity_type");
  if (entry.entityRef != null && !ENTITY_REF.test(entry.entityRef))
    throw new Error("audit_refused:entity_ref");
  const metadata = JSON.stringify(entry.metadata ?? {});
  // ＠ (pleine chasse) et ﹫ (petite forme) deviennent « @ » une fois repliés (NFKC).
  if (metadata.normalize("NFKC").includes("@"))
    throw new Error("audit_refused:metadata_address");
  if (Buffer.byteLength(metadata, "utf8") > AUDIT_METADATA_MAX_BYTES)
    throw new Error("audit_refused:metadata_size");
  const reason = entry.metadata?.reason;
  if (
    reason !== undefined &&
    (typeof reason !== "string" ||
      reason.length > AUDIT_OVERRIDE_REASON_MAX_CHARS)
  )
    throw new Error("audit_refused:metadata_reason");
  if (entry.when)
    return db.execute(sql`
      INSERT INTO "prospection"."prosp_audit_logs"
        ("actor_kind", "actor_ref", "action", "entity_type", "entity_ref", "rule_version", "metadata")
      SELECT 'admin', ${adminActorRef(entry.openId)}, ${entry.action}, ${entry.entityType ?? null},
        ${entry.entityRef ?? null}, ${entry.ruleVersion ?? null}, ${metadata}::jsonb
      WHERE ${entry.when}`);
  return db.execute(sql`
    INSERT INTO "prospection"."prosp_audit_logs"
      ("actor_kind", "actor_ref", "action", "entity_type", "entity_ref", "rule_version", "metadata")
    VALUES ('admin', ${adminActorRef(entry.openId)}, ${entry.action}, ${entry.entityType ?? null},
      ${entry.entityRef ?? null}, ${entry.ruleVersion ?? null}, ${metadata})`);
}

/** Vrai pour une ligne de la table changée par la transaction en cours (condition d'une ligne de journal). */
export function changedByThisBatch(table: string, id: number): SQL {
  if (!/^prosp_[a-z_]+$/.test(table)) throw new Error("table_refused");
  return sql`EXISTS (SELECT 1 FROM ${sql.raw(`"prospection"."${table}"`)} t
    WHERE t.id = ${id} AND t.xmin = pg_current_xact_id()::xid)`;
}

/**
 * Un motif écrit par le propriétaire, gardé au journal : 200 caractères au
 * plus, aucune adresse. Le texte est d'abord replié (NFKC) : une adresse
 * écrite avec ＠ ou ﹫ est retirée comme une autre.
 */
export function journalReason(reason: string): string {
  return reason
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\S*@\S*/g, "[adresse retirée]")
    .slice(0, AUDIT_OVERRIDE_REASON_MAX_CHARS);
}

/**
 * Lignes exportées au plus par fichier : la réponse du site reste loin de
 * la limite d'une fonction (quelques Mo). Au-delà, l'export est partiel,
 * le dit, et donne le rang à partir duquel exporter la suite.
 */
export const JOURNAL_EXPORT_MAX_ROWS = 5_000;

const JOURNAL_COLUMNS = [
  "rang",
  "date",
  "acteur",
  "auteur",
  "action",
  "objet",
  "référence",
  "version de règle",
  "détails",
  "empreinte précédente",
  "empreinte",
];

const isoText = (value: unknown) =>
  value instanceof Date ? value.toISOString() : String(value ?? "");

/**
 * L'export du journal (CSV, cellules neutralisées pour un tableur), du
 * rang `fromSeq` exclu jusqu'à la tête de la chaîne, lue à part (la
 * dernière ligne écrite au moment de l'export), 5 000 lignes au plus.
 * La dernière ligne du fichier donne toujours cette tête réelle, avec le
 * résultat de la vérification de toute la chaîne par la base ; un export
 * partiel le dit sur la ligne d'avant, avec le rang de la suite. L'export
 * lui-même entre au journal (journal_exported), après la lecture.
 */
export async function exportJournal(
  db: ProspectionDb,
  input: { openId: string; fromSeq?: number; now?: Date }
): Promise<{
  filename: string;
  content: string;
  rows: number;
  head: string | null;
  headSeq: number | null;
  brokenAt: number | null;
  nextFromSeq: number | null;
}> {
  const fromSeq = Math.max(0, Math.floor(input.fromSeq ?? 0));
  const [last] = await db
    .select({
      chainSeq: prospAuditLogs.chainSeq,
      rowHash: prospAuditLogs.rowHash,
    })
    .from(prospAuditLogs)
    .orderBy(desc(prospAuditLogs.chainSeq))
    .limit(1);
  const headSeq = last ? Number(last.chainSeq) : null;
  const head = last?.rowHash ?? null;
  const rows =
    headSeq === null
      ? []
      : await db
          .select({
            chainSeq: prospAuditLogs.chainSeq,
            createdAt: prospAuditLogs.createdAt,
            actorKind: prospAuditLogs.actorKind,
            actorRef: prospAuditLogs.actorRef,
            action: prospAuditLogs.action,
            entityType: prospAuditLogs.entityType,
            entityRef: prospAuditLogs.entityRef,
            ruleVersion: prospAuditLogs.ruleVersion,
            metadata: prospAuditLogs.metadata,
            prevHash: prospAuditLogs.prevHash,
            rowHash: prospAuditLogs.rowHash,
          })
          .from(prospAuditLogs)
          .where(
            and(
              gt(prospAuditLogs.chainSeq, fromSeq),
              lte(prospAuditLogs.chainSeq, headSeq)
            )
          )
          .orderBy(asc(prospAuditLogs.chainSeq))
          .limit(JOURNAL_EXPORT_MAX_ROWS);
  const brokenAt = await verifyJournalChain(db);
  const lastExported = rows.length > 0 ? Number(rows.at(-1)!.chainSeq) : null;
  const nextFromSeq =
    headSeq !== null && lastExported !== null && lastExported < headSeq
      ? lastExported
      : null;
  const lines = [
    csvSafeRow(JOURNAL_COLUMNS),
    ...rows.map(row =>
      csvSafeRow([
        row.chainSeq,
        isoText(row.createdAt),
        row.actorKind,
        row.actorRef,
        row.action,
        row.entityType,
        row.entityRef,
        row.ruleVersion,
        typeof row.metadata === "string"
          ? row.metadata
          : JSON.stringify(row.metadata ?? {}),
        row.prevHash,
        row.rowHash,
      ])
    ),
    ...(nextFromSeq !== null || fromSeq > 0
      ? [
          csvSafeRow([
            "export partiel",
            rows.length > 0
              ? `rangs ${rows[0]!.chainSeq} à ${lastExported} sur ${headSeq}`
              : `aucune ligne après le rang ${fromSeq} (tête au rang ${headSeq ?? 0})`,
            nextFromSeq !== null
              ? `suite : exporter après le rang ${nextFromSeq}`
              : "dernière partie",
          ]),
        ]
      : []),
    csvSafeRow([
      "tête de chaîne",
      head ?? "",
      brokenAt === null
        ? "chaîne intacte"
        : `chaîne rompue au rang ${brokenAt}`,
    ]),
  ];
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  await adminAuditInsert(db, {
    openId: input.openId,
    action: "journal_exported",
    entityType: "journal",
    metadata: {
      rows: rows.length,
      from: fromSeq,
      head: head ? head.slice(0, 16) : null,
      head_seq: headSeq,
      intact: brokenAt === null,
      complete: nextFromSeq === null,
    },
  });
  const part = nextFromSeq !== null || fromSeq > 0 ? `-apres-${fromSeq}` : "";
  return {
    filename: `journal-prospection-${day}${part}.csv`,
    content: `${lines.join("\r\n")}\r\n`,
    rows: rows.length,
    head,
    headSeq,
    brokenAt,
    nextFromSeq,
  };
}
