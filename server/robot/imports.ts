import type { KeyObject } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import {
  IMPORT_CSV_MAX_BYTES,
  JOB_MAX_ATTEMPTS,
  JURISDICTION_PATTERN,
  referencePattern,
  type SuppressionOrigin,
  type SuppressionReason,
  type SuppressionScope,
} from "../../shared/prospection/constants";
import {
  collectedAtOf,
  contactKindOf,
  csvHeaderKey,
  DATA_CSV_SPECS,
  dataFileRefusal,
  establishmentTypeOf,
  EXCLUSION_BACKUP_CSV_SPEC,
  httpUrlOf,
  isSuppressionOrigin,
  isSuppressionReason,
  isSocialNetworkUrl,
  isSuppressionScope,
  OPPOSITIONS_CSV_SPEC,
  oppositionReasonOf,
  oppositionScopeOf,
  readCsv,
  sourceCellMatches,
  type DataImportKind,
} from "../../shared/prospection/csv";
import {
  normalizeDomain,
  normalizeEmail,
  ProspectionNormalizeError,
} from "../../shared/prospection/normalize";
import { isPublicWebmailDomain } from "../../shared/prospection/webmailDomains";
import { logError } from "../_core/logError";
import { mutationRowCount } from "../dbMutation";
import {
  HandoffError,
  handoffPublicKeyX,
  openSealed,
  sealForRobot,
} from "../exclusionHandoff";
import { raiseAlert, raiseAlertQuery } from "./db/alerts";
import { auditInsert } from "./db/audit";
import { databaseError, newReference, rowsOf, type RobotDb } from "./db/client";
import { readGuard, type GuardState } from "./db/guard";
import {
  claimJob,
  completeJob,
  enqueueJob,
  failJob,
  releaseJob,
  type ClaimedJob,
} from "./db/queue";
import {
  addToSequencer,
  batchWithRetry,
  contactsMatching,
  escalateForwardFailure,
  ExclusionValueError,
  fingerprint,
  forwardBackoffMs,
  forwardErrorCode,
  normalizeExclusionValue,
  sequencerKnows,
  suppressionForwarded,
} from "./exclusion";
import {
  SequencerError,
  sequencerErrorCode,
  type SequencerPort,
} from "./sequencer/port";

/**
 * Les imports de la voie des oppositions (tick, sans condition, design
 * § 3.4 étape 4) : tâches `import_oppositions` des fichiers de type
 * `oppositions` (oppositions reçues avant le robot, adresses en clair dans
 * le fichier) et `exclusion_backup` (sauvegarde de la liste d'exclusion,
 * empreintes seules, pour la restaurer). Chaque fichier envoyé par le site
 * devient une tâche `import:<IMP>` ; son traitement est rejouable (exclusions
 * ON CONFLICT DO NOTHING, effacements déjà faits ignorés) ; à la fin, le
 * texte du fichier est effacé (csv_text NULL) et seuls des comptes restent.
 *
 * Un fichier s'inscrit par paquets de 100 ; chaque paquet note dans la
 * tâche où le traitement en est. Le tick lui laisse IMPORT_TICK_BUDGET_MS :
 * au-delà, le traitement s'interrompt entre deux paquets ou deux
 * transmissions et reprend au tick suivant, là où il en était.
 *
 * Une opposition importée efface aussitôt les contacts qu'elle couvre et,
 * quand le séquenceur connaissait l'adresse, lui est transmise. Avant tout
 * appel au séquenceur, une fois tout inscrit, le fichier ne garde que ce
 * qui reste à transmettre, scellé avec la clé publique du robot : une
 * première ligne RESIDUE_HEADER, que le robot seul écrit (le contrôle CSV
 * de l'envoi la refuse : pas de colonne de l'adresse), puis une ligne
 * `<portée>:<empreinte>:<adresse scellée>` par opposition ; plus aucune
 * adresse en clair. Seuls cette première ligne et un fichier déjà
 * « processing » font un reste : tout autre texte se lit comme un fichier
 * neuf, quels que soient les comptes ou le statut posés à l'envoi. La
 * transmission suit les règles de la boîte de dépôt (design § 7.5.2), pas
 * celles de la file : en échec, la tâche revient après min(5 min, 30 s ×
 * 2^(échecs-1)) ; au 5e échec et à chacun des suivants, alerte urgente
 * opposition_forward_failed (référence IMP-…) et arrêt général ; les essais
 * continuent. Une ligne du reste dont l'exclusion a été transmise
 * entre-temps (opposition réinscrite après une perte de la clé) se clôt
 * sans être ouverte. Le fichier passe « done », son texte effacé, une fois
 * tout transmis.
 *
 * Une tâche d'import n'est jamais mise en quarantaine : une erreur ou un
 * tick coupé la rendent à la file après le même délai, sa tentative rendue ;
 * au 3e échec de suite et à chacun des suivants, alerte urgente
 * opposition_forward_failed et arrêt général.
 */

export const IMPORT_JOB_TYPE = "import_oppositions" as const;
/** Fichiers traités par tick (un fichier fait au plus 600 000 octets). */
export const IMPORT_FILES_PER_TICK = 1;
/** Le temps qu'un tick (50 s en tout) laisse aux imports. */
export const IMPORT_TICK_BUDGET_MS = 25_000;
/** Une tâche d'import « running » depuis plus longtemps a perdu son tick (60 s au plus) : reprise comme un échec. */
const IMPORT_STALE_MS = 5 * 60_000;
/** Au 3e échec de suite d'une tâche d'import (là où la file la mettrait en quarantaine) : alerte urgente et arrêt. */
const IMPORT_ESCALATION_FAILURES = JOB_MAX_ATTEMPTS;
/** La première ligne du reste scellé d'un fichier d'oppositions, que seul le robot écrit. */
export const RESIDUE_HEADER = "#residue-v1";
const CHUNK = 100;
/** Empreintes cherchées par requête, pour retrouver les transmissions dues. */
const PENDING_LOOKUP = 1000;
const OPP_REFERENCE = new RegExp(referencePattern("OPP-"));
const IMP_REFERENCE = new RegExp(referencePattern("IMP-"));
const FINGERPRINT = /^[0-9a-f]{64}$/;
const SOURCE_REF = /^[A-Za-z0-9-]{1,40}$/;
const IMPORT_ACTOR = "robot:import";
/** Une ligne du reste scellé : portée, empreinte, adresse scellée (openSealed en vérifie la forme). */
const RESIDUE_LINE = /^(email|domain):([0-9a-f]{64}):(v1\.\S{1,1020})$/;

type Entry = {
  scope: SuppressionScope;
  fingerprint: string;
  domain: string | null;
  reason: SuppressionReason;
  origin: SuppressionOrigin;
  sourceRef: string | null;
  reference: string | null;
  /** Oppositions seulement : la forme normalisée, en mémoire, pour la transmission. */
  plain: string | null;
};

type Parsed =
  | { ok: true; rows: number; entries: Entry[]; refusals: Map<string, number> }
  | { ok: false; code: string };

function count(refusals: Map<string, number>, code: string) {
  refusals.set(code, (refusals.get(code) ?? 0) + 1);
}

function parseOppositions(
  text: string,
  pepper: Buffer,
  fileReference: string
): Parsed {
  const read = readCsv(text, OPPOSITIONS_CSV_SPEC);
  if (!read.ok) return read;
  const refusals = new Map<string, number>();
  const entries: Entry[] = [];
  for (const row of read.rows) {
    if (row.refusal) {
      count(refusals, row.refusal);
      continue;
    }
    const address = row.cells.address;
    if (address === undefined) {
      count(refusals, "address_missing");
      continue;
    }
    const scope = oppositionScopeOf(row.cells.scope, address);
    const reason = oppositionReasonOf(row.cells.reason);
    if (scope === null) {
      count(refusals, "scope_invalid");
      continue;
    }
    if (reason === null) {
      count(refusals, "reason_invalid");
      continue;
    }
    let plain: string;
    try {
      plain = normalizeExclusionValue(scope, address);
    } catch (error) {
      count(
        refusals,
        error instanceof ExclusionValueError ||
          error instanceof ProspectionNormalizeError
          ? error.code
          : "address_invalid"
      );
      continue;
    }
    entries.push({
      scope,
      fingerprint: fingerprint(pepper, scope, plain),
      domain: scope === "domain" ? plain : null,
      reason,
      origin: "import",
      sourceRef: fileReference,
      reference: null,
      plain,
    });
  }
  return { ok: true, rows: read.rows.length, entries, refusals };
}

function parseBackup(text: string): Parsed {
  const read = readCsv(text, EXCLUSION_BACKUP_CSV_SPEC);
  if (!read.ok) return read;
  const refusals = new Map<string, number>();
  const entries: Entry[] = [];
  for (const row of read.rows) {
    const { scope, fingerprint: value, domain, reason, origin } = row.cells;
    const refusal =
      row.refusal ??
      (scope === undefined || !isSuppressionScope(scope)
        ? "scope_invalid"
        : value === undefined || !FINGERPRINT.test(value)
          ? "fingerprint_invalid"
          : reason === undefined || !isSuppressionReason(reason)
            ? "reason_invalid"
            : origin === undefined || !isSuppressionOrigin(origin)
              ? "origin_invalid"
              : (scope === "domain") !== (domain !== undefined)
                ? "domain_invalid"
                : row.cells.sourceRef !== undefined &&
                    !SOURCE_REF.test(row.cells.sourceRef)
                  ? "source_ref_invalid"
                  : null);
    if (refusal) {
      count(refusals, refusal);
      continue;
    }
    // Un domaine sauvegardé reprend sa forme normalisée ; jamais un domaine de messagerie publique.
    let normalizedDomain: string | null = null;
    if (domain !== undefined)
      try {
        normalizedDomain = normalizeExclusionValue("domain", domain);
      } catch (error) {
        count(
          refusals,
          error instanceof ExclusionValueError ? error.code : "domain_invalid"
        );
        continue;
      }
    entries.push({
      scope: scope as SuppressionScope,
      fingerprint: value!,
      domain: normalizedDomain,
      reason: reason as SuppressionReason,
      origin: origin as SuppressionOrigin,
      sourceRef: row.cells.sourceRef ?? null,
      reference:
        row.cells.reference !== undefined &&
        OPP_REFERENCE.test(row.cells.reference)
          ? row.cells.reference
          : null,
      plain: null,
    });
  }
  return { ok: true, rows: read.rows.length, entries, refusals };
}

/**
 * Une tâche par fichier d'oppositions ou de sauvegarde envoyé et pas encore
 * traité ; rend le nombre de tâches mises en file. Une tâche d'import n'est
 * jamais en quarantaine : une tâche que la file y aurait mise (version
 * antérieure, geste à la main) revient, tant que son fichier n'est pas fini.
 */
export async function enqueueOppositionImports(db: RobotDb): Promise<number> {
  const revived = mutationRowCount(
    await db.execute(sql`
      UPDATE prospection.prosp_jobs j
      SET status = 'pending', attempts = 0, claimed_at = NULL, finished_at = NULL, scheduled_for = now()
      WHERE j.job_type = ${IMPORT_JOB_TYPE} AND j.status = 'quarantined'
        AND EXISTS (SELECT 1 FROM prospection.prosp_import_files f
                    WHERE j.dedupe_key = 'import:' || f.reference AND f.status IN ('uploaded', 'processing'))`)
  );
  const files = rowsOf<{ reference: string }>(
    await db.execute(sql`
      SELECT reference FROM prospection.prosp_import_files
      WHERE status IN ('uploaded', 'processing') AND kind IN ('oppositions', 'exclusion_backup')
      ORDER BY id`)
  );
  let enqueued = revived;
  for (const file of files)
    if (
      (
        await enqueueJob(db, {
          jobType: IMPORT_JOB_TYPE,
          dedupeKey: `import:${file.reference}`,
          payload: { reference: file.reference },
        })
      ).enqueued
    )
      enqueued += 1;
  return enqueued;
}

function valuesList(entries: readonly Entry[], references: readonly string[]) {
  return sql.join(
    entries.map(
      (entry, index) =>
        sql`(${references[index]}, ${entry.scope}, ${entry.fingerprint}, ${entry.domain}, ${entry.reason},
          ${entry.origin}, ${entry.sourceRef})`
    ),
    sql`, `
  );
}

/** Les références sauvegardées déjà prises (par une autre exclusion ou plus haut dans le fichier) : remplacées par des neuves. */
async function referencesFor(
  db: RobotDb,
  entries: readonly Entry[]
): Promise<string[]> {
  const kept = entries
    .map(entry => entry.reference)
    .filter((reference): reference is string => reference !== null);
  const taken = new Set(
    kept.length === 0
      ? []
      : rowsOf<{ reference: string }>(
          await db.execute(sql`
            SELECT reference FROM prospection.prosp_suppressions
            WHERE reference IN (${sql.join(
              kept.map(reference => sql`${reference}`),
              sql`, `
            )})`)
        ).map(row => row.reference)
  );
  // Deux lignes du fichier avec la même référence : la seconde en reçoit une neuve.
  const given = new Set<string>();
  return entries.map(entry => {
    const reference =
      entry.reference !== null &&
      !taken.has(entry.reference) &&
      !given.has(entry.reference)
        ? entry.reference
        : newReference("OPP-");
    given.add(reference);
    return reference;
  });
}

/**
 * Une opposition que le séquenceur doit peut-être recevoir : sa forme
 * normalisée, en mémoire (null quand sa ligne scellée ne s'ouvre plus), et
 * sa ligne du reste scellé, quand elle en a une.
 */
type Forwardable = {
  scope: SuppressionScope;
  fingerprint: string;
  plain: string | null;
  line: string | null;
};

/** Une opposition dont l'exclusion attend sa transmission. */
type Pending = Forwardable & { suppressionId: number };

/** Parmi ces valeurs, dans leur ordre, celles dont l'exclusion attend sa transmission (sequencer_required, pas encore transmise). */
async function pendingFor(
  db: RobotDb,
  values: readonly Forwardable[]
): Promise<Pending[]> {
  const due = new Map<string, number>();
  for (let start = 0; start < values.length; start += PENDING_LOOKUP) {
    const slice = values.slice(start, start + PENDING_LOOKUP);
    for (const row of rowsOf<{
      id: number | string;
      scope: SuppressionScope;
      fingerprint: string;
    }>(
      await db.execute(sql`
        SELECT id, scope, fingerprint FROM prospection.prosp_suppressions
        WHERE sequencer_required AND forwarded_at IS NULL AND fingerprint IN (${sql.join(
          slice.map(value => sql`${value.fingerprint}`),
          sql`, `
        )})`)
    ))
      due.set(`${row.scope}:${row.fingerprint}`, Number(row.id));
  }
  return values.flatMap(value => {
    const suppressionId = due.get(`${value.scope}:${value.fingerprint}`);
    return suppressionId === undefined ? [] : [{ ...value, suppressionId }];
  });
}

/**
 * Inscrit un paquet d'exclusions, en un lot : les exclusions, et pour un
 * fichier d'oppositions sequencer_required puis l'effacement des contacts
 * couverts ; où le traitement en est, dans la tâche ; journal
 * opposition_recorded (le nombre de nouvelles). Rend le nombre de nouvelles.
 */
async function recordChunk(
  db: RobotDb,
  entries: readonly Entry[],
  kind: "oppositions" | "exclusion_backup",
  fileReference: string,
  progress: { jobId: number; recorded: number } | null
): Promise<number> {
  const references = await referencesFor(db, entries);
  const statements: SQL[] = [
    sql`INSERT INTO prospection.prosp_suppressions
          (reference, scope, fingerprint, domain, reason, origin, source_ref)
        VALUES ${valuesList(entries, references)}
        ON CONFLICT (scope, fingerprint) DO NOTHING
        RETURNING id`,
  ];
  const byScope = (["email", "domain"] as const)
    .map(scope => ({
      scope,
      fingerprints: entries
        .filter(entry => entry.scope === scope)
        .map(entry => entry.fingerprint),
    }))
    .filter(group => group.fingerprints.length > 0);
  if (kind === "oppositions")
    for (const { scope, fingerprints } of byScope) {
      // Avant l'effacement, qui retire les empreintes des contacts.
      for (const value of fingerprints)
        statements.push(sql`
          UPDATE prospection.prosp_suppressions SET sequencer_required = true
          WHERE scope = ${scope} AND fingerprint = ${value} AND NOT sequencer_required
            AND forwarded_at IS NULL AND ${sequencerKnows(scope, [value])}`);
      statements.push(sql`
        SELECT prospection.erase_contact(c.id, 'opposition', ${IMPORT_ACTOR}, NULL)
        FROM prospection.prosp_contacts c
        WHERE c.status <> 'erased' AND ${contactsMatching(scope, fingerprints)}
        ORDER BY c.id`);
    }
  // Les exclusions créées par ce lot-ci (xmin de la transaction, date du lot).
  const createdHere = sql`s.xmin = pg_current_xact_id()::xid AND s.created_at = now()
      AND s.fingerprint IN (${sql.join(
        entries.map(entry => sql`${entry.fingerprint}`),
        sql`, `
      )})`;
  if (progress)
    statements.push(sql`
      UPDATE prospection.prosp_jobs SET payload = payload || jsonb_build_object(
        'recorded', ${progress.recorded}::int,
        'inserted', coalesce((payload->>'inserted')::int, 0)
          + (SELECT count(*) FROM prospection.prosp_suppressions s WHERE ${createdHere})::int)
      WHERE id = ${progress.jobId} AND status = 'running'`);
  // En dernier : le journal verrouille la tête de la chaîne.
  statements.push(sql`
    INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, entity_type, entity_ref, metadata)
    SELECT 'robot', ${IMPORT_ACTOR}, 'opposition_recorded', 'import', ${fileReference},
      jsonb_build_object('origin', 'import', 'kind', ${kind}::text, 'recorded', count(*))
    FROM prospection.prosp_suppressions s
    WHERE ${createdHere}
    HAVING count(*) > 0`);
  const [inserted] = await db.batch(
    statements.map(statement => db.execute(statement)) as unknown as Parameters<
      typeof db.batch
    >[0]
  );
  return rowsOf(inserted).length;
}

/** Le budget du tick est-il dépassé ? Jamais sans échéance. */
function overBudget(deps: ImportDeps): boolean {
  return (
    deps.deadline !== undefined && (deps.now ?? Date.now)() >= deps.deadline
  );
}

/**
 * Transmet au séquenceur, dans l'ordre, jusqu'au premier échec ou jusqu'à
 * l'échéance du tick (au moins une transmission par tour) ; rend ce qui
 * reste (l'échec compris) et son code. Une erreur de la base compte comme un
 * échec de transmission : l'opposition (idempotente) sera transmise de nouveau.
 */
async function forwardPending(
  db: RobotDb,
  pending: readonly Pending[],
  deps: ImportDeps
): Promise<{
  remaining: Pending[];
  error: string | null;
  interrupted: boolean;
}> {
  const { sequencer } = deps;
  for (let index = 0; index < pending.length; index += 1) {
    if (index > 0 && overBudget(deps))
      return {
        remaining: pending.slice(index),
        error: null,
        interrupted: true,
      };
    const item = pending[index]!;
    let error: string | null;
    try {
      error = await addToSequencer(sequencer, item.scope, item.plain!);
      if (error === null)
        await batchWithRetry(() =>
          db.batch([
            ...suppressionForwarded(db, {
              suppressionId: item.suppressionId,
              adapter: sequencer?.adapter ?? null,
              attempts: deps.attempt ?? 1,
              now: new Date((deps.now ?? Date.now)()),
            }),
          ])
        );
    } catch (failure) {
      logError("[Robot] imported opposition not marked forwarded", failure);
      error = databaseError(failure)?.code
        ? `database_error:${databaseError(failure)!.code}`
        : "database_error";
    }
    if (error !== null)
      return {
        remaining: pending.slice(index),
        error: forwardErrorCode(error),
        interrupted: false,
      };
  }
  return { remaining: [], error: null, interrupted: false };
}

/** Les lignes du reste scellé : celles déjà scellées, et les autres scellées avec la clé publique du robot. */
function residueLines(
  items: readonly Forwardable[],
  privateKey: KeyObject
): string[] {
  const publicKeyX = handoffPublicKeyX(privateKey);
  return items.map(
    item =>
      item.line ??
      `${item.scope}:${item.fingerprint}:${sealForRobot({ scope: item.scope, value: item.plain! }, publicKeyX)}`
  );
}

const residueText = (lines: readonly string[]) =>
  [RESIDUE_HEADER, ...lines].join("\n");

const fitsColumn = (text: string) =>
  Buffer.byteLength(text, "utf8") <= IMPORT_CSV_MAX_BYTES;

export type ImportOutcome =
  "done" | "refused" | "missing" | "forward_pending" | "interrupted";
export type ImportRun = {
  outcome: ImportOutcome;
  /** forward_pending : le code de l'échec de transmission. */
  forwardError: string | null;
};
export type ImportDeps = {
  pepper: Buffer;
  /** Scelle ce qui reste à transmettre et le rouvre au tour suivant. */
  privateKey: KeyObject;
  sequencer: SequencerPort | null;
  now?: () => number;
  /** Le rang de cet essai de transmission pour ce fichier (journal opposition_forwarded). */
  attempt?: number;
  /** L'échéance du tour (horloge de `now`) : au-delà, le traitement s'interrompt entre deux paquets ou deux transmissions. */
  deadline?: number;
  /** La tâche du fichier : où le traitement en est (entrées inscrites, nouvelles exclusions), pour reprendre là. */
  job?: { id: number; recorded: number; inserted: number };
};

type FileRow = {
  id: number | string;
  kind: "oppositions" | "exclusion_backup";
  csv_text: string | null;
  previous_status: string;
};

/**
 * Traite un fichier ; rejouable jusqu'à sa fin (« done » ou « refused »).
 * « forward_pending » : tout est inscrit, une transmission au séquenceur
 * reste à faire (le fichier ne garde que ce reste, scellé) ; « interrupted » :
 * l'échéance du tour est passée, la suite au tour suivant.
 */
export async function processOppositionImport(
  db: RobotDb,
  reference: string,
  deps: ImportDeps
): Promise<ImportRun> {
  const [file] = rowsOf<FileRow>(
    await db.execute(sql`
      UPDATE prospection.prosp_import_files f SET status = 'processing'
      FROM (SELECT id, status FROM prospection.prosp_import_files
            WHERE reference = ${reference} FOR UPDATE) previous
      WHERE f.id = previous.id AND f.kind IN ('oppositions', 'exclusion_backup')
        AND f.status IN ('uploaded', 'processing')
      RETURNING f.id, f.kind, f.csv_text, previous.status AS previous_status`)
  );
  if (!file) return { outcome: "missing", forwardError: null };
  // Le reste scellé : la première ligne que seul le robot écrit, sur un
  // fichier déjà « processing ». Tout autre texte se lit comme un fichier neuf.
  if (
    file.kind === "oppositions" &&
    file.previous_status === "processing" &&
    file.csv_text !== null &&
    (file.csv_text === RESIDUE_HEADER ||
      file.csv_text.startsWith(`${RESIDUE_HEADER}\n`))
  )
    return forwardResidue(db, file, reference, deps);

  const parsed: Parsed =
    file.csv_text === null
      ? { ok: false, code: "csv_missing" }
      : file.kind === "oppositions"
        ? parseOppositions(file.csv_text, deps.pepper, reference)
        : parseBackup(file.csv_text);

  if (!parsed.ok) {
    await db.batch([
      db.execute(sql`
        UPDATE prospection.prosp_import_files
        SET status = 'refused', csv_text = NULL, row_count = 0, accepted_count = 0, refused_count = 0,
            refusal_summary = ${JSON.stringify({ [parsed.code]: 1 })}::jsonb, processed_at = now()
        WHERE id = ${Number(file.id)}`),
      raiseAlertQuery(db, {
        kind: "import_refused",
        dedupeKey: `import_refused:${reference}`,
        entityRef: reference,
        details: { code: parsed.code },
      }),
      auditInsert(db, {
        actorKind: "robot",
        actorRef: IMPORT_ACTOR,
        action: "import_refused",
        entityType: "import",
        entityRef: reference,
        metadata: { kind: file.kind, code: parsed.code },
      }),
    ]);
    return { outcome: "refused", forwardError: null };
  }

  // Une empreinte par fichier : la première ligne l'emporte.
  const seen = new Set<string>();
  const entries = parsed.entries.filter(entry => {
    const key = `${entry.scope}:${entry.fingerprint}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // Les paquets inscrits à un tour précédent ne se refont pas ; au moins un paquet par tour.
  const resumed = Math.min(deps.job?.recorded ?? 0, entries.length);
  let inserted = deps.job?.inserted ?? 0;
  for (let start = resumed; start < entries.length; start += CHUNK) {
    if (start > resumed && overBudget(deps))
      return { outcome: "interrupted", forwardError: null };
    const end = Math.min(start + CHUNK, entries.length);
    inserted += await recordChunk(
      db,
      entries.slice(start, end),
      file.kind,
      reference,
      deps.job ? { jobId: deps.job.id, recorded: end } : null
    );
  }
  const refused = [...parsed.refusals.values()].reduce((a, b) => a + b, 0);
  const counts = sql`row_count = ${parsed.rows}, accepted_count = ${parsed.rows - refused},
    refused_count = ${refused}, refusal_summary = ${JSON.stringify(Object.fromEntries(parsed.refusals))}::jsonb`;
  const journal = (forwardPending: number) =>
    auditInsert(db, {
      actorKind: "robot",
      actorRef: IMPORT_ACTOR,
      action: "import_processed",
      entityType: "import",
      entityRef: reference,
      metadata: {
        kind: file.kind,
        rows: parsed.rows,
        accepted: parsed.rows - refused,
        refused,
        inserted,
        ...(forwardPending > 0 ? { forward_pending: forwardPending } : {}),
      },
    });
  const finish = () =>
    db.batch([
      db.execute(sql`
        UPDATE prospection.prosp_import_files
        SET status = 'done', csv_text = NULL, ${counts}, processed_at = now()
        WHERE id = ${Number(file.id)}`),
      journal(0),
    ]);
  const keepResidue = (lines: readonly string[]) =>
    db.batch([
      db.execute(sql`
        UPDATE prospection.prosp_import_files SET csv_text = ${residueText(lines)}, ${counts}
        WHERE id = ${Number(file.id)} AND status = 'processing'`),
      journal(lines.length),
    ]);

  const pending =
    file.kind === "oppositions"
      ? await pendingFor(
          db,
          entries.map(entry => ({
            scope: entry.scope,
            fingerprint: entry.fingerprint,
            plain: entry.plain,
            line: null,
          }))
        )
      : [];
  if (pending.length === 0) {
    await finish();
    return { outcome: "done", forwardError: null };
  }

  // Tout est inscrit : avant tout appel au séquenceur, le fichier ne garde que ce qui reste à transmettre, scellé.
  const lines = residueLines(pending, deps.privateKey);
  if (fitsColumn(residueText(lines))) {
    await keepResidue(lines);
    return forwardAndKeep(
      db,
      file,
      residueText(lines),
      pending.map((item, index) => ({ ...item, line: lines[index]! })),
      [],
      null,
      deps
    );
  }
  // Un reste trop gros pour la colonne : transmis d'abord depuis la mémoire,
  // puis scellé ; tant qu'il ne tient pas, le fichier garde son texte, et le
  // tour suivant (inscription déjà faite) reprend la transmission.
  const { remaining, error, interrupted } = await forwardPending(
    db,
    pending,
    deps
  );
  if (remaining.length === 0) {
    await finish();
    return { outcome: "done", forwardError: null };
  }
  const left = residueLines(remaining, deps.privateKey);
  if (fitsColumn(residueText(left))) await keepResidue(left);
  else
    console.warn(
      `[Robot] ${reference}: residue too large, file text kept until forwarded`
    );
  return error === null && interrupted
    ? { outcome: "interrupted", forwardError: null }
    : { outcome: "forward_pending", forwardError: error ?? "forward_failed" };
}

/**
 * Transmet ce qui reste d'un fichier dont tout est inscrit, puis ne garde
 * que ce qui reste encore (et les lignes qui ne s'ouvrent pas), ou clôt le
 * fichier. Un échec de transmission prime sur l'échéance, qui prime sur une
 * ligne illisible (comptée comme un échec à un tour complet).
 */
async function forwardAndKeep(
  db: RobotDb,
  file: FileRow,
  currentText: string,
  pending: readonly Pending[],
  kept: readonly string[],
  unreadableCode: string | null,
  deps: ImportDeps
): Promise<ImportRun> {
  const { remaining, error, interrupted } = await forwardPending(
    db,
    pending,
    deps
  );
  const lines = [...remaining.map(item => item.line!), ...kept];
  if (lines.length === 0) {
    await db.execute(sql`
      UPDATE prospection.prosp_import_files SET status = 'done', csv_text = NULL, processed_at = now()
      WHERE id = ${Number(file.id)} AND status = 'processing'`);
    return { outcome: "done", forwardError: null };
  }
  const residue = residueText(lines);
  if (residue !== currentText)
    await db.execute(sql`
      UPDATE prospection.prosp_import_files SET csv_text = ${residue}
      WHERE id = ${Number(file.id)} AND status = 'processing'`);
  if (error !== null)
    return { outcome: "forward_pending", forwardError: error };
  if (interrupted) return { outcome: "interrupted", forwardError: null };
  return {
    outcome: "forward_pending",
    forwardError: unreadableCode ?? "forward_failed",
  };
}

/**
 * Un fichier dont tout est inscrit : rouvre son reste scellé et le transmet.
 * Une ligne dont l'exclusion n'attend plus de transmission (transmise par un
 * autre chemin, par exemple l'opposition réinscrite après une perte de la
 * clé) se clôt sans être ouverte ; une ligne due qui ne s'ouvre pas est
 * gardée, avec l'alerte urgente handoff_unreadable, et compte un échec.
 */
async function forwardResidue(
  db: RobotDb,
  file: FileRow,
  reference: string,
  deps: ImportDeps
): Promise<ImportRun> {
  const text = file.csv_text!;
  const items: Forwardable[] = [];
  const malformed: string[] = [];
  let unreadableCode = "handoff_unreadable";
  for (const line of text.split("\n").slice(1)) {
    if (line.trim() === "") continue;
    const match = RESIDUE_LINE.exec(line);
    if (!match) {
      malformed.push(line);
      unreadableCode = "handoff_sealed_invalid";
      continue;
    }
    const scope = match[1] as SuppressionScope;
    let plain: string | null = null;
    try {
      plain = normalizeExclusionValue(
        scope,
        openSealed({ sealed: match[3]!, scope }, deps.privateKey)
      );
    } catch (error) {
      if (
        error instanceof HandoffError ||
        error instanceof ProspectionNormalizeError ||
        error instanceof ExclusionValueError
      )
        unreadableCode = error.code;
    }
    items.push({
      scope,
      fingerprint:
        plain === null ? match[2]! : fingerprint(deps.pepper, scope, plain),
      plain,
      line,
    });
  }
  const pending = await pendingFor(db, items);
  const unreadable = [
    ...pending.filter(item => item.plain === null).map(item => item.line!),
    ...malformed,
  ];
  if (unreadable.length > 0)
    // Gardées, comme une ligne illisible de la boîte de dépôt ; chaque tour complet compte un échec.
    await raiseAlert(db, {
      kind: "handoff_unreadable",
      dedupeKey: `handoff_unreadable:import:${reference}`,
      entityRef: reference,
      details: { code: unreadableCode, count: unreadable.length },
    });
  return forwardAndKeep(
    db,
    file,
    text,
    pending.filter(item => item.plain !== null),
    unreadable,
    unreadable.length > 0 ? unreadableCode : null,
    deps
  );
}

/** Un compteur de la charge d'une tâche (entier positif, 0 sinon). */
function counter(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isInteger(number) && number > 0 ? number : 0;
}

/**
 * Une transmission en attente : la tâche revient après le délai de
 * transmission (sans compter de tentative de la file, jamais en
 * quarantaine pour cela), le nombre d'échecs dans sa charge ; au 5e et
 * suivants, alerte urgente et arrêt général. Le tour s'est fini sans
 * erreur : les échecs d'import de suite repartent de zéro.
 */
async function deferForward(
  db: RobotDb,
  job: ClaimedJob,
  reference: string,
  code: string,
  sequencer: SequencerPort | null
): Promise<void> {
  const failures = counter(job.payload.forward_failures) + 1;
  const deferred =
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_jobs
        SET status = 'pending', claimed_at = NULL, attempts = greatest(attempts - 1, 0), last_error = ${code},
            scheduled_for = now() + make_interval(secs => ${forwardBackoffMs(failures) / 1000}),
            payload = payload || jsonb_build_object('forward_failures', ${failures}::int, 'import_failures', 0)
        WHERE id = ${job.id} AND status = 'running'`)
    ) === 1;
  if (deferred)
    await escalateForwardFailure(db, {
      failures,
      code,
      entityRef: reference,
      adapter: sequencer?.adapter ?? null,
    });
}

/** L'échéance du tour est passée : la tâche revient aussitôt, sa tentative rendue, sans échec compté. */
async function resumeLater(db: RobotDb, job: ClaimedJob): Promise<void> {
  await db.execute(sql`
    UPDATE prospection.prosp_jobs
    SET status = 'pending', claimed_at = NULL, attempts = greatest(attempts - 1, 0), scheduled_for = now(),
        payload = payload || jsonb_build_object('import_failures', 0)
    WHERE id = ${job.id} AND status = 'running'`);
}

/**
 * Un tour d'import en échec (erreur, tick coupé) : jamais la quarantaine.
 * La tâche revient après min(5 min, 30 s × 2^(échecs-1)), sa tentative
 * rendue ; au 3e échec de suite et à chacun des suivants, alerte urgente
 * opposition_forward_failed (référence IMP-…) et arrêt général. `stale` :
 * seulement si la tâche est toujours prise depuis plus de IMPORT_STALE_MS.
 */
async function failImport(
  db: RobotDb,
  job: { id: number; payload: Record<string, unknown> },
  code: string,
  sequencer: SequencerPort | null,
  options: { stale?: boolean } = {}
): Promise<boolean> {
  const failures = counter(job.payload.import_failures) + 1;
  const reference =
    typeof job.payload.reference === "string" &&
    IMP_REFERENCE.test(job.payload.reference)
      ? job.payload.reference
      : `job:${job.id}`;
  const failed =
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_jobs
        SET status = 'pending', claimed_at = NULL, attempts = greatest(attempts - 1, 0), last_error = ${code},
            scheduled_for = now() + make_interval(secs => ${forwardBackoffMs(failures) / 1000}),
            payload = payload || jsonb_build_object('import_failures', ${failures}::int)
        WHERE id = ${job.id} AND status = 'running'${
          options.stale
            ? sql` AND claimed_at < now() - make_interval(secs => ${IMPORT_STALE_MS / 1000})`
            : sql``
        }`)
    ) === 1;
  if (failed)
    await escalateForwardFailure(db, {
      failures,
      code,
      entityRef: reference,
      adapter: sequencer?.adapter ?? null,
      escalateFrom: IMPORT_ESCALATION_FAILURES,
    });
  return failed;
}

/**
 * Les tâches d'import restées « running » au-delà de IMPORT_STALE_MS (tick
 * coupé) : un échec « stale », jamais la quarantaine (tick, même à l'arrêt) ;
 * rend leur nombre.
 */
export async function recoverStaleImports(
  db: RobotDb,
  sequencer: SequencerPort | null
): Promise<number> {
  const stale = rowsOf<{
    id: number | string;
    payload: Record<string, unknown> | string;
  }>(
    await db.execute(sql`
      SELECT id, payload FROM prospection.prosp_jobs
      WHERE job_type = ${IMPORT_JOB_TYPE} AND status = 'running'
        AND claimed_at < now() - make_interval(secs => ${IMPORT_STALE_MS / 1000})
      ORDER BY id`)
  );
  let recovered = 0;
  for (const row of stale)
    if (
      await failImport(
        db,
        {
          id: Number(row.id),
          payload:
            typeof row.payload === "string"
              ? JSON.parse(row.payload)
              : row.payload,
        },
        "stale",
        sequencer,
        { stale: true }
      )
    )
      recovered += 1;
  return recovered;
}

export type ImportsResult = {
  enqueued: number;
  done: number;
  refused: number;
  /** Fichiers pas encore finis : une transmission reste à faire, ou le traitement reprend au tick suivant. */
  pending: number;
  failed: number;
};

/** Le code d'une erreur d'un tour d'import : jamais une valeur. */
function importErrorCode(error: unknown): string {
  if (error instanceof SequencerError) return sequencerErrorCode(error);
  const code = databaseError(error)?.code;
  return code ? `database_error:${code}` : "import_failed";
}

/**
 * L'étape du tick : nouvelles tâches, puis au plus IMPORT_FILES_PER_TICK
 * fichiers traités, dans IMPORT_TICK_BUDGET_MS (horloge de `now`).
 */
export async function runOppositionImports(
  db: RobotDb,
  deps: ImportDeps
): Promise<ImportsResult> {
  const deadline =
    deps.deadline ?? (deps.now ?? Date.now)() + IMPORT_TICK_BUDGET_MS;
  const result: ImportsResult = {
    enqueued: await enqueueOppositionImports(db),
    done: 0,
    refused: 0,
    pending: 0,
    failed: 0,
  };
  for (let index = 0; index < IMPORT_FILES_PER_TICK; index += 1) {
    const job: ClaimedJob | null = await claimJob(db, [IMPORT_JOB_TYPE]);
    if (!job) break;
    const reference = job.payload.reference;
    try {
      const run: ImportRun =
        typeof reference === "string"
          ? await processOppositionImport(db, reference, {
              ...deps,
              deadline,
              attempt: counter(job.payload.forward_failures) + 1,
              job: {
                id: job.id,
                recorded: counter(job.payload.recorded),
                inserted: counter(job.payload.inserted),
              },
            })
          : { outcome: "missing", forwardError: null };
      if (run.outcome === "forward_pending") {
        result.pending += 1;
        await deferForward(
          db,
          job,
          reference as string,
          run.forwardError ?? "forward_failed",
          deps.sequencer
        );
        continue;
      }
      if (run.outcome === "interrupted") {
        result.pending += 1;
        await resumeLater(db, job);
        continue;
      }
      if (run.outcome === "done") result.done += 1;
      if (run.outcome === "refused") result.refused += 1;
      await completeJob(db, job);
    } catch (error) {
      logError(`[Robot] import job:${job.id} failed`, error);
      result.failed += 1;
      await failImport(db, job, importErrorCode(error), deps.sequencer);
    }
  }
  return result;
}

/* Imports de données : établissements et contacts (design § 7.4, passe de travail). */

/**
 * Les fichiers d'établissements et de contacts deviennent des tâches
 * `import_data`, traitées par la passe de travail seulement : porte
 * complète, arrêt général levé, fenêtre de collecte (une donnée de
 * prospection n'entre jamais à l'arrêt). Le robot contrôle de nouveau le
 * fichier entier (colonne de la source, source connue et vérifiée, aucun
 * nom de source évoquant des candidats : un texte modifié après l'envoi
 * est refusé de même), puis chaque ligne : refus par code (source d'une
 * autre ligne, personne physique, date de collecte manquante, adresse
 * générique avec un nom, domaine en double, adresse ou domaine exclu,
 * troisième contact actif, noms interdits par le pays, collecte trop
 * ancienne pour informer…), la base décidant en dernier (contacts_guard).
 * Par paquets de 100, dans le temps de la passe ; la tâche note où le
 * traitement en est et reprend là au passage suivant. À la fin, le texte
 * du fichier est effacé (csv_text NULL) et seuls des comptes restent.
 */
export const DATA_IMPORT_JOB_TYPE = "import_data" as const;
/** Le temps que la passe de travail (280 s) laisse aux imports de données. */
export const DATA_IMPORT_BUDGET_MS = 120_000;
const DATA_IMPORT_ACTOR = "robot:import";
const ETAB_REFERENCE = new RegExp(referencePattern("ETAB-"));
const JURISDICTION = new RegExp(JURISDICTION_PATTERN);
/** Une date de collecte future de plus de 5 minutes (horloges) est refusée, comme par la base. */
const CLOCK_SKEW_MS = 5 * 60_000;

export async function enqueueDataImports(db: RobotDb): Promise<number> {
  const files = rowsOf<{ reference: string }>(
    await db.execute(sql`
      SELECT reference FROM prospection.prosp_import_files
      WHERE status IN ('uploaded', 'processing') AND kind IN ('establishments', 'contacts')
      ORDER BY id`)
  );
  let enqueued = 0;
  for (const file of files)
    if (
      (
        await enqueueJob(db, {
          jobType: DATA_IMPORT_JOB_TYPE,
          dedupeKey: `import:${file.reference}`,
          payload: { reference: file.reference },
        })
      ).enqueued
    )
      enqueued += 1;
  return enqueued;
}

type DataFileRow = {
  id: number | string;
  kind: DataImportKind;
  csv_text: string | null;
  source_id: number | string | null;
};

type DataSource = {
  id: number;
  name: string;
  reference: string;
  termsOk: boolean;
  publicLabel: string | null;
};

export type DataImportProgress = {
  recorded: number;
  accepted: number;
  refusals: Record<string, number>;
};

export type DataImportDeps = {
  pepper: Buffer;
  now?: () => number;
  deadline?: number;
  /** La tâche du fichier, et où le traitement en était. */
  job?: { id: number; progress: DataImportProgress };
  /** L'arrêt général, relu avant chaque lot de lignes (échoue fermé) ; readGuard sauf dans un test. */
  readGuard?: (db: RobotDb) => Promise<GuardState>;
};

/**
 * La progression du fichier après une ligne acceptée, écrite dans le lot
 * de son insertion : si le traitement s'interrompt ensuite, la reprise
 * commence après cette ligne et ne la compte pas une seconde fois (comme
 * doublon). La mise à jour ne vaut que si la ligne a bien été insérée.
 */
type ProgressAfterInsert = (
  table: "establishments" | "contacts",
  reference: string
) => SQL;

function progressAfterInsertQuery(
  jobId: number,
  progress: DataImportProgress
): (table: "establishments" | "contacts", reference: string) => SQL {
  return (table, reference) => sql`
    UPDATE prospection.prosp_jobs
    SET payload = payload || ${JSON.stringify(progress)}::jsonb
    WHERE id = ${jobId} AND status = 'running'
      AND EXISTS (SELECT 1 FROM ${
        table === "contacts"
          ? sql`prospection.prosp_contacts`
          : sql`prospection.prosp_establishments`
      } WHERE reference = ${reference})`;
}

/** L'insertion d'une ligne, seule ou avec la progression qui la suit (un lot : tout ou rien). */
async function insertWithProgress(
  db: RobotDb,
  insert: SQL,
  progress: { after?: ProgressAfterInsert },
  table: "establishments" | "contacts",
  reference: string
): Promise<unknown> {
  if (!progress.after) return db.execute(insert);
  const [inserted] = await db.batch([
    db.execute(insert),
    db.execute(progress.after(table, reference)),
  ]);
  return inserted;
}

/** Le code d'un refus de la base pour une ligne (contacts_guard), ou null pour une autre erreur. */
function rowRefusalOf(error: unknown): string | null {
  const database = databaseError(error);
  if (database?.code !== "P0001") return null;
  if (database.message === "contact_excluded") return "contact_excluded";
  const match = /^contact_refused:([a-z0-9_]+)$/.exec(database.message);
  return match ? match[1]! : null;
}

async function importEstablishment(
  db: RobotDb,
  cells: Partial<Record<string, string>>,
  context: {
    source: DataSource;
    fileId: number;
    pepper: Buffer;
    seenDomains: Set<string>;
    after?: ProgressAfterInsert;
  }
): Promise<string | null> {
  if (cells.name === undefined) return "name_missing";
  const type = establishmentTypeOf(cells.type);
  if (type === "type_not_legal_entity" || type === "type_invalid") return type;
  const jurisdiction = (cells.jurisdiction ?? "").toUpperCase();
  if (!JURISDICTION.test(jurisdiction)) return "jurisdiction_invalid";
  // Un site présent est une adresse http(s), avec ou sans protocole, jamais un réseau social ;
  // une cellule illisible refuse la ligne au lieu d'être perdue.
  if (isSocialNetworkUrl(cells.website)) return "source_url_forbidden";
  const websiteUrl = httpUrlOf(cells.website);
  if (cells.website !== undefined && websiteUrl === null)
    return "website_invalid";
  const website = websiteUrl?.href ?? null;
  const domainText = cells.domain ?? websiteUrl?.hostname.replace(/^www\./, "");
  let domain: string | null = null;
  if (domainText !== undefined) {
    try {
      domain = normalizeDomain(domainText).replace(/^www\./, "");
    } catch {
      return "domain_invalid";
    }
    if (isPublicWebmailDomain(domain)) return "domain_webmail";
    if (context.seenDomains.has(domain)) return "duplicate_domain";
  }
  const domainPrint = domain
    ? fingerprint(context.pepper, "domain", domain)
    : null;
  if (domainPrint) {
    const [excluded] = rowsOf<{ id: number }>(
      await db.execute(sql`
        SELECT id FROM prospection.prosp_suppressions
        WHERE scope = 'domain' AND fingerprint = ${domainPrint} LIMIT 1`)
    );
    if (excluded) return "domain_excluded";
  }
  const dedupeKey = (
    domain
      ? `${jurisdiction}:${domain}`
      : `${jurisdiction}:${csvHeaderKey(cells.name)}:${csvHeaderKey(cells.city ?? "")}`
  ).slice(0, 200);
  const [known] = rowsOf<{ by_domain: boolean }>(
    await db.execute(sql`
      SELECT (primary_domain IS NOT DISTINCT FROM ${domain} AND ${domain}::text IS NOT NULL) AS by_domain
      FROM prospection.prosp_establishments
      WHERE (${domain}::text IS NOT NULL AND primary_domain = ${domain}) OR dedupe_key = ${dedupeKey}
      LIMIT 1`)
  );
  if (known)
    return known.by_domain ? "duplicate_domain" : "duplicate_establishment";
  const reference = newReference("ETAB-");
  const inserted = rowsOf<{ id: number }>(
    await insertWithProgress(
      db,
      sql`
      INSERT INTO prospection.prosp_establishments
        (reference, name, establishment_type, jurisdiction, city, website_url, primary_domain,
         domain_fingerprint, dedupe_key, source_id, import_file_id)
      VALUES (${reference}, ${cells.name}, ${type}, ${jurisdiction}, ${cells.city ?? null},
        ${website}, ${domain}, ${domainPrint}, ${dedupeKey}, ${context.source.id}, ${context.fileId})
      ON CONFLICT DO NOTHING
      RETURNING id`,
      context,
      "establishments",
      reference
    )
  );
  if (inserted.length === 0)
    return domain ? "duplicate_domain" : "duplicate_establishment";
  if (domain) context.seenDomains.add(domain);
  return null;
}

async function importContact(
  db: RobotDb,
  cells: Partial<Record<string, string>>,
  context: {
    source: DataSource;
    fileId: number;
    pepper: Buffer;
    now: number;
    after?: ProgressAfterInsert;
  }
): Promise<string | null> {
  if (cells.establishment === undefined) return "establishment_unknown";
  if (cells.email === undefined) return "email_missing";
  // L'adresse de la source (provenance, CONF-06) : présente, elle est lue ou la ligne est refusée.
  if (isSocialNetworkUrl(cells.sourceUrl)) return "source_url_forbidden";
  const sourceUrl = httpUrlOf(cells.sourceUrl);
  if (cells.sourceUrl !== undefined && sourceUrl === null)
    return "source_url_invalid";
  let email: string;
  try {
    email = normalizeEmail(cells.email);
  } catch {
    return "email_invalid";
  }
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (isPublicWebmailDomain(domain)) return "email_webmail";
  const kind = contactKindOf(cells.kind);
  if (kind === null) return "kind_invalid";
  if (
    kind === "generic_mailbox" &&
    (cells.firstName !== undefined || cells.lastName !== undefined)
  )
    return "generic_with_names";
  if (cells.collectedAt === undefined) return "collected_at_missing";
  const collectedAt = collectedAtOf(cells.collectedAt);
  if (collectedAt === null) return "collected_at_invalid";
  if (collectedAt.getTime() > context.now + CLOCK_SKEW_MS)
    return "collected_at_future";
  let establishmentDomain: string | null = null;
  if (!ETAB_REFERENCE.test(cells.establishment))
    try {
      establishmentDomain = normalizeDomain(cells.establishment).replace(
        /^www\./,
        ""
      );
    } catch {
      return "establishment_unknown";
    }
  const [establishment] = rowsOf<{ id: number; rule_id: number | null }>(
    await db.execute(sql`
      SELECT e.id, r.id AS rule_id
      FROM prospection.prosp_establishments e
      LEFT JOIN prospection.v_current_country_rules r ON r.jurisdiction = e.jurisdiction
      WHERE ${
        establishmentDomain === null
          ? sql`e.reference = ${cells.establishment}`
          : sql`e.primary_domain = ${establishmentDomain}`
      }
      LIMIT 1`)
  );
  if (!establishment) return "establishment_unknown";
  if (establishment.rule_id === null) return "country_rule_missing";
  const emailPrint = fingerprint(context.pepper, "email", email);
  const [duplicate] = rowsOf<{ id: number }>(
    await db.execute(sql`
      SELECT id FROM prospection.prosp_contacts
      WHERE email_fingerprint = ${emailPrint} AND status <> 'erased' LIMIT 1`)
  );
  if (duplicate) return "duplicate_contact";
  const person = kind === "person";
  const reference = newReference("CTC-");
  try {
    await insertWithProgress(
      db,
      sql`
      INSERT INTO prospection.prosp_contacts
        (reference, establishment_id, kind, first_name, last_name, job_title, email, email_fingerprint,
         domain_fingerprint, source_id, import_file_id, source_url, collected_at, country_rule_id,
         retention_until)
      VALUES (${reference}, ${Number(establishment.id)}, ${kind},
        ${person ? (cells.firstName ?? null) : null}, ${person ? (cells.lastName ?? null) : null},
        ${cells.jobTitle ?? null}, ${email}, ${emailPrint}, ${fingerprint(context.pepper, "domain", domain)},
        ${context.source.id}, ${context.fileId}, ${sourceUrl?.href ?? null},
        ${collectedAt.toISOString()}::timestamptz, ${Number(establishment.rule_id)},
        ${collectedAt.toISOString()}::timestamptz + interval '3 years')`,
      context,
      "contacts",
      reference
    );
  } catch (error) {
    const refusal = rowRefusalOf(error);
    if (refusal) return refusal;
    throw error;
  }
  return null;
}

async function saveDataProgress(
  db: RobotDb,
  jobId: number,
  progress: DataImportProgress
): Promise<void> {
  await db.execute(sql`
    UPDATE prospection.prosp_jobs
    SET payload = payload || ${JSON.stringify(progress)}::jsonb
    WHERE id = ${jobId} AND status = 'running'`);
}

export type DataImportOutcome = "done" | "refused" | "missing" | "interrupted";

/** Traite un fichier d'établissements ou de contacts ; rejouable jusqu'à sa fin. */
export async function processDataImport(
  db: RobotDb,
  reference: string,
  deps: DataImportDeps
): Promise<DataImportOutcome> {
  const now = deps.now ?? Date.now;
  const [file] = rowsOf<DataFileRow>(
    await db.execute(sql`
      UPDATE prospection.prosp_import_files SET status = 'processing'
      WHERE reference = ${reference} AND kind IN ('establishments', 'contacts')
        AND status IN ('uploaded', 'processing')
      RETURNING id, kind, csv_text, source_id`)
  );
  if (!file) return "missing";
  const [sourceRow] =
    file.source_id === null
      ? []
      : rowsOf<{
          id: number;
          name: string;
          reference: string;
          terms_ok: boolean;
          public_label: string | null;
        }>(
          await db.execute(sql`
            SELECT id, name, reference, terms_ok, public_label FROM prospection.prosp_sources
            WHERE id = ${Number(file.source_id)}`)
        );
  const source: DataSource | null = sourceRow
    ? {
        id: Number(sourceRow.id),
        name: sourceRow.name,
        reference: sourceRow.reference,
        termsOk: sourceRow.terms_ok,
        publicLabel: sourceRow.public_label,
      }
    : null;
  const refusal =
    file.csv_text === null
      ? "csv_missing"
      : dataFileRefusal(file.csv_text, file.kind, source);
  const read =
    refusal === null && file.csv_text !== null
      ? readCsv(file.csv_text, DATA_CSV_SPECS[file.kind])
      : null;
  if (refusal !== null || source === null || read === null || !read.ok) {
    const code = refusal ?? (read && !read.ok ? read.code : "csv_missing");
    await db.batch([
      db.execute(sql`
        UPDATE prospection.prosp_import_files
        SET status = 'refused', csv_text = NULL, row_count = 0, accepted_count = 0, refused_count = 0,
            refusal_summary = ${JSON.stringify({ [code]: 1 })}::jsonb, processed_at = now()
        WHERE id = ${Number(file.id)}`),
      raiseAlertQuery(db, {
        kind: "import_refused",
        dedupeKey: `import_refused:${reference}`,
        entityRef: reference,
        details: { code },
      }),
      auditInsert(db, {
        actorKind: "robot",
        actorRef: DATA_IMPORT_ACTOR,
        action: "import_refused",
        entityType: "import",
        entityRef: reference,
        metadata: { kind: file.kind, code },
      }),
    ]);
    return "refused";
  }
  const progress: DataImportProgress = deps.job?.progress ?? {
    recorded: 0,
    accepted: 0,
    refusals: {},
  };
  const rows = read.rows;
  const resumed = Math.min(progress.recorded, rows.length);
  const context = {
    source,
    fileId: Number(file.id),
    pepper: deps.pepper,
    seenDomains: new Set<string>(),
  };
  const guard = deps.readGuard ?? readGuard;
  for (let start = resumed; start < rows.length; start += CHUNK) {
    // Une donnée de prospection n'entre jamais à l'arrêt : l'arrêt est relu
    // avant chaque lot de 100 lignes (illisible, il vaut un arrêt).
    if (
      (start > resumed &&
        deps.deadline !== undefined &&
        now() > deps.deadline) ||
      (await guard(db)).stopped
    ) {
      if (deps.job) await saveDataProgress(db, deps.job.id, progress);
      return "interrupted";
    }
    const end = Math.min(start + CHUNK, rows.length);
    for (let index = start; index < end; index += 1) {
      const row = rows[index]!;
      const after = deps.job
        ? progressAfterInsertQuery(deps.job.id, {
            recorded: index + 1,
            accepted: progress.accepted + 1,
            refusals: progress.refusals,
          })
        : undefined;
      const code =
        row.refusal ??
        (!sourceCellMatches(row.cells.source, source)
          ? "source_mismatch"
          : file.kind === "establishments"
            ? await importEstablishment(db, row.cells, { ...context, after })
            : await importContact(db, row.cells, {
                ...context,
                now: now(),
                after,
              }));
      if (code === null) progress.accepted += 1;
      else progress.refusals[code] = (progress.refusals[code] ?? 0) + 1;
      progress.recorded = index + 1;
    }
    if (deps.job) await saveDataProgress(db, deps.job.id, progress);
  }
  const refused = Object.values(progress.refusals).reduce((a, b) => a + b, 0);
  await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_import_files
      SET status = 'done', csv_text = NULL, row_count = ${rows.length}, accepted_count = ${progress.accepted},
          refused_count = ${refused}, refusal_summary = ${JSON.stringify(progress.refusals)}::jsonb,
          processed_at = now()
      WHERE id = ${Number(file.id)}`),
    auditInsert(db, {
      actorKind: "robot",
      actorRef: DATA_IMPORT_ACTOR,
      action: "import_processed",
      entityType: "import",
      entityRef: reference,
      metadata: {
        kind: file.kind,
        rows: rows.length,
        accepted: progress.accepted,
        refused,
      },
    }),
  ]);
  return "done";
}

function progressOf(payload: Record<string, unknown>): DataImportProgress {
  const refusals: Record<string, number> = {};
  if (payload.refusals && typeof payload.refusals === "object")
    for (const [code, value] of Object.entries(payload.refusals))
      refusals[code] = counter(value);
  return {
    recorded: counter(payload.recorded),
    accepted: counter(payload.accepted),
    refusals,
  };
}

export type DataImportsResult = {
  enqueued: number;
  done: number;
  refused: number;
  pending: number;
  failed: number;
  /** L'arrêt général a été posé pendant la passe : les fichiers restants attendent la levée. */
  stopped: boolean;
};

/** Le code de refus d'un fichier dont la tâche a échoué trois fois (mise en quarantaine). */
export const DATA_IMPORT_QUARANTINED_CODE = "import_quarantined";

/**
 * La tâche d'un fichier est en quarantaine : le fichier est refusé et son
 * texte (noms, adresses) effacé dans le même lot, avec l'alerte et la
 * ligne de journal du refus. Les lignes déjà importées restent ; pour
 * reprendre l'import, le propriétaire dépose le fichier modifié (le site
 * refuse un fichier identique, refusé compris : une ligne vide ajoutée,
 * que la lecture ignore, suffit), et les lignes déjà connues y seront
 * comptées comme doublons. Le refus ne vaut que si le fichier est encore
 * dans l'état lu : annulé entre-temps par le propriétaire (« Annuler le
 * dépôt », refusé par le site), il n'est ni refusé une seconde fois, ni
 * inscrit au journal ou dans une alerte comme refusé par le robot. Rend
 * vrai si ce lot l'a refusé.
 */
async function refuseQuarantinedFile(
  db: RobotDb,
  reference: string,
  errorCode: string
): Promise<boolean> {
  const [file] = rowsOf<{ id: number; kind: string; status: string }>(
    await db.execute(sql`
      SELECT id, kind, status FROM prospection.prosp_import_files
      WHERE reference = ${reference} AND kind IN ('establishments', 'contacts')
        AND status IN ('uploaded', 'processing')`)
  );
  if (!file) return false;
  const id = Number(file.id);
  // Le fichier vient d'être refusé par cette transaction-ci (et non par le site, avant elle).
  const refusedHere = sql`EXISTS (SELECT 1 FROM prospection.prosp_import_files f
    WHERE f.id = ${id} AND f.status = 'refused' AND f.xmin = pg_current_xact_id()::xid)`;
  const [updated] = await db.batch([
    db.execute(sql`
      UPDATE prospection.prosp_import_files
      SET status = 'refused', csv_text = NULL,
          refusal_summary = ${JSON.stringify({ [DATA_IMPORT_QUARANTINED_CODE]: 1 })}::jsonb,
          processed_at = now()
      WHERE id = ${id} AND status = ${file.status}`),
    raiseAlertQuery(db, {
      kind: "import_refused",
      dedupeKey: `import_refused:${reference}`,
      entityRef: reference,
      details: { code: DATA_IMPORT_QUARANTINED_CODE, error: errorCode },
      when: refusedHere,
    }),
    auditInsert(db, {
      actorKind: "robot",
      actorRef: DATA_IMPORT_ACTOR,
      action: "import_refused",
      entityType: "import",
      entityRef: reference,
      metadata: { kind: file.kind, code: DATA_IMPORT_QUARANTINED_CODE },
      when: refusedHere,
    }),
  ]);
  return mutationRowCount(updated) === 1;
}

/**
 * Les fichiers dont la tâche a été mise en quarantaine hors de la passe de
 * travail (tâche restée « running », reprise par recoverStaleJobs) :
 * refusés et leur texte effacé par la passe quotidienne, que l'arrêt ne
 * retient pas. Rend le nombre de ceux qu'elle a refusés.
 */
export async function refuseFilesOfQuarantinedImports(
  db: RobotDb
): Promise<number> {
  const files = rowsOf<{ reference: string; last_error: string | null }>(
    await db.execute(sql`
      SELECT f.reference, j.last_error
      FROM prospection.prosp_import_files f
      JOIN prospection.prosp_jobs j
        ON j.job_type = ${DATA_IMPORT_JOB_TYPE} AND j.dedupe_key = 'import:' || f.reference
       AND j.status = 'quarantined'
      WHERE f.status IN ('uploaded', 'processing') AND f.kind IN ('establishments', 'contacts')`)
  );
  let refused = 0;
  for (const file of files)
    if (
      await refuseQuarantinedFile(
        db,
        file.reference,
        file.last_error ?? "error"
      )
    )
      refused += 1;
  return refused;
}

/**
 * L'étape de la passe de travail : nouvelles tâches, puis les fichiers dans
 * DATA_IMPORT_BUDGET_MS. Un fichier interrompu revient au passage suivant,
 * sa tentative rendue ; une erreur suit la file (nouvel essai, quarantaine
 * au 3e échec).
 */
export async function runDataImports(
  db: RobotDb,
  deps: DataImportDeps
): Promise<DataImportsResult> {
  const now = deps.now ?? Date.now;
  const deadline = deps.deadline ?? now() + DATA_IMPORT_BUDGET_MS;
  const guard = deps.readGuard ?? readGuard;
  const result: DataImportsResult = {
    enqueued: await enqueueDataImports(db),
    done: 0,
    refused: 0,
    pending: 0,
    failed: 0,
    stopped: false,
  };
  while (now() <= deadline) {
    if ((await guard(db)).stopped) {
      result.stopped = true;
      break;
    }
    const job = await claimJob(db, [DATA_IMPORT_JOB_TYPE]);
    if (!job) break;
    const reference = job.payload.reference;
    try {
      const outcome =
        typeof reference === "string"
          ? await processDataImport(db, reference, {
              ...deps,
              deadline,
              job: { id: job.id, progress: progressOf(job.payload) },
            })
          : "missing";
      if (outcome === "interrupted") {
        result.pending += 1;
        await releaseJob(db, job);
        // Interrompu par l'arrêt (et non par le budget de temps) : dit dans l'étape.
        result.stopped = (await guard(db)).stopped;
        break;
      }
      if (outcome === "done") result.done += 1;
      if (outcome === "refused") result.refused += 1;
      await completeJob(db, job);
    } catch (error) {
      logError(`[Robot] data import job:${job.id} failed`, error);
      result.failed += 1;
      const code = importErrorCode(error);
      if (
        (await failJob(db, job, code)) === "quarantined" &&
        typeof reference === "string"
      )
        await refuseQuarantinedFile(db, reference, code);
    }
  }
  return result;
}
