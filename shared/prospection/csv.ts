import { startsDangerously } from "../csvSafe";
import {
  IMPORT_CSV_MAX_BYTES,
  SUPPRESSION_ORIGINS,
  SUPPRESSION_REASONS,
  SUPPRESSION_SCOPES,
  type ImportKind,
  type SuppressionOrigin,
  type SuppressionReason,
  type SuppressionScope,
} from "./constants";

/**
 * Lecture des fichiers CSV importés dans le schéma prospection (design
 * § 7.4, § 7.5.4), partagée par le site (contrôle à l'envoi) et le robot
 * (traitement) : RFC 4180 (guillemets, guillemets doublés, retours à la
 * ligne dans une cellule), séparateur « ; » ou « , » choisi sur la ligne
 * d'en-tête, marque d'ordre des octets ignorée, 600 000 octets au plus.
 * Les erreurs sont des codes, jamais une valeur du fichier.
 *
 * Une cellule qui, débarrassée de ses espaces, commencerait une formule
 * dans un tableur (= + - @, leurs formes pleine chasse ou petites, ou un
 * caractère invisible devant) est refusée (CSV_CELL_REFUSED) : aucune
 * valeur de ces fichiers ne commence ainsi (shared/csvSafe.ts, à l'écriture).
 * Sauf dans une colonne `formulaAllowed` : l'adresse d'une opposition, qui
 * n'est jamais réécrite dans un tableur (prise en empreinte ou scellée) et
 * peut commencer par « - » ou « + » ; la refuser perdrait une opposition.
 */

export type CsvRefusal =
  | "csv_too_large"
  | "csv_empty"
  | "csv_unterminated_quote"
  | "csv_quote_misplaced"
  | `csv_header_missing:${string}`
  | `csv_header_duplicate:${string}`;

/** Le code d'une ligne refusée pour une cellule qui commencerait une formule. */
export const CSV_CELL_REFUSED = "cell_refused";

/** Une cellule qu'un tableur pourrait lire comme une formule (après NFKC du premier caractère) : la règle de shared/csvSafe.ts. */
export const isRefusedCsvCell: (text: string) => boolean = startsDangerously;

/** Le séparateur de la ligne d'en-tête : « ; » s'il y en a au moins autant que de « , » (hors guillemets). */
function separatorOf(text: string): ";" | "," {
  let semicolons = 0;
  let commas = 0;
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (!quoted && (character === "\n" || character === "\r")) break;
    else if (!quoted && character === ";") semicolons += 1;
    else if (!quoted && character === ",") commas += 1;
  }
  return semicolons >= commas && semicolons > 0 ? ";" : ",";
}

/** Les enregistrements d'un texte CSV, ou le code de son refus ; les lignes vides sont ignorées. */
export function parseCsv(
  text: string,
  options: { maxBytes?: number } = {}
):
  | { ok: true; separator: ";" | ","; records: string[][] }
  | { ok: false; code: CsvRefusal } {
  if (
    new TextEncoder().encode(text).length >
    (options.maxBytes ?? IMPORT_CSV_MAX_BYTES)
  )
    return { ok: false, code: "csv_too_large" };
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const separator = separatorOf(body);
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  let afterQuote = false;
  const endCell = () => {
    record.push(cell);
    cell = "";
    afterQuote = false;
  };
  const endRecord = () => {
    endCell();
    if (record.length > 1 || record[0] !== "") records.push(record);
    record = [];
  };
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]!;
    if (quoted) {
      if (character !== '"') cell += character;
      else if (body[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = false;
        afterQuote = true;
      }
      continue;
    }
    if (character === separator) endCell();
    else if (character === "\n") endRecord();
    else if (character === "\r") {
      if (body[index + 1] === "\n") index += 1;
      endRecord();
    } else if (character === '"') {
      if (cell !== "" || afterQuote)
        return { ok: false, code: "csv_quote_misplaced" };
      quoted = true;
    } else {
      if (afterQuote) return { ok: false, code: "csv_quote_misplaced" };
      cell += character;
    }
  }
  if (quoted) return { ok: false, code: "csv_unterminated_quote" };
  if (cell !== "" || record.length > 0 || afterQuote) endRecord();
  if (records.length === 0) return { ok: false, code: "csv_empty" };
  return { ok: true, separator, records };
}

export type CsvColumn<Key extends string> = {
  key: Key;
  /** Les en-têtes acceptés, comparés sans casse, accents ni espaces. */
  headers: readonly string[];
  required: boolean;
  maxLength: number;
  /** La valeur n'est jamais réécrite dans un tableur : une formule n'y est pas refusée. */
  formulaAllowed?: true;
};

export type CsvSpec<Key extends string> = {
  kind: ImportKind;
  columns: readonly CsvColumn<Key>[];
};

export type CsvRow<Key extends string> = {
  /** La ligne du fichier (l'en-tête est la ligne 1). */
  line: number;
  cells: Partial<Record<Key, string>>;
  /** Le code du premier refus de la ligne (cellule trop longue, formule), ou null. */
  refusal: string | null;
};

/** Un en-tête comparé sans casse, accents, espaces ni tirets. */
export function csvHeaderKey(header: string): string {
  return header
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, "_");
}

/** Les lignes d'un fichier selon sa spécification : colonnes reconnues par leur en-tête, les autres ignorées. */
export function readCsv<Key extends string>(
  text: string,
  spec: CsvSpec<Key>
):
  | { ok: true; rows: CsvRow<Key>[]; ignoredColumns: number }
  | { ok: false; code: CsvRefusal } {
  const parsed = parseCsv(text);
  if (!parsed.ok) return parsed;
  const [header, ...records] = parsed.records;
  const positions = new Map<Key, number>();
  let ignoredColumns = 0;
  let duplicate: Key | null = null;
  header!.forEach((name, position) => {
    const key = csvHeaderKey(name);
    const column = spec.columns.find(candidate =>
      candidate.headers.some(accepted => csvHeaderKey(accepted) === key)
    );
    if (!column) ignoredColumns += 1;
    else if (positions.has(column.key)) duplicate ??= column.key;
    else positions.set(column.key, position);
  });
  if (duplicate !== null)
    return { ok: false, code: `csv_header_duplicate:${duplicate}` };
  const missing = spec.columns.find(
    column => column.required && !positions.has(column.key)
  );
  if (missing) return { ok: false, code: `csv_header_missing:${missing.key}` };
  return {
    ok: true,
    ignoredColumns,
    rows: records.map((record, index) => {
      const cells: Partial<Record<Key, string>> = {};
      let refusal: string | null = null;
      for (const column of spec.columns) {
        const position = positions.get(column.key);
        if (position === undefined) continue;
        const raw = record[position] ?? "";
        const value = raw.trim();
        if (value === "") continue;
        if (
          refusal === null &&
          !column.formulaAllowed &&
          isRefusedCsvCell(value)
        )
          refusal = CSV_CELL_REFUSED;
        if (refusal === null && value.length > column.maxLength)
          refusal = `${column.key}_too_long`;
        cells[column.key] = value;
      }
      return { line: index + 2, cells, refusal };
    }),
  };
}

/** Oppositions passées (avant le robot) : une adresse ou un domaine par ligne, en clair. */
export const OPPOSITIONS_CSV_SPEC: CsvSpec<"address" | "scope" | "reason"> = {
  kind: "oppositions",
  columns: [
    {
      key: "address",
      headers: [
        "adresse",
        "address",
        "email",
        "e-mail",
        "courriel",
        "domaine",
        "domain",
      ],
      required: true,
      maxLength: 320,
      // Prise en empreinte ou scellée, jamais réécrite : « -direction@… » reste une opposition.
      formulaAllowed: true,
    },
    {
      key: "scope",
      headers: ["portée", "scope", "type"],
      required: false,
      maxLength: 12,
    },
    {
      key: "reason",
      headers: ["motif", "reason"],
      required: false,
      maxLength: 40,
    },
  ],
};

/**
 * Sauvegarde de la liste d'exclusion (empreintes seules), pour la restaurer
 * après une perte de la base : le poivre ne changeant jamais, une empreinte
 * sauvegardée reste valable.
 */
export const EXCLUSION_BACKUP_CSV_SPEC: CsvSpec<
  | "reference"
  | "scope"
  | "fingerprint"
  | "domain"
  | "reason"
  | "origin"
  | "sourceRef"
> = {
  kind: "exclusion_backup",
  columns: [
    {
      key: "reference",
      headers: ["référence", "reference"],
      required: false,
      maxLength: 16,
    },
    {
      key: "scope",
      headers: ["portée", "scope"],
      required: true,
      maxLength: 8,
    },
    {
      key: "fingerprint",
      headers: ["empreinte", "fingerprint"],
      required: true,
      maxLength: 64,
    },
    {
      key: "domain",
      headers: ["domaine", "domain"],
      required: false,
      maxLength: 253,
    },
    {
      key: "reason",
      headers: ["motif", "reason"],
      required: true,
      maxLength: 20,
    },
    {
      key: "origin",
      headers: ["origine", "origin"],
      required: true,
      maxLength: 24,
    },
    {
      key: "sourceRef",
      headers: ["référence source", "source_ref", "source"],
      required: false,
      maxLength: 40,
    },
  ],
};

/** La portée d'une opposition importée : la colonne si elle est remplie, sinon « @ » dans la valeur. */
export function oppositionScopeOf(
  cell: string | undefined,
  address: string
): SuppressionScope | null {
  if (cell === undefined) return address.includes("@") ? "email" : "domain";
  const key = csvHeaderKey(cell);
  if (["email", "adresse", "address", "e_mail", "courriel"].includes(key))
    return "email";
  if (["domaine", "domain"].includes(key)) return "domain";
  return null;
}

const OPPOSITION_REASON_WORDS: Readonly<Record<string, SuppressionReason>> = {
  opposition: "opposition",
  refus: "refusal",
  refusal: "refusal",
  doute: "doubt",
  doubt: "doubt",
  effacement: "erasure",
  erasure: "erasure",
  limitation: "limitation",
  retrait_du_consentement: "consent_withdrawal",
  retrait_consentement: "consent_withdrawal",
  consent_withdrawal: "consent_withdrawal",
  desinscription: "unsubscribe",
  unsubscribe: "unsubscribe",
  plainte: "complaint",
  complaint: "complaint",
  manuel: "manual",
  manual: "manual",
};

/** Le motif d'une opposition importée (français ou anglais), « opposition » quand la cellule est vide. */
export function oppositionReasonOf(
  cell: string | undefined
): SuppressionReason | null {
  if (cell === undefined) return "opposition";
  return OPPOSITION_REASON_WORDS[csvHeaderKey(cell)] ?? null;
}

export const isSuppressionScope = (value: string): value is SuppressionScope =>
  (SUPPRESSION_SCOPES as readonly string[]).includes(value);
export const isSuppressionReason = (
  value: string
): value is SuppressionReason =>
  (SUPPRESSION_REASONS as readonly string[]).includes(value);
export const isSuppressionOrigin = (
  value: string
): value is SuppressionOrigin =>
  (SUPPRESSION_ORIGINS as readonly string[]).includes(value);
