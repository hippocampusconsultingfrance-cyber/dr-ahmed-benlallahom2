/**
 * EX-M4-02, IA-04: a fact counts only if its quote is found, by the code, in
 * the text it cites, contains the value claimed and does not negate it. These
 * checks were the CV analysis's (server/recruitmentAnalysis.ts, which still
 * gives them under their former names); they are shared here by the site and
 * the robot, which also needs the place of the quote in a stored page
 * (locateQuote) and Arabic read without its short vowels (foldArabicMarks,
 * off by default, so the site reads as before). Pure functions: this module
 * imports nothing (isolation.test.ts).
 */

export type EvidenceTextOptions = {
  /**
   * Read Arabic without its short vowels and other harakat (U+064B–U+065F),
   * superscript alef (U+0670) and tatweel (U+0640), as the specialty search
   * does (audit, « Règles de la vérification »). Off for the site.
   */
  foldArabicMarks?: boolean;
  /**
   * Also read the negations the CV check leaves aside, for the robot's
   * stored pages (EX-M4-02): « ni », « nor », « neither », « cannot », an
   * English « n't » (« isn't » reads « isn t »), « plus », « guère »,
   * « point », « rien » or « nullement » after « ne » or « n' » (not
   * « plus que »), and a negation written inside the claimed value itself.
   * Off for the site.
   */
  strictNegation?: boolean;
};

/** Prevent document-controlled text from impersonating our trusted page boundaries. */
export const escapePageMarkers = (value: string): string =>
  value.replace(/\[PAGE\s+(\d+)\]/gi, "[DOCUMENT PAGE $1]");

// eslint-disable-next-line no-misleading-character-class -- each sign is removed alone, tatweel and marks: none is read with the one before it
const ARABIC_MARKS = /[\u0640\u064b-\u065f\u0670]/g;

/** A text without accents, in lower case, before its separators are read: see normalizeEvidenceText. */
function foldEvidenceText(value: string, options: EvidenceTextOptions) {
  const unaccented = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  return (
    options.foldArabicMarks ? unaccented.replace(ARABIC_MARKS, "") : unaccented
  ).toLocaleLowerCase();
}

// Arabic (، ؛ ؟) and Chinese (、 。 《 》 「 」…) punctuation separates words too (INTL-02).
const EVIDENCE_SEPARATOR_CLASS =
  /[\s.,;:!?()[\]{}'"«»“”‘’/\\|_+=*•·—–\-،؛؟、。《》「」『』【】]/.source;
/** A run of separators, which normalizeEvidenceText reads as one space. */
const EVIDENCE_SEPARATORS = new RegExp(`${EVIDENCE_SEPARATOR_CLASS}+`, "g");
/** One separator: the same class, so that locateQuote's offsets follow normalizeEvidenceText. */
const EVIDENCE_SEPARATOR = new RegExp(`^${EVIDENCE_SEPARATOR_CLASS}$`);

/** A text as quotes are compared: without accents or case, each run of blanks and punctuation one space. */
export const normalizeEvidenceText = (
  value: string,
  options: EvidenceTextOptions = {}
) => foldEvidenceText(value, options).replace(EVIDENCE_SEPARATORS, " ").trim();

/** Chinese and Japanese write words without spaces: a value with ideographs is looked up as is (INTL-02). */
export const UNSPACED_SCRIPT =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** An ideograph is a word: four of them ("麻醉医师") cite as much as six Latin letters. */
const quoteIsLongEnough = (normalizedQuote: string) =>
  normalizedQuote.length >= (UNSPACED_SCRIPT.test(normalizedQuote) ? 4 : 6);

/** The text of page `pageNumber` of a text cut by « [PAGE n] » markers, its sections joined; null when it has none. */
function pageText(sourceText: string, pageNumber: number): string | null {
  const markerPattern = /\[PAGE\s+(\d+)\]/gi;
  const markers: Array<{
    pageNumber: number;
    contentStart: number;
    markerStart: number;
  }> = [];
  let match: RegExpExecArray | null;
  while ((match = markerPattern.exec(sourceText)) !== null) {
    markers.push({
      pageNumber: Number(match[1]),
      markerStart: match.index,
      contentStart: markerPattern.lastIndex,
    });
  }
  const matchingSections = markers.flatMap((marker, markerIndex) =>
    marker.pageNumber === pageNumber
      ? [
          sourceText.slice(
            marker.contentStart,
            markers[markerIndex + 1]?.markerStart ?? sourceText.length
          ),
        ]
      : []
  );
  return matchingSections.length > 0 ? matchingSections.join("\n") : null;
}

/** The page a location names (« page 2, Expérience » → 2), read as verifyQuote reads it; null when it names none. */
export function locationPage(sourceLocation: string) {
  const pageMatch = sourceLocation.match(/\bpage\s*(\d+)\b/i);
  return pageMatch ? Number(pageMatch[1]) : null;
}

/** Whether each claimed value is written, as whole words (as is with ideographs), in the quote. */
export function evidenceContainsClaims(
  evidence: string,
  claimedValues: string[],
  options: EvidenceTextOptions = {}
) {
  const normalizedEvidence = ` ${normalizeEvidenceText(evidence, options)} `;
  const normalizedClaims = claimedValues.map(value =>
    normalizeEvidenceText(value, options)
  );
  return (
    normalizedClaims.length > 0 &&
    normalizedClaims.every(
      value =>
        (value.length >= 2 || /^\d+$/.test(value)) &&
        normalizedEvidence.includes(
          UNSPACED_SCRIPT.test(value) ? value : ` ${value} `
        )
    )
  );
}

const NEGATION_TOKENS = new Set([
  "no",
  "not",
  "never",
  "without",
  "none",
  "non",
  "sans",
  "aucun",
  "aucune",
  "pas",
  "jamais",
  "nicht",
  "kein",
  "keine",
  "ohne",
  "sin",
  "ningun",
  "ninguna",
  "nessun",
  "nessuna",
  "nunca",
  "absent",
  "missing",
  "manquant",
  "manquante",
  "unavailable",
  "expired",
  "expire",
  "expiree",
  "revoked",
  "revoque",
  "revoquee",
  "suspended",
  "suspendu",
  "suspendue",
  "lapsed",
  "perime",
  "perimee",
  "invalid",
  "invalide",
  "لا",
  "ليس",
  "ليست",
  "لست",
  "لم",
  "لن",
  "بدون",
  "دون",
  "غير",
]);
/**
 * Arabic negations that negate nothing before these words (INTL-02): غير حكومية "non-governmental"
 * (an NGO), غير ربحية "non-profit", دون / بدون انقطاع "without interruption", لا سيما "especially",
 * لا يقل عن "no less than".
 */
const NON_NEGATING_NEXT_WORDS = new Map([
  [
    "غير",
    new Set([
      "حكومية",
      "حكومي",
      "الحكومية",
      "الحكومي",
      "ربحية",
      "ربحي",
      "الربحية",
      "الربحي",
    ]),
  ],
  ["دون", new Set(["انقطاع", "توقف"])],
  ["بدون", new Set(["انقطاع", "توقف"])],
  ["لا", new Set(["سيما", "يقل", "تقل"])],
]);

/** Negations of their own with strictNegation. */
const STRICT_NEGATION_TOKENS = new Set(["ni", "nor", "neither", "cannot"]);
/** With strictNegation, the second half of « ne … plus », « n'… guère »…, after « ne » or « n' » among the three words before. */
const NE_PARTNERS = new Set(["plus", "guere", "point", "rien", "nullement"]);

/** Whether the word at `index` negates what is around it. */
function negatesAt(
  tokens: string[],
  index: number,
  options: EvidenceTextOptions = {}
) {
  const token = tokens[index]!;
  if (
    NEGATION_TOKENS.has(token) &&
    !NON_NEGATING_NEXT_WORDS.get(token)?.has(tokens[index + 1] ?? "")
  )
    return true;
  if (!options.strictNegation) return false;
  if (STRICT_NEGATION_TOKENS.has(token)) return true;
  // « isn't », « doesn't », « can't », « won't » : « t » after a word ending in « n ».
  if (token === "t" && index > 0 && /n$/.test(tokens[index - 1]!)) return true;
  // « ne … plus que » restricts (« il ne reste plus que dix lits ») : it negates nothing.
  return (
    NE_PARTNERS.has(token) &&
    !["que", "qu"].includes(tokens[index + 1] ?? "") &&
    tokens
      .slice(Math.max(0, index - 3), index)
      .some(word => word === "ne" || word === "n")
  );
}

/** Chinese negation in the few characters before a claim (无 / 没有 "without", 未 "not yet", 非 "non-", 不 "not"). */
const UNSPACED_NEGATION_BEFORE = /无|無|没有|沒有|未|非|不/;
/** …or just after it, as the Latin check looks at the words that follow: "资格：无", "：未取得", "（尚未通过）", or an expiry. */
const UNSPACED_NEGATION_AFTER =
  /无|無|没有|沒有|未|不|非|过期|過期|失效|吊销|吊銷|暂停|暫停/;
/**
 * Words that start with a negation character but negate nothing, common in medical CVs (INTL-02):
 * 无痛 "painless" (无痛分娩, 无痛胃肠镜), 无菌 "aseptic", 无创 "non-invasive", 无偿 "unpaid", 无论
 * "whatever", 无锡 (a city), 无国界医生 "Doctors Without Borders", 不同 "different", 不断 "constantly",
 * 不仅 / 不只 / 不但 "not only", 不少 "many", 不良反应 "adverse reaction", 不孕 / 不育 "infertility",
 * 不全 "insufficiency, incomplete" (心功能不全, 二尖瓣关闭不全, 宫颈机能不全, 不全骨折, 不全流产…) but
 * after a document or qualification (资格不全 "incomplete qualification", 证书不全, 资料不全…), 不适
 * "discomfort", 心律不齐 "arrhythmia", 不稳定 "unstable", 不限于 "not limited to", 不懈 "untiring", 未来
 * "future", 非常 "very", 非洲 "Africa", 非典 "SARS", 非营利 / 非政府 "non-profit / non-governmental".
 */
const UNSPACED_NON_NEGATIONS =
  /无痛|無痛|无菌|無菌|无创|無創|无偿|無償|无论|無論|无锡|無錫|无国界|無國界|不同|不断|不斷|不仅|不僅|不只|不但|不少|不良|不孕|不育|(?<!资格|資格|资质|資質|证|證|证书|證書|证件|證件|执照|執照|资料|資料|材料|文件|信息|資訊|手续|手續)不全|不适|不適|不齐|不齊|不稳定|不穩定|不限|不懈|未来|未來|非常|非洲|非典|非营利|非營利|非政府/g;

/** The text with those words masked, at the same length. */
const maskUnspacedNonNegations = (text: string) =>
  text.replace(UNSPACED_NON_NEGATIONS, word => "·".repeat(word.length));

/** Whether nothing negates the claim of `length` characters written at `index` of a normalized text (`masked`: the same, its non-negations masked). */
function unspacedAffirmedAt(
  normalizedEvidence: string,
  masked: string,
  index: number,
  length: number,
  options: EvidenceTextOptions = {}
) {
  const start = Math.max(0, index - 12);
  const end = index + length;
  const before = normalizedEvidence.slice(start, index);
  const after = normalizedEvidence.slice(end, end + 12);
  return (
    !UNSPACED_NEGATION_BEFORE.test(
      masked.slice(start, index).trimEnd().slice(-4)
    ) &&
    !UNSPACED_NEGATION_AFTER.test(
      masked
        .slice(end, end + 12)
        .trimStart()
        .slice(0, 6)
    ) &&
    ![before.split(" "), after.split(" ")].some(tokens =>
      tokens.some((_, position) => negatesAt(tokens, position, options))
    )
  );
}

/** A claim written with ideographs, found by inclusion and checked for a nearby negation. */
function unspacedEvidenceAffirmsClaim(
  normalizedEvidence: string,
  claim: string
) {
  // Masked over the whole quote: a claim that ends in 资格, then 不全, is still 资格不全.
  const masked = maskUnspacedNonNegations(normalizedEvidence);
  for (
    let index = normalizedEvidence.indexOf(claim);
    index !== -1;
    index = normalizedEvidence.indexOf(claim, index + 1)
  ) {
    if (unspacedAffirmedAt(normalizedEvidence, masked, index, claim.length))
      return true;
  }
  return false;
}

/**
 * Whether a word among the twelve before the claim's words (`index` to
 * `end`) or the six after negates it; with strictNegation, one of the
 * claim's own words too.
 */
function negatedAround(
  tokens: string[],
  index: number,
  end: number,
  options: EvidenceTextOptions = {}
) {
  for (
    let position = Math.max(0, index - 12);
    position < Math.min(tokens.length, end + 6);
    position += 1
  ) {
    if (
      (options.strictNegation || position < index || position >= end) &&
      negatesAt(tokens, position, options)
    )
      return true;
  }
  return false;
}

/** Whether the quote affirms each claimed value: written in it, with no negation in the words around it. */
export function evidenceAffirmsClaims(
  evidence: string,
  claimedValues: string[],
  options: EvidenceTextOptions = {}
) {
  const evidenceTokens = normalizeEvidenceText(evidence, options)
    .split(" ")
    .filter(Boolean);
  return claimedValues.every(claim => {
    const normalizedClaim = normalizeEvidenceText(claim, options);
    if (UNSPACED_SCRIPT.test(normalizedClaim))
      return unspacedEvidenceAffirmsClaim(
        evidenceTokens.join(" "),
        normalizedClaim
      );
    const claimTokens = normalizedClaim.split(" ").filter(Boolean);
    if (claimTokens.length === 0) return false;
    for (
      let index = 0;
      index <= evidenceTokens.length - claimTokens.length;
      index += 1
    ) {
      const matches = claimTokens.every(
        (token, offset) => evidenceTokens[index + offset] === token
      );
      if (!matches) continue;
      if (
        !negatedAround(
          evidenceTokens,
          index,
          index + claimTokens.length,
          options
        )
      )
        return true;
    }
    return false;
  });
}

/** The sentences (or items) of a quote that contain and affirm every claimed value. */
export function evidenceSegmentsContainingClaims(
  evidence: string,
  claimedValues: string[],
  splitCommasAndSlashes = false,
  splitConjunctions = false,
  options: EvidenceTextOptions = {}
) {
  const sentenceSeparated = evidence.replace(/([.!?])\s+/g, "$1\n");
  const entitySeparated = splitConjunctions
    ? sentenceSeparated.replace(
        /\b(?:and|et|und|y|puis|then|ensuite|followed\s+by)\b/gi,
        "\n"
      )
    : sentenceSeparated;
  const separator = splitCommasAndSlashes ? /[\r\n;,/•·|]+/ : /[\r\n;•·|]+/;
  return entitySeparated
    .split(separator)
    .map(segment => segment.trim())
    .filter(
      segment =>
        segment.length > 0 &&
        evidenceContainsClaims(segment, claimedValues, options) &&
        evidenceAffirmsClaims(segment, claimedValues, options)
    );
}

/** Confirm that the quote exists in the source text and that any cited page was actually extracted. */
export function verifyQuote(
  evidence: string,
  sourceLocation: string,
  sourceText: string,
  options: EvidenceTextOptions = {}
) {
  const normalizedEvidence = normalizeEvidenceText(evidence, options);
  if (!quoteIsLongEnough(normalizedEvidence)) return false;
  const pageMatch = sourceLocation.match(/\bpage\s*(\d+)\b/i);
  const sourceHasPageMarkers = /\[PAGE\s+\d+\]/i.test(sourceText);
  if (sourceHasPageMarkers && !pageMatch) return false;
  const scopedSource = pageMatch
    ? pageText(sourceText, Number(pageMatch[1]))
    : sourceText;
  return (
    scopedSource !== null &&
    normalizeEvidenceText(scopedSource, options).includes(normalizedEvidence)
  );
}

/**
 * The places of a quote read at most (IA04-R41): far more than a text writes
 * the same quote, few enough that comparing the 80 quotes the AI may give,
 * two by two, stays a matter of milliseconds.
 */
const QUOTE_PLACES_READ = 1_000;

/** A character with the marks that follow it (or marks at the start of a text): what the offsets of locateQuote never cut. */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;

/**
 * `value` normalized as normalizeEvidenceText does, read one cluster at a
 * time, with for each character of `text` the part of `value` it was read
 * from (`starts`, `ends`); a space stands for the whole run of separators it
 * replaces.
 */
function normalizedWithOffsets(value: string, options: EvidenceTextOptions) {
  let text = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let separatorRun: { start: number; end: number } | null = null;
  const folds = new Map<string, string>();
  for (const cluster of value.matchAll(CLUSTER)) {
    const start = cluster.index;
    const end = start + cluster[0].length;
    let fold = folds.get(cluster[0]);
    if (fold === undefined) {
      fold = foldEvidenceText(cluster[0], options);
      folds.set(cluster[0], fold);
    }
    for (const character of fold) {
      if (EVIDENCE_SEPARATOR.test(character)) {
        // Leading separators are trimmed, as are trailing ones (never written).
        if (separatorRun) separatorRun.end = end;
        else if (text) separatorRun = { start, end };
        continue;
      }
      if (separatorRun) {
        text += " ";
        starts.push(separatorRun.start);
        ends.push(separatorRun.end);
        separatorRun = null;
      }
      text += character;
      for (let unit = 0; unit < character.length; unit += 1) {
        starts.push(start);
        ends.push(end);
      }
    }
  }
  return { text, starts, ends };
}

/** Where a quote lies in a text: `text.slice(start, end)` is the passage it cites. */
export type QuoteLocation = { start: number; end: number };

/** Where the « [PAGE n] » markers of a text lie, read as verifyQuote reads them. */
const pageMarkerSpans = (text: string) =>
  Array.from(
    text.matchAll(/\[PAGE\s+\d+\]/gi),
    match => [match.index, match.index + match[0].length] as const
  );

/**
 * EX-M4-02: where `quote` is written in `text` (a stored page), compared as
 * verifyQuote compares them (accents, case, punctuation and blanks aside;
 * Arabic short vowels too with foldArabicMarks), the first of its first
 * QUOTE_PLACES_READ places whose passage reads as the quote; null when it is
 * not there or too short (six characters, four with ideographs). The offsets
 * never cut a character from its accents. They come from reading the text
 * one cluster at a time: when that reading differs from the reading of the
 * whole text (a Greek capital sigma, lowercased by its context), they could
 * be wrong, and the answer is null. In a text cut by « [PAGE n] » markers (a
 * PDF's pages joined), a passage lies inside one page, as verifyQuote reads
 * them: never over a marker (it would straddle two pages, or cite the marker)
 * nor before the first one (in no page). So a passage found in page n is one
 * verifyQuote accepts for « page n ».
 */
export function locateQuote(
  text: string,
  quote: string,
  options: EvidenceTextOptions = {}
): QuoteLocation | null {
  const normalizedQuote = normalizeEvidenceText(quote, options);
  if (!quoteIsLongEnough(normalizedQuote)) return null;
  const normalized = normalizedWithOffsets(text, options);
  if (normalized.text !== normalizeEvidenceText(text, options)) return null;
  const markers = pageMarkerSpans(text);
  for (
    let index = normalized.text.indexOf(normalizedQuote), read = 0;
    index !== -1 && read < QUOTE_PLACES_READ;
    index = normalized.text.indexOf(normalizedQuote, index + 1), read += 1
  ) {
    const start = normalized.starts[index]!;
    const end = normalized.ends[index + normalizedQuote.length - 1]!;
    if (
      markers.length > 0 &&
      (start < markers[0]![1] ||
        markers.some(
          ([markerStart, markerEnd]) => markerStart < end && start < markerEnd
        ))
    )
      continue;
    // A place that starts or ends inside what one character reads as (« ﬁ » read « fi ») cites more than the quote.
    if (
      normalizeEvidenceText(text.slice(start, end), options) === normalizedQuote
    )
      return { start, end };
  }
  return null;
}

/**
 * The places of a claimed value in a quote, found as evidenceContainsClaims
 * finds it (whole words; as is with ideographs), the first
 * QUOTE_PLACES_READ of them: `evidence.slice(start, end)` is the value as
 * the quote writes it, accents and marks included, never the claim's own
 * spelling. None when the reading one cluster at a time differs from the
 * reading of the whole quote (see locateQuote).
 */
export function claimPlaces(
  evidence: string,
  claim: string,
  options: EvidenceTextOptions = {}
): QuoteLocation[] {
  const normalizedClaim = normalizeEvidenceText(claim, options);
  if (!(normalizedClaim.length >= 2 || /^\d+$/.test(normalizedClaim)))
    return [];
  const normalized = normalizedWithOffsets(evidence, options);
  if (normalized.text !== normalizeEvidenceText(evidence, options)) return [];
  const unspaced = UNSPACED_SCRIPT.test(normalizedClaim);
  const padded = ` ${normalized.text} `;
  const needle = unspaced ? normalizedClaim : ` ${normalizedClaim} `;
  const places: QuoteLocation[] = [];
  for (
    let index = padded.indexOf(needle);
    index !== -1 && places.length < QUOTE_PLACES_READ;
    index = padded.indexOf(needle, index + 1)
  ) {
    // The claim's first character in the normalized text: the padding adds one space before it.
    const first = unspaced ? index - 1 : index;
    const start = normalized.starts[first]!;
    const end = normalized.ends[first + normalizedClaim.length - 1]!;
    if (
      normalizeEvidenceText(evidence.slice(start, end), options) ===
      normalizedClaim
    )
      places.push({ start, end });
  }
  return places;
}

/** Around a place, the characters read for a negation: far more than twelve words before and six after. */
const AROUND_CHARS = 400;

/**
 * Whether `text` (a stored page) affirms what is written at `place`: no
 * negation among the twelve words before it or the six after it (for
 * ideographs, in the characters just before or after it), as
 * evidenceAffirmsClaims reads a quote, but read in the whole text, so that a
 * quote that starts after its negation does not hide it. A word cut by the
 * window read is not read.
 */
export function evidenceAffirmsClaimAt(
  text: string,
  place: QuoteLocation,
  options: EvidenceTextOptions = {}
): boolean {
  const from = Math.max(0, place.start - AROUND_CHARS);
  const to = Math.min(text.length, place.end + AROUND_CHARS);
  const around = text.slice(from, to);
  const normalized = normalizedWithOffsets(around, options);
  if (normalized.text !== normalizeEvidenceText(around, options)) return false;
  const claim = normalizeEvidenceText(
    text.slice(place.start, place.end),
    options
  );
  const index = normalized.starts.findIndex(
    start => start >= place.start - from
  );
  if (
    !claim ||
    index < 0 ||
    normalized.text.slice(index, index + claim.length) !== claim
  )
    return false;
  if (UNSPACED_SCRIPT.test(claim))
    return unspacedAffirmedAt(
      normalized.text,
      maskUnspacedNonNegations(normalized.text),
      index,
      claim.length,
      options
    );
  const tokens = normalized.text.split(" ");
  if (from > 0) tokens[0] = "";
  if (to < text.length) tokens[tokens.length - 1] = "";
  const first = normalized.text.slice(0, index).split(" ").length - 1;
  return !negatedAround(
    tokens,
    first,
    first + claim.split(" ").length,
    options
  );
}

/**
 * Where a normalized quote is written in the normalized text, the start of
 * each place in order, the first QUOTE_PLACES_READ of them: `all` tells
 * whether these are all of them.
 */
export function quotePlaces(text: string, quote: string) {
  const starts: number[] = [];
  let index = quote ? text.indexOf(quote) : -1;
  for (
    ;
    index !== -1 && starts.length < QUOTE_PLACES_READ;
    index = text.indexOf(quote, index + 1)
  )
    starts.push(index);
  return { starts, length: quote.length, all: index === -1 };
}

export type QuotePlaces = ReturnType<typeof quotePlaces>;

/**
 * Whether one of the places read of `quote` overlaps no place of `other`, all
 * of whose places must be known: otherwise one of those not read could be
 * the one it overlaps. Both are in order and each quote's places have one
 * length, so one pass over each does: the places of `other` that end before
 * one of `quote` begins end before the next ones too.
 */
function placeOutside(quote: QuotePlaces, other: QuotePlaces) {
  if (!other.all) return false;
  let next = 0;
  for (const start of quote.starts) {
    while (
      next < other.starts.length &&
      other.starts[next]! + other.length <= start
    )
      next += 1;
    if (
      next === other.starts.length ||
      other.starts[next]! >= start + quote.length
    )
      return true;
  }
  return false;
}

/**
 * Two different quotes written in two places of the text (IA-04): one of them
 * is written somewhere that overlaps no place of the other. A header repeated
 * on each page, cited whole for one field and in part (or overlapping) for the
 * other, overlaps itself on every page: it stays one quote. A quote written
 * more than QUOTE_PLACES_READ times is apart from another only by one of its
 * places read that overlaps none of the other's (IA04-R41).
 */
export function quotesAreApart(left: QuotePlaces, right: QuotePlaces) {
  return (
    left.starts.length > 0 &&
    right.starts.length > 0 &&
    (placeOutside(left, right) || placeOutside(right, left))
  );
}
