import { createHash } from "node:crypto";
import { domainToUnicode } from "node:url";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ilike, inArray, isNotNull, or, sql } from "drizzle-orm";
import {
  prospImportFiles,
  prospSources,
} from "../../drizzle/prospectionSchema";
import {
  IMPORT_CSV_MAX_BYTES,
  type ImportKind,
} from "../../shared/prospection/constants";
import {
  CONTACTS_CSV_SPEC,
  DATA_CSV_SPECS,
  dataFileRefusal,
  EXCLUSION_BACKUP_CSV_SPEC,
  OPPOSITIONS_CSV_SPEC,
  oppositionScopeOf,
  readCsv,
} from "../../shared/prospection/csv";
import {
  importRefusalLabel,
  importRobotAbsentMessage,
  PATIENT_REFUSAL_PREFIX,
} from "../../shared/prospection/labels";
import { patientAddresses } from "./handoff";
import {
  adminActorRef,
  adminAuditInsert,
  changedByThisBatch,
  journalReason,
  prospectionReference,
  type ProspectionDb,
} from "./journal";
import { requireOwnerOverride, type OwnerOverride } from "./oppositions";
import { readRobotState } from "./robotMarks";

/**
 * « Importer un fichier CSV contrôlé » (design § 7.4, § 7.5.4) : le fichier
 * est contrôlé ici dans son ensemble (600 Ko au plus, en-tête, colonne de la
 * source pour les établissements et les contacts, source connue et
 * vérifiée, aucun nom de source évoquant des candidats, règle patient),
 * puis déposé dans prosp_import_files avec sa ligne de journal ; le robot
 * le contrôle de nouveau, ligne par ligne, et en efface le texte une fois
 * traité.
 *
 * Règle patient (design § 7.5.3, OD-24), que le robot ne peut pas
 * appliquer (il ne lit aucune table du site) : une adresse connue comme
 * patient n'entre jamais comme contact ; dans un fichier d'oppositions,
 * elle n'entre que par le propriétaire, qui confirme qu'il s'agit
 * d'adresses professionnelles avec un motif d'au moins 20 caractères
 * (journal opposition_override portant la référence du fichier).
 *
 * Un fichier d'établissements, de contacts ou d'oppositions n'est déposé
 * que si le robot est en service (robotPresence « alive ») : sinon il ne
 * serait pas traité, et ses données (noms, adresses de contacts ou de
 * personnes opposées) resteraient en clair dans prosp_import_files. La
 * sauvegarde des exclusions (empreintes et domaines) reste acceptée. Un
 * fichier encore « déposé » s'annule (cancelImport) : texte effacé.
 */

export const IMPORT_TOO_LARGE_MESSAGE =
  "Fichier trop volumineux (600 Ko au plus) : découpez-le";

/** Les numéros de ligne montrés dans un refus, au plus. */
const PATIENT_LINES_SHOWN = 10;

const linesLabel = (lines: readonly number[]) =>
  lines.length > PATIENT_LINES_SHOWN
    ? `${lines.slice(0, PATIENT_LINES_SHOWN).join(", ")}… (${lines.length} au total)`
    : lines.join(", ");

export const patientContactsMessage = (lines: readonly number[]) =>
  `Ligne(s) ${linesLabel(lines)} : adresse aussi connue comme patient (consultation ou question santé). Une adresse de patient n'est jamais importée comme contact : retirez ces lignes du fichier.`;

export const patientOppositionsMessage = (lines: readonly number[]) =>
  `${PATIENT_REFUSAL_PREFIX} (consultation ou question santé), ligne(s) ${linesLabel(lines)} : seul le propriétaire peut déposer ce fichier, en confirmant qu'il s'agit d'adresses professionnelles, avec un motif d'au moins 20 caractères. Sinon, retirez ces lignes du fichier.`;

/**
 * Les lignes d'un fichier d'oppositions (portée adresse) ou de contacts
 * dont l'adresse est connue comme patient (patientAddresses). Les autres
 * fichiers ne portent aucune adresse (domaines, empreintes).
 */
async function patientLines(
  db: ProspectionDb,
  kind: ImportKind,
  csvText: string
): Promise<number[]> {
  const rows: Array<{ line: number; email: string }> = [];
  if (kind === "oppositions") {
    const read = readCsv(csvText, OPPOSITIONS_CSV_SPEC);
    if (read.ok)
      for (const row of read.rows) {
        const address = row.cells.address;
        if (
          address !== undefined &&
          oppositionScopeOf(row.cells.scope, address) === "email"
        )
          rows.push({ line: row.line, email: address });
      }
  } else if (kind === "contacts") {
    const read = readCsv(csvText, CONTACTS_CSV_SPEC);
    if (read.ok)
      for (const row of read.rows)
        if (row.cells.email !== undefined)
          rows.push({ line: row.line, email: row.cells.email });
  }
  if (rows.length === 0) return [];
  const patients = await patientAddresses(
    db,
    rows.map(row => row.email)
  );
  return rows.filter(row => patients.has(row.email)).map(row => row.line);
}

export async function uploadImport(
  db: ProspectionDb,
  input: {
    openId: string;
    isOwner?: boolean;
    kind: ImportKind;
    sourceReference?: string | null;
    csvText: string;
    override?: OwnerOverride;
  }
) {
  const bytes = Buffer.byteLength(input.csvText, "utf8");
  if (bytes > IMPORT_CSV_MAX_BYTES)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: IMPORT_TOO_LARGE_MESSAGE,
    });
  const refuse = (code: string): never => {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: importRefusalLabel(code),
    });
  };
  // L'en-tête d'abord : une colonne manquante se voit sans lire la base.
  const header = readCsv(
    input.csvText,
    input.kind === "oppositions"
      ? OPPOSITIONS_CSV_SPEC
      : input.kind === "exclusion_backup"
        ? EXCLUSION_BACKUP_CSV_SPEC
        : DATA_CSV_SPECS[input.kind]
  );
  if (!header.ok) refuse(header.code);
  if (input.kind !== "exclusion_backup") {
    const robot = await readRobotState(db);
    if (robot.presence !== "alive")
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: importRobotAbsentMessage(robot.presence, robot.since),
      });
  }
  let source: {
    id: number;
    reference: string;
    name: string;
    termsOk: boolean;
    publicLabel: string | null;
  } | null = null;
  if (input.kind !== "exclusion_backup") {
    if (!input.sourceReference) refuse("source_unknown");
    [source = null] = await db
      .select({
        id: prospSources.id,
        reference: prospSources.reference,
        name: prospSources.name,
        termsOk: prospSources.termsOk,
        publicLabel: prospSources.publicLabel,
      })
      .from(prospSources)
      .where(eq(prospSources.reference, input.sourceReference!))
      .limit(1);
    if (!source) refuse("source_unknown");
    if (input.kind === "establishments" || input.kind === "contacts") {
      const refusal = dataFileRefusal(input.csvText, input.kind, source);
      if (refusal) refuse(refusal);
    }
  }
  const patients = await patientLines(db, input.kind, input.csvText);
  if (patients.length > 0 && input.kind === "contacts")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: patientContactsMessage(patients),
    });
  if (patients.length > 0 && input.override === undefined)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: patientOppositionsMessage(patients),
    });
  const override =
    patients.length > 0
      ? requireOwnerOverride(input.isOwner === true, input.override)
      : undefined;
  const fileSha256 = createHash("sha256")
    .update(input.csvText, "utf8")
    .digest("hex");
  const [existing] = await db
    .select({
      reference: prospImportFiles.reference,
      status: prospImportFiles.status,
    })
    .from(prospImportFiles)
    .where(
      and(
        eq(prospImportFiles.kind, input.kind),
        eq(prospImportFiles.fileSha256, fileSha256)
      )
    )
    .limit(1);
  if (existing)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        existing.status === "refused"
          ? `Ce fichier a déjà été envoyé (${existing.reference}) et refusé. Un fichier identique ne peut pas être déposé de nouveau : modifiez-le d'abord (une ligne vide ajoutée à la fin suffit).`
          : `Ce fichier a déjà été envoyé (${existing.reference}).`,
    });
  const reference = prospectionReference("IMP-");
  await db.batch([
    db.insert(prospImportFiles).values({
      reference,
      kind: input.kind,
      sourceId: source?.id ?? null,
      fileSha256,
      csvText: input.csvText,
      uploadedBy: `admin:${adminActorRef(input.openId)}`,
    }),
    ...(override
      ? [
          adminAuditInsert(db, {
            openId: input.openId,
            action: "opposition_override",
            entityType: "import",
            entityRef: reference,
            metadata: {
              origin: "import",
              rows: patients.length,
              reason: journalReason(override.reason),
            },
          }),
        ]
      : []),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "import_uploaded",
      entityType: "import",
      entityRef: reference,
      metadata: { kind: input.kind, bytes, source: source?.reference ?? null },
    }),
  ]);
  return { reference };
}

/** Un dépôt qui n'attend plus le robot : rien à annuler. */
export const IMPORT_NOT_CANCELLABLE_MESSAGE =
  "Ce dépôt n'attend plus : déjà traité, en cours de traitement ou annulé. Rien n'a été changé.";

/** Le code inscrit dans refusal_summary d'un dépôt annulé (libellé dans IMPORT_REFUSAL_LABELS). */
export const IMPORT_CANCELLED_CODE = "import_cancelled";

/**
 * « Annuler le dépôt » d'un fichier encore « déposé » (le robot ne l'a pas
 * pris) : refusé, texte effacé, comptes à zéro, en une instruction qui ne
 * touche le fichier que s'il est toujours « déposé ». La ligne de journal
 * import_refused n'est écrite que si ce lot-ci l'a changé : deux
 * annulations simultanées, ou une annulation pendant que le robot le
 * prend, n'en laissent qu'une, ou aucune.
 */
export async function cancelImport(
  db: ProspectionDb,
  input: { openId: string; reference: string }
) {
  const [file] = await db
    .select({
      id: prospImportFiles.id,
      kind: prospImportFiles.kind,
      status: prospImportFiles.status,
    })
    .from(prospImportFiles)
    .where(eq(prospImportFiles.reference, input.reference))
    .limit(1);
  if (!file)
    throw new TRPCError({ code: "NOT_FOUND", message: "Fichier introuvable." });
  const notCancellable = () =>
    new TRPCError({
      code: "CONFLICT",
      message: IMPORT_NOT_CANCELLABLE_MESSAGE,
    });
  if (file.status !== "uploaded") throw notCancellable();
  const [updated] = await db.batch([
    db
      .update(prospImportFiles)
      .set({
        status: "refused",
        csvText: null,
        rowCount: 0,
        acceptedCount: 0,
        refusedCount: 0,
        refusalSummary: { [IMPORT_CANCELLED_CODE]: 1 },
        processedAt: sql`now()`,
      })
      .where(
        and(
          eq(prospImportFiles.reference, input.reference),
          eq(prospImportFiles.status, "uploaded")
        )
      )
      .returning({ id: prospImportFiles.id }),
    adminAuditInsert(db, {
      openId: input.openId,
      action: "import_refused",
      entityType: "import",
      entityRef: input.reference,
      when: changedByThisBatch("prosp_import_files", file.id),
      metadata: { kind: file.kind, code: IMPORT_CANCELLED_CODE },
    }),
  ]);
  if (updated.length === 0) throw notCancellable();
  return { cancelled: true as const };
}

/** `%`, `_` et la barre oblique inverse pris à la lettre dans un motif LIKE. */
const likeLiteral = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/**
 * Les fichiers déposés et pas encore traités (« déposé » ou « en
 * traitement », texte encore présent) dont le texte contient l'adresse,
 * sans tenir compte de la casse : sous sa forme normalisée, et avec son
 * domaine en Unicode s'il est internationalisé. Seulement leurs
 * références : jamais le texte.
 */
export async function pendingImportFilesHolding(
  db: ProspectionDb,
  email: string
): Promise<string[]> {
  const at = email.lastIndexOf("@");
  const forms = [
    ...new Set([
      email,
      `${email.slice(0, at)}@${domainToUnicode(email.slice(at + 1)) || email.slice(at + 1)}`,
    ]),
  ];
  const rows = await db
    .select({ reference: prospImportFiles.reference })
    .from(prospImportFiles)
    .where(
      and(
        inArray(prospImportFiles.status, ["uploaded", "processing"]),
        isNotNull(prospImportFiles.csvText),
        or(
          ...forms.map(form =>
            ilike(prospImportFiles.csvText, `%${likeLiteral(form)}%`)
          )
        )
      )
    )
    .orderBy(prospImportFiles.id);
  return rows.map(row => row.reference);
}

/** Les derniers fichiers déposés et leur traitement (comptes et refus par code, jamais une valeur). */
export async function listImports(db: ProspectionDb, limit = 50) {
  const rows = await db
    .select({
      reference: prospImportFiles.reference,
      kind: prospImportFiles.kind,
      status: prospImportFiles.status,
      rowCount: prospImportFiles.rowCount,
      acceptedCount: prospImportFiles.acceptedCount,
      refusedCount: prospImportFiles.refusedCount,
      refusalSummary: prospImportFiles.refusalSummary,
      uploadedAt: prospImportFiles.uploadedAt,
      processedAt: prospImportFiles.processedAt,
      source: sql<
        string | null
      >`(SELECT s.public_label FROM prospection.prosp_sources s WHERE s.id = ${prospImportFiles.sourceId})`,
    })
    .from(prospImportFiles)
    .orderBy(desc(prospImportFiles.id))
    .limit(limit);
  return rows.map(row => ({
    ...row,
    refusalSummary:
      typeof row.refusalSummary === "string"
        ? (JSON.parse(row.refusalSummary) as Record<string, number>)
        : ((row.refusalSummary ?? {}) as Record<string, number>),
  }));
}

/**
 * La section « Sources et imports » : les derniers fichiers, et l'état du
 * robot, pour que le formulaire dise avant tout envoi qu'un fichier de
 * données serait refusé.
 */
export async function importsOverview(db: ProspectionDb) {
  return { files: await listImports(db), robot: await readRobotState(db) };
}
