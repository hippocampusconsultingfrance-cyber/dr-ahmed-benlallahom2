import { startsDangerously } from "../csvSafe";
import {
  ESTABLISHMENT_TYPES,
  FORBIDDEN_SOURCE_NAME_PATTERN,
  IMPORT_CSV_MAX_BYTES,
  SUPPRESSION_ORIGINS,
  SUPPRESSION_REASONS,
  SUPPRESSION_SCOPES,
  type ContactKind,
  type EstablishmentType,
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
 * Le fichier doit être en UTF-8 : un texte qui porte le caractère de
 * remplacement (U+FFFD) a été lu depuis un autre encodage (le « CSV
 * (séparateur : point-virgule) » d'Excel sous Windows est en Windows-1252),
 * et ses lettres accentuées sont perdues ; il est refusé en entier
 * (csv_not_utf8), au dépôt comme au traitement.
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
  | "csv_not_utf8"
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
  // Le caractère de remplacement : un octet que la lecture en UTF-8 n'a pas pu décoder.
  if (text.includes("\uFFFD")) return { ok: false, code: "csv_not_utf8" };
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

/**
 * La colonne de la source, obligatoire dans un fichier d'établissements ou
 * de contacts (EX-M2-03) : chaque ligne nomme la source du fichier (son nom
 * ou sa référence SRC-…), sinon elle est refusée (source_mismatch).
 */
const SOURCE_COLUMN = {
  key: "source",
  headers: ["source", "nom de la source", "source_name"],
  required: true,
  maxLength: 120,
} as const;

/** Établissements (personnes morales seulement), préparés dans le tableur de prospection. */
export const ESTABLISHMENTS_CSV_SPEC: CsvSpec<
  "source" | "name" | "type" | "jurisdiction" | "city" | "website" | "domain"
> = {
  kind: "establishments",
  columns: [
    SOURCE_COLUMN,
    {
      key: "name",
      headers: ["nom", "name", "établissement", "raison sociale"],
      required: true,
      maxLength: 200,
    },
    {
      key: "type",
      headers: ["type", "type d'établissement", "establishment_type"],
      required: true,
      maxLength: 60,
    },
    {
      key: "jurisdiction",
      headers: ["pays", "juridiction", "jurisdiction", "country"],
      required: true,
      maxLength: 10,
    },
    {
      key: "city",
      headers: ["ville", "city"],
      required: false,
      maxLength: 120,
    },
    {
      key: "website",
      headers: ["site", "site web", "website", "url"],
      required: false,
      maxLength: 2000,
    },
    {
      key: "domain",
      headers: ["domaine", "domain"],
      required: false,
      maxLength: 253,
    },
  ],
};

/** Contacts d'établissements déjà importés : une adresse professionnelle par ligne. */
export const CONTACTS_CSV_SPEC: CsvSpec<
  | "source"
  | "establishment"
  | "kind"
  | "email"
  | "firstName"
  | "lastName"
  | "jobTitle"
  | "sourceUrl"
  | "collectedAt"
> = {
  kind: "contacts",
  columns: [
    SOURCE_COLUMN,
    {
      key: "establishment",
      headers: [
        "établissement",
        "establishment",
        "référence établissement",
        "domaine établissement",
      ],
      required: true,
      maxLength: 253,
    },
    {
      key: "kind",
      headers: ["type de contact", "kind", "type"],
      required: false,
      maxLength: 30,
    },
    {
      key: "email",
      headers: ["email", "e-mail", "adresse", "courriel"],
      required: true,
      maxLength: 320,
    },
    {
      key: "firstName",
      headers: ["prénom", "first_name", "firstname"],
      required: false,
      maxLength: 100,
    },
    {
      key: "lastName",
      headers: ["nom", "last_name", "lastname"],
      required: false,
      maxLength: 100,
    },
    {
      key: "jobTitle",
      headers: ["fonction", "poste", "job_title"],
      required: false,
      maxLength: 160,
    },
    {
      key: "sourceUrl",
      headers: ["url source", "lien source", "source_url"],
      required: false,
      maxLength: 2000,
    },
    {
      key: "collectedAt",
      headers: ["date de collecte", "collecté le", "collected_at"],
      required: false,
      maxLength: 40,
    },
  ],
};

/** La spécification d'un fichier de données (établissements, contacts). */
export const DATA_CSV_SPECS = {
  establishments: ESTABLISHMENTS_CSV_SPEC,
  contacts: CONTACTS_CSV_SPEC,
} as const;

export type DataImportKind = keyof typeof DATA_CSV_SPECS;

const FORBIDDEN_SOURCE_NAME = new RegExp(FORBIDDEN_SOURCE_NAME_PATTERN, "i");

/**
 * Plus large que le CHECK de la base (FORBIDDEN_SOURCE_NAME_PATTERN, qui
 * reste la dernière barrière), sur le texte replié (formes de compatibilité
 * comme la pleine chasse, accents et caractères invisibles retirés,
 * minuscules) : un mot qui commence par l'un de ces radicaux, « cv » en fin
 * de mot ou suivi de « th », et « C.V. » ou « C V ». « CVthèque »,
 * « BaseCV », « MonCVthèque », « Candidatures », « Recruteurs »,
 * « Linked In » sont refusés comme « CV » ou « LinkedIn ».
 */
const FORBIDDEN_SOURCE_STEM =
  /(^|[^a-z0-9])(cv|curriculum|candidat|recrut|recruit|linked[\s_-]*in|viadeo)|cv(th|[^a-z]|$)|(^|[^a-z0-9])c[\s._-]+v([^a-z]|$)/;

/**
 * Un nom replié pour la comparaison : formes de compatibilité, accents
 * retirés, et caractères de mise en forme invisibles (trait d'union
 * conditionnel, espace sans chasse…) retirés, qu'un copier-coller depuis
 * une page web glisse dans un mot sans le changer à l'écran.
 */
const foldedName = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .normalize("NFKC")
    .toLowerCase();

/** Un nom qui évoque des candidats, des CV ou LinkedIn (décision 18) : refusé comme source. */
export function isForbiddenSourceName(name: string): boolean {
  return (
    FORBIDDEN_SOURCE_NAME.test(name) ||
    FORBIDDEN_SOURCE_STEM.test(foldedName(name))
  );
}

/** Les réseaux sociaux et profils professionnels : jamais l'adresse de la source d'une ligne. */
const SOCIAL_NETWORK_HOSTS = [
  "linkedin.com",
  "lnkd.in",
  "viadeo.com",
  "facebook.com",
  "instagram.com",
  "twitter.com",
  "x.com",
];

/** La longueur des colonnes source_url et website_url (varchar(2000)). */
const STORED_URL_MAX_CHARS = 2000;

/**
 * L'adresse http(s) d'une cellule (site d'un établissement, source d'un
 * contact), ou null quand ce n'en est pas une. Une adresse écrite sans
 * protocole, comme un tableur l'écrit souvent (« www.exemple.fr/equipe »,
 * « exemple.fr », « //exemple.fr »), se lit en https ; l'hôte doit avoir un
 * point, et l'adresse lue tenir dans sa colonne.
 */
export function httpUrlOf(value: string | undefined): URL | null {
  if (value === undefined) return null;
  const text = value.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text)
    ? text
    : text.startsWith("//")
      ? `https:${text}`
      : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  return (url.protocol === "https:" || url.protocol === "http:") &&
    url.hostname.includes(".") &&
    url.href.length <= STORED_URL_MAX_CHARS
    ? url
    : null;
}

/** Une adresse (source d'un contact, site d'un établissement) sur un réseau social ou un site de profils (décision 18), avec ou sans protocole. */
export function isSocialNetworkUrl(value: string | undefined): boolean {
  const url = httpUrlOf(value);
  if (url === null) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return SOCIAL_NETWORK_HOSTS.some(
    social => host === social || host.endsWith(`.${social}`)
  );
}

/** La cellule « source » d'une ligne désigne-t-elle la source du fichier (nom ou référence, sans casse ni accents) ? */
export function sourceCellMatches(
  cell: string | undefined,
  source: { name: string; reference: string }
): boolean {
  if (cell === undefined) return false;
  const key = csvHeaderKey(cell);
  return (
    key === csvHeaderKey(source.name) || key === csvHeaderKey(source.reference)
  );
}

/**
 * Le contrôle d'un fichier de données dans son ensemble, au dépôt (site) et
 * de nouveau au traitement (robot) : colonne de la source présente, source
 * connue, conditions vérifiées, et aucun nom de source (son nom, son
 * libellé public ou une cellule) évoquant des candidats, des CV ou
 * LinkedIn. Rend le code du refus, ou null.
 */
export function dataFileRefusal(
  text: string,
  kind: DataImportKind,
  source: {
    name: string;
    reference: string;
    termsOk: boolean;
    publicLabel?: string | null;
  } | null
): string | null {
  const read = readCsv(text, DATA_CSV_SPECS[kind]);
  if (!read.ok) return read.code;
  if (source === null) return "source_unknown";
  if (!source.termsOk) return "source_terms_not_ok";
  if (
    isForbiddenSourceName(source.name) ||
    (source.publicLabel != null && isForbiddenSourceName(source.publicLabel))
  )
    return "source_name_forbidden";
  if (
    read.rows.some(
      row =>
        row.cells.source !== undefined &&
        isForbiddenSourceName(row.cells.source)
    )
  )
    return "source_name_forbidden";
  return null;
}

/** Les types d'établissement acceptés en clair (français ou anglais), et les mots d'une personne physique. */
const ESTABLISHMENT_TYPE_WORDS: Readonly<Record<string, EstablishmentType>> = {
  chu: "university_hospital",
  centre_hospitalier_universitaire: "university_hospital",
  hopital: "general_hospital",
  centre_hospitalier: "general_hospital",
  clinique: "clinic",
  centre_de_dialyse: "dialysis_center",
  centre_de_reeducation: "rehabilitation_center",
  centre_medical: "medical_center",
  laboratoire: "laboratory",
  "centre_d'imagerie": "imaging_center",
  ehpad: "nursing_home",
  groupe_hospitalier: "hospital_group",
  ecole: "school",
  organisme_public: "public_body",
  entreprise: "company",
  societe: "company",
};

const NATURAL_PERSON_WORDS = new Set([
  "personne",
  "personne_physique",
  "particulier",
  "medecin",
  "praticien",
  "cabinet_individuel",
  "auto_entrepreneur",
  "person",
  "individual",
  "natural_person",
]);

/** Le type d'un établissement importé, ou le code du refus de la ligne. */
export function establishmentTypeOf(
  cell: string | undefined
): EstablishmentType | "type_not_legal_entity" | "type_invalid" {
  if (cell === undefined) return "type_invalid";
  const key = csvHeaderKey(cell);
  if ((ESTABLISHMENT_TYPES as readonly string[]).includes(key))
    return key as EstablishmentType;
  if (Object.hasOwn(ESTABLISHMENT_TYPE_WORDS, key))
    return ESTABLISHMENT_TYPE_WORDS[key]!;
  return NATURAL_PERSON_WORDS.has(key)
    ? "type_not_legal_entity"
    : "type_invalid";
}

/** La nature d'un contact importé : une personne (par défaut) ou une adresse générique. */
export function contactKindOf(cell: string | undefined): ContactKind | null {
  if (cell === undefined) return "person";
  const key = csvHeaderKey(cell);
  if (["person", "personne"].includes(key)) return "person";
  if (
    [
      "generic_mailbox",
      "generique",
      "adresse_generique",
      "boite_generique",
    ].includes(key)
  )
    return "generic_mailbox";
  return null;
}

/** Une date de collecte (AAAA-MM-JJ, avec l'heure en option, ou JJ/MM/AAAA), ou null. */
export function collectedAtOf(cell: string | undefined): Date | null {
  if (cell === undefined) return null;
  const french = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(cell);
  const text = french ? `${french[3]}-${french[2]}-${french[1]}` : cell;
  if (
    !/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(
      text
    )
  )
    return null;
  const date = new Date(text.length === 10 ? `${text}T00:00:00Z` : text);
  if (Number.isNaN(date.getTime())) return null;
  // Un jour qui n'existe pas (30 février) n'est pas reporté au mois suivant.
  const [year, month, day] = text.slice(0, 10).split("-").map(Number);
  const calendar = new Date(Date.UTC(year!, month! - 1, day!));
  return calendar.getUTCMonth() === month! - 1 && calendar.getUTCDate() === day
    ? date
    : null;
}
