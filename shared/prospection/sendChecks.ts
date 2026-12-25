import {
  MESSAGE_BODY_MAX_CHARS,
  MESSAGE_LANGUAGES,
  MESSAGE_SUBJECT_MAX_CHARS,
  type MessageLanguage,
} from "./constants";
import {
  buildOutgoingMessage,
  FORBIDDEN_STEMS,
  FORBIDDEN_TERMS,
  footerProblems,
  SEQUENCER_UNSUBSCRIBE_PLACEHOLDER,
  type FooterSettings,
  type OutgoingMessage,
} from "./outgoingMessage";

/**
 * Les contrôles du contenu d'un message avant son approbation et avant sa
 * transmission au séquenceur (design § 6.2, § 7.7 ; EX-M9-03, EX-M9-04,
 * ENF-12, CONF-05, CONF-20). Le site les passe à l'aperçu et à
 * l'approbation, le robot de nouveau juste avant addLead ; la base, elle,
 * décide de l'approbation, du destinataire et de la liste d'exclusion
 * (send_allowed). Tous les écarts sont rendus, pas seulement le premier :
 *  - texte brut, objet sur une ligne, longueurs, 150 mots au plus ;
 *  - aucun caractère invisible ou de contrôle, aucune balise, aucun gabarit ;
 *  - aucun lien : le jeton de désinscription du séquenceur, ajouté par le
 *    pied, est le seul lien permis dans le texte qui part, et l'adresse des
 *    droits, écrite par le pied, la seule adresse e-mail (un logiciel de
 *    messagerie rend une adresse cliquable comme un lien mailto:) ; les
 *    liens se cherchent aussi dans la forme NFKC du texte (points
 *    d'apparence ramenés au point) ;
 *  - aucun terme interdit (promesse, patients, prix, cadeau, invitation),
 *    en mot entier ou en début de mot (FORBIDDEN_STEMS) ;
 *  - aucun mot qui mêle des lettres latines et des lettres d'un autre
 *    alphabet (sosies) ;
 *  - chaque nombre du message figure, à la même valeur (partie entière et
 *    décimales), dans un fait confirmé qu'il cite, et chaque fait cité est
 *    confirmé ;
 *  - le pied peut s'écrire (signature, adresse des droits, source), ses
 *    parties réglées (signature, libellé public de la source) passent les
 *    mêmes contrôles que le texte (elles partent avec lui), et le pied
 *    entier ne porte ni balise, ni gabarit (hors le jeton qu'il ajoute), ni
 *    caractère invisible.
 * Les caractères qui imitent une lettre latine (cyrillique, grec, arménien,
 * cherokee, lisu, petites capitales…) sont lus comme elle pour les termes
 * interdits ; les chiffres d'une autre écriture (pleine chasse,
 * arabes-indiens, exposants) comptent comme des nombres. Aucun code ne
 * contient de valeur : seulement des codes.
 */

export const MESSAGE_MAX_WORDS = 150;

export const SEND_CHECK_CODES = [
  "language_invalid",
  "subject_missing",
  "subject_too_long",
  "subject_line_break",
  "body_missing",
  "body_too_long",
  "too_many_words",
  "control_character",
  "html_markup",
  "template_marker",
  "link_forbidden",
  "forbidden_term",
  "mixed_script",
  "number_without_evidence",
  "evidence_not_confirmed",
  "signature_missing",
  "rights_contact_missing",
  "source_missing",
  "footer_content",
] as const;
export type SendCheckCode = (typeof SEND_CHECK_CODES)[number];

/** Les libellés français des codes, pour l'aperçu et les refus. */
export const SEND_CHECK_LABELS: Readonly<Record<SendCheckCode, string>> = {
  language_invalid: "Langue du message inconnue",
  subject_missing: "Objet manquant",
  subject_too_long: `Objet trop long (${MESSAGE_SUBJECT_MAX_CHARS} caractères au plus)`,
  subject_line_break: "L'objet tient sur une seule ligne",
  body_missing: "Texte manquant",
  body_too_long: `Texte trop long (${MESSAGE_BODY_MAX_CHARS} caractères au plus)`,
  too_many_words: `Texte trop long (${MESSAGE_MAX_WORDS} mots au plus)`,
  control_character: "Caractère invisible ou de contrôle dans le texte",
  html_markup: "Balise dans le texte : texte brut seulement",
  template_marker:
    "Marque de gabarit dans le texte ({{ … }}) : le pied et la désinscription sont ajoutés par le code",
  link_forbidden:
    "Lien ou adresse e-mail dans le texte : aucun lien, la désinscription et l'adresse des droits sont ajoutées par le code",
  forbidden_term:
    "Terme interdit (promesse de résultat, patients, prix, avantage, cadeau ou invitation)",
  mixed_script:
    "Mot qui mêle l'alphabet latin et un autre alphabet (lettres d'apparence latine)",
  number_without_evidence:
    "Nombre absent des faits confirmés que le message cite",
  evidence_not_confirmed: "Fait cité non confirmé (à revérifier ou rejeté)",
  signature_missing: "Signature des messages non réglée",
  rights_contact_missing:
    "Adresse professionnelle pour l'exercice des droits non réglée",
  source_missing: "Source de l'adresse sans libellé public",
  footer_content:
    "Signature, libellé public de la source ou adresse des droits refusé : caractère invisible, balise, gabarit, terme interdit ou alphabets mêlés",
};

export type SendCheckEvidence = {
  status: string;
  value: string;
  excerpt?: string | null;
};

export type SendCheckInput = {
  subject: string;
  body: string;
  language: string;
  /** Les faits que le message cite (evidence_ids). */
  evidence: readonly SendCheckEvidence[];
  footer: FooterSettings;
};

export type SendCheckResult = {
  ok: boolean;
  codes: SendCheckCode[];
  /** Le message tel qu'il partirait ; null quand la langue ou le pied manquent. */
  outgoing: OutgoingMessage | null;
};

// Tabulation, saut de ligne et retour chariot permis ; les autres caractères de
// contrôle ou de format (espaces sans largeur, marques de sens d'écriture,
// étiquettes U+E0000–E007F), les séparateurs de ligne et de paragraphe, les
// caractères privés ou non attribués et les remplissages invisibles (hangûl,
// braille), non.
const INVISIBLE =
  /(?![\t\n\r])[\p{C}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0\u2800\u{E0000}-\u{E007F}]/u;
const INVISIBLE_ALL = new RegExp(INVISIBLE.source, "gu");
// Un saut de ligne dans l'objet, sous toutes ses formes (un en-tête de plus).
const SUBJECT_LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/u;
const HTML_TAG = /<\s*\/?\s*[a-z!][^<>]*>/i;
// Les gabarits courants : {{ }}, {% %}, ${ }, *|…|*.
const TEMPLATE_MARKER = /\{\{|\}\}|\{%|%\}|\$\{|\*\||\|\*/;
// Un schéma (https://…) ; www., mailto: et tel: en début de mot, une lettre
// accentuée comprise (« Hôtel: » n'est pas un lien).
const SCHEME_LINK =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/|(?<![\p{L}\p{N}])(?:www\.|mailto:|tel:)/iu;
// Une adresse bien formée seulement : le domaine s'arrête au premier caractère
// qu'un nom de domaine ne porte pas (virgule, deux-points, guillemet, crochet,
// barre, points de suspension…), comme le lit un logiciel de messagerie ; ce
// qui suit reste lu, et un domaine collé à l'adresse reste un lien.
const EMAIL_ADDRESS =
  /[^\s<>()@,;:"'`[\]|\\]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
// Un nom de domaine nu (clinique.fr, exemple.co.uk/page), qu'un logiciel de
// messagerie rend cliquable, même collé (avant ou après) à un tiret, un point
// ou un souligné.
const BARE_DOMAIN =
  /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,24}(?![\p{L}\p{N}])/u;
// Les points d'apparence qui restent après la forme NFKC (point idéographique),
// lus comme un point de nom de domaine.
const DOT_LOOKALIKES = /[\u3002\uFF61]/gu;
// La partie locale d'une adresse des droits : lettres, chiffres, point, plus, tiret, souligné.
const RIGHTS_LOCAL_PART = /^[a-z0-9._+-]+@[^@\s]+$/i;
// Un chiffre d'une autre écriture que 0-9, après la forme NFKC (qui ramène
// déjà les chiffres pleine chasse et les exposants à 0-9).
const OTHER_DIGIT = /(?![0-9])\p{Nd}/u;

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const STUCK_PLACEHOLDER = new RegExp(
  `\\S${escapeRegExp(SEQUENCER_UNSUBSCRIBE_PLACEHOLDER)}|${escapeRegExp(SEQUENCER_UNSUBSCRIBE_PLACEHOLDER)}(?!\\s|$)`
);

/**
 * Les lettres cyrilliques, grecques, arméniennes, cherokees, lisus,
 * syllabiques ou latines rares qui imitent une lettre latine (après la mise
 * en minuscules), lues comme elle pour les termes interdits : « раtients »
 * écrit avec un р et un а cyrilliques reste « patients ». La table couvre
 * les sosies de lettres de server/guardrails/externalText.ts (qui n'importe
 * rien hors de Node, et garde la sienne). Ici, par point de code.
 */
const LOOKALIKE_LETTERS: ReadonlyArray<readonly [number, string]> = [
  // Cyrillique : а в с ԁ е һ н і ј к ӏ м о р ԛ г ѕ т у х ԝ п ь
  [0x0430, "a"],
  [0x0432, "b"],
  [0x0441, "c"],
  [0x0501, "d"],
  [0x0435, "e"],
  [0x04bb, "h"],
  [0x043d, "h"],
  [0x0456, "i"],
  [0x0458, "j"],
  [0x043a, "k"],
  [0x04cf, "l"],
  [0x043c, "m"],
  [0x043e, "o"],
  [0x0440, "p"],
  [0x051b, "q"],
  [0x0433, "r"],
  [0x0455, "s"],
  [0x0442, "t"],
  [0x0443, "y"],
  [0x0445, "x"],
  [0x051d, "w"],
  [0x043f, "n"],
  [0x044c, "b"],
  // Grec : α β ε η ι κ ν ο ρ τ υ χ γ ω ϲ
  [0x03b1, "a"],
  [0x03b2, "b"],
  [0x03b5, "e"],
  [0x03b7, "n"],
  [0x03b9, "i"],
  [0x03ba, "k"],
  [0x03bd, "v"],
  [0x03bf, "o"],
  [0x03c1, "p"],
  [0x03c4, "t"],
  [0x03c5, "u"],
  [0x03c7, "x"],
  [0x03b3, "y"],
  [0x03c9, "w"],
  [0x03f2, "c"],
  // Latin rare : ɑ ı ɩ ɪ ʀ ᴀ ᴄ ᴅ ᴇ ᴏ ᴘ ᴛ ꜱ
  [0x0251, "a"],
  [0x0131, "i"],
  [0x0269, "i"],
  [0x026a, "i"],
  [0x0280, "r"],
  [0x1d00, "a"],
  [0x1d04, "c"],
  [0x1d05, "d"],
  [0x1d07, "e"],
  [0x1d0f, "o"],
  [0x1d18, "p"],
  [0x1d1b, "t"],
  [0xa731, "s"],
  // Ceux des balises du robot (externalText.ts) : ɴ օ ո σ ҽ ᑯ ᴦ, et ɡ.
  [0x0274, "n"],
  [0x0585, "o"],
  [0x0578, "n"],
  [0x03c3, "o"],
  [0x04bd, "e"],
  [0x146f, "d"],
  [0x1d26, "r"],
  [0x0261, "g"],
  // Arménien : ս ց հ ք
  [0x057d, "u"],
  [0x0581, "g"],
  [0x0570, "h"],
  [0x0584, "p"],
  // Signes de multiplication : × ⨯
  [0x00d7, "x"],
  [0x2a2f, "x"],
];
/** Cherokee : les capitales (U+13A0…) ; leurs minuscules (U+AB70…), que la mise en minuscules donne, s'en déduisent. */
const CHEROKEE_LETTERS: ReadonlyArray<readonly [number, string]> = [
  [0x13aa, "a"],
  [0x13f4, "b"],
  [0x13df, "c"],
  [0x13a0, "d"],
  [0x13ac, "e"],
  [0x13c0, "g"],
  [0x13bb, "h"],
  [0x13a5, "i"],
  [0x13ab, "j"],
  [0x13e6, "k"],
  [0x13de, "l"],
  [0x13b7, "m"],
  [0x13e2, "p"],
  [0x13a1, "r"],
  [0x13da, "s"],
  [0x13a2, "t"],
  [0x13d9, "v"],
  [0x13b3, "w"],
  [0x13c3, "z"],
];
/** Lisu : ꓮ ꓐ ꓚ ꓓ ꓰ ꓝ ꓖ ꓧ ꓲ ꓙ ꓗ ꓡ ꓟ ꓠ ꓳ ꓑ ꓣ ꓢ ꓔ ꓴ ꓦ ꓪ ꓫ ꓬ ꓜ (sans minuscules). */
const LISU_LETTERS: ReadonlyArray<readonly [number, string]> = [
  [0xa4ee, "a"],
  [0xa4d0, "b"],
  [0xa4da, "c"],
  [0xa4d3, "d"],
  [0xa4f0, "e"],
  [0xa4dd, "f"],
  [0xa4d6, "g"],
  [0xa4e7, "h"],
  [0xa4f2, "i"],
  [0xa4d9, "j"],
  [0xa4d7, "k"],
  [0xa4e1, "l"],
  [0xa4df, "m"],
  [0xa4e0, "n"],
  [0xa4f3, "o"],
  [0xa4d1, "p"],
  [0xa4e3, "r"],
  [0xa4e2, "s"],
  [0xa4d4, "t"],
  [0xa4f4, "u"],
  [0xa4e6, "v"],
  [0xa4ea, "w"],
  [0xa4eb, "x"],
  [0xa4ec, "y"],
  [0xa4dc, "z"],
];
const LOOKALIKES = new Map<string, string>(
  [
    ...LOOKALIKE_LETTERS,
    ...CHEROKEE_LETTERS,
    ...CHEROKEE_LETTERS.map(
      ([code, letter]) => [code - 0x13a0 + 0xab70, letter] as const
    ),
    ...LISU_LETTERS,
  ].map(([code, letter]) => [String.fromCodePoint(code), letter])
);

// Un mot (lettres, marques, chiffres) qui mêle des lettres latines et d'autres lettres.
const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const LATIN_LETTER = /\p{Script=Latin}/u;
const OTHER_LETTER = /(?!\p{Script=Latin})\p{L}/u;

/** Vrai quand un mot du texte (forme NFKC) mêle l'alphabet latin et un autre. */
function hasMixedScriptWord(text: string): boolean {
  for (const [word] of text.normalize("NFKC").matchAll(WORD))
    if (LATIN_LETTER.test(word) && OTHER_LETTER.test(word)) return true;
  return false;
}

/** Un sosie ramené à sa lettre latine, tel quel ou en minuscule. */
const unLookalike = (text: string) =>
  Array.from(
    text,
    char => LOOKALIKES.get(char) ?? LOOKALIKES.get(char.toLowerCase()) ?? char
  ).join("");

/**
 * Sans accents, casse ni caractère invisible ; les sosies ramenés à la lettre
 * latine, avant et après la forme NFKD (qui change certains d'entre eux : ϲ
 * devient ς) ; les espaces ramenés à un seul.
 */
function fold(text: string): string {
  return unLookalike(
    unLookalike(text)
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(INVISIBLE_ALL, "")
      .toLowerCase()
  ).replace(/\s+/g, " ");
}

/** Un terme en mot entier, ou un début de mot ; un symbole (€, $) partout. */
const termPattern = (term: string, stem: boolean) =>
  /^[\p{L}\p{N} ]+$/u.test(term)
    ? new RegExp(
        `(?<![\\p{L}\\p{N}])${escapeRegExp(term)}${stem ? "" : "(?![\\p{L}\\p{N}])"}`,
        "u"
      )
    : new RegExp(escapeRegExp(term), "u");

const FORBIDDEN_PATTERNS = [
  ...[...new Set([...FORBIDDEN_TERMS.fr, ...FORBIDDEN_TERMS.en].map(fold))].map(
    term => termPattern(term, false)
  ),
  ...[...new Set([...FORBIDDEN_STEMS.fr, ...FORBIDDEN_STEMS.en].map(fold))].map(
    term => termPattern(term, true)
  ),
];

/** La valeur d'un nombre : partie entière sans zéro de tête, décimales sans zéro final (« 19,9 »). */
function numberValue(integer: string, decimals: string): string {
  const whole = integer.replace(/^0+(?=\d)/, "");
  const fraction = decimals.replace(/0+$/, "");
  return fraction ? `${whole},${fraction}` : whole;
}

/**
 * Les valeurs qu'un nombre écrit peut avoir : sans décimales quand chaque
 * séparateur groupe des milliers (« 1 200 », « 1.200 », « 1,200 » : 1200),
 * et avec, quand le dernier séparateur est un point ou une virgule qui ne
 * groupe pas aussi des milliers (« 19,90 » : 19,9 ; « 1,200 » : aussi 1,2).
 */
function valuesOf(written: string): string[] {
  const parts = written.split(/([ \u00A0\u202F.,])/);
  const groups = parts.filter((_, index) => index % 2 === 0);
  const separators = parts.filter((_, index) => index % 2 === 1);
  const values = new Set<string>();
  if (groups.slice(1).every(group => group.length === 3))
    values.add(numberValue(groups.join(""), ""));
  const last = separators.at(-1);
  const head = groups.slice(0, -1);
  if (
    (last === "." || last === ",") &&
    !separators.slice(0, -1).includes(last) &&
    head.slice(1).every(group => group.length === 3)
  )
    values.add(numberValue(head.join(""), groups.at(-1)!));
  return [...values];
}

/**
 * Les nombres d'un texte, chacun avec ses valeurs possibles, lus après la
 * forme NFKC : les chiffres pleine chasse et les exposants y deviennent 0-9.
 */
function numbersOf(text: string): string[][] {
  return [
    ...text
      .normalize("NFKC")
      .matchAll(/\d+(?:[ \u00A0\u202F.,]\d{3})*(?:[.,]\d+)?/g),
  ].map(match => valuesOf(match[0]));
}

type ContentProblem =
  | "control_character"
  | "html_markup"
  | "template_marker"
  | "forbidden_term"
  | "mixed_script";

/** Les écarts de contenu d'un texte écrit par une personne : invisibles, balises, gabarits, termes interdits, alphabets mêlés. */
function contentProblems(text: string): ContentProblem[] {
  const problems: ContentProblem[] = [];
  if (INVISIBLE.test(text)) problems.push("control_character");
  if (HTML_TAG.test(text)) problems.push("html_markup");
  if (TEMPLATE_MARKER.test(text)) problems.push("template_marker");
  const folded = fold(text);
  if (FORBIDDEN_PATTERNS.some(pattern => pattern.test(folded)))
    problems.push("forbidden_term");
  if (hasMixedScriptWord(text)) problems.push("mixed_script");
  return problems;
}

/** Un lien dans ce texte-ci, tel quel : le jeton mis à part, les adresses permises aussi. */
function linkIn(text: string, allowed: ReadonlySet<string>): boolean {
  // Le jeton se tient seul, en fin de ligne ou suivi d'une espace : collé à du texte, il forme un autre lien.
  if (STUCK_PLACEHOLDER.test(text)) return true;
  const rest = text.split(SEQUENCER_UNSUBSCRIBE_PLACEHOLDER).join(" ");
  if (SCHEME_LINK.test(rest)) return true;
  // Une adresse e-mail autre que celles permises (celle des droits, dans le pied) est un lien mailto:.
  let otherAddress = false;
  const withoutAddresses = rest.replace(EMAIL_ADDRESS, address => {
    if (!allowed.has(address.toLowerCase())) otherAddress = true;
    return " ";
  });
  return otherAddress || BARE_DOMAIN.test(withoutAddresses);
}

/**
 * Vrai quand le texte qui part contient un lien autre que le jeton de
 * désinscription, ou une adresse e-mail autre que `allowedAddresses`
 * (l'adresse des droits, que le pied écrit) ; tel quel et sous sa forme
 * NFKC, les points d'apparence lus comme des points.
 */
export function hasForbiddenLink(
  text: string,
  allowedAddresses: readonly string[] = []
): boolean {
  const allowed = new Set(
    allowedAddresses.map(address => address.trim().toLowerCase())
  );
  return (
    linkIn(text, allowed) ||
    linkIn(text.normalize("NFKC").replace(DOT_LOOKALIKES, "."), allowed)
  );
}

/**
 * Vrai quand une partie réglée du pied (signature des messages, libellé
 * public d'une source) ne peut pas partir dans un message : caractère
 * invisible, balise, gabarit, terme interdit ou lien. control.setSettings
 * et le registre des sources la refusent avant qu'elle ne serve.
 */
export function isRefusedFooterText(text: string): boolean {
  return contentProblems(text).length > 0 || hasForbiddenLink(text);
}

/**
 * Vrai quand l'adresse des droits ne peut pas partir dans le pied : sa
 * partie locale porte autre chose que des lettres, chiffres, point, plus,
 * tiret ou souligné (une marque de gabarit du séquenceur, par exemple), ou
 * un caractère invisible. control.setSettings la refuse avant qu'elle ne
 * serve.
 */
export function isRefusedRightsContactEmail(value: string): boolean {
  const email = value.trim();
  return (
    !RIGHTS_LOCAL_PART.test(email) ||
    INVISIBLE.test(email) ||
    TEMPLATE_MARKER.test(email) ||
    HTML_TAG.test(email)
  );
}

export function sendChecks(input: SendCheckInput): SendCheckResult {
  const codes = new Set<SendCheckCode>();
  const subject = input.subject;
  const body = input.body;
  const language = (MESSAGE_LANGUAGES as readonly string[]).includes(
    input.language
  )
    ? (input.language as MessageLanguage)
    : null;
  if (language === null) codes.add("language_invalid");

  if (subject.trim().length === 0) codes.add("subject_missing");
  if (subject.length > MESSAGE_SUBJECT_MAX_CHARS) codes.add("subject_too_long");
  if (SUBJECT_LINE_BREAK.test(subject)) codes.add("subject_line_break");
  if (body.trim().length === 0) codes.add("body_missing");
  if (body.length > MESSAGE_BODY_MAX_CHARS) codes.add("body_too_long");
  const words = body
    .split(/\s+/)
    .filter(word => /[\p{L}\p{N}]/u.test(word)).length;
  if (words > MESSAGE_MAX_WORDS) codes.add("too_many_words");

  const written = `${subject}\n${body}`;
  for (const problem of contentProblems(written)) codes.add(problem);
  if (hasForbiddenLink(written)) codes.add("link_forbidden");

  if (input.evidence.some(fact => fact.status !== "confirmed"))
    codes.add("evidence_not_confirmed");
  const known = new Set(
    input.evidence
      .filter(fact => fact.status === "confirmed")
      .flatMap(fact => numbersOf(`${fact.value} ${fact.excerpt ?? ""}`).flat())
  );
  if (
    numbersOf(written).some(
      values => !values.some(value => known.has(value))
    ) ||
    OTHER_DIGIT.test(written.normalize("NFKC"))
  )
    codes.add("number_without_evidence");

  for (const problem of footerProblems(input.footer)) codes.add(problem);
  // Les parties réglées du pied partent avec le texte : mêmes contrôles (les
  // mentions légales et le jeton, écrits par le code, n'en relèvent pas).
  const settled = [input.footer.senderSignature, input.footer.sourceLabel]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
  if (contentProblems(settled).length > 0) codes.add("footer_content");
  const rights = input.footer.rightsContactEmail?.trim() ?? "";
  if (rights && isRefusedRightsContactEmail(rights))
    codes.add("footer_content");
  const outgoing =
    language === null
      ? null
      : buildOutgoingMessage({ subject, body, language, ...input.footer });
  if (outgoing) {
    // Le pied entier, tel qu'il part : ni balise, ni gabarit hors le seul jeton qu'il ajoute, ni invisible.
    const footer = outgoing.text
      .slice(body.trimEnd().length)
      .replace(SEQUENCER_UNSUBSCRIBE_PLACEHOLDER, " ");
    if (
      INVISIBLE.test(footer) ||
      HTML_TAG.test(footer) ||
      TEMPLATE_MARKER.test(footer)
    )
      codes.add("footer_content");
    // Le texte qui part, pied compris : le jeton de désinscription y est le
    // seul lien, l'adresse des droits la seule adresse.
    if (
      hasForbiddenLink(
        `${outgoing.subject}\n${outgoing.text}`,
        rights ? [rights] : []
      )
    )
      codes.add("link_forbidden");
  }

  const ordered = SEND_CHECK_CODES.filter(code => codes.has(code));
  return { ok: ordered.length === 0, codes: ordered, outgoing };
}
