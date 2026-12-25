import { foldAdminSearchText } from "../../../shared/adminSearchFolding";

/**
 * La règle provisoire des conditions d'utilisation (CONF-09, décision du
 * propriétaire OD-17, à confirmer par l'avocat) : le lecteur lit au plus deux
 * pages de conditions ou de mentions légales du site (repérées par le texte
 * ou l'adresse du lien), avant toute autre page ; une phrase qui interdit
 * (« interdit », « prohibited », « يحظر »…) et vise la collecte automatisée
 * (« robot », « aspiration », « scraping », « زاحف »…) bloque le domaine :
 * aucune page de ce site n'est gardée, et l'alerte `tos_blocked_domain` le
 * signale au propriétaire. Les mots sont comparés repliés (accents, voyelles
 * brèves de l'arabe, casse) ; une simple réserve de reproduction (« toute
 * reproduction est interdite ») ne bloque pas. Des mots-clés laissent passer
 * des faux positifs et des faux négatifs (design, risques).
 */

export const TERMS_PAGES_MAX = 2;

/** Texte replié pour la comparaison : accents, voyelles brèves et casse retirés, blancs simplifiés. */
export function foldTermsText(value: string): string {
  return foldAdminSearchText(value)
    .toLowerCase()
    .replace(/[\u2019\u2018`´]/g, "'")
    .replace(/\s+/g, " ");
}

const fold = (words: readonly string[]) => words.map(foldTermsText);

/** Textes de lien d'une page de conditions, du plus utile au moins utile. */
const TERMS_LINK_TEXTS = fold([
  "conditions générales d'utilisation",
  "conditions d'utilisation",
  "conditions generales",
  "cgu",
  "terms of use",
  "terms of service",
  "terms and conditions",
  "terms & conditions",
  "شروط الاستخدام",
  "الشروط والأحكام",
  "الشروط و الأحكام",
  "اتفاقية الاستخدام",
  "mentions légales",
  "legal notice",
  "legal notices",
  "imprint",
  "إشعار قانوني",
  "إخلاء المسؤولية",
]);

/** Morceaux d'adresse d'une page de conditions. */
const TERMS_LINK_PATHS = [
  /\/(?:cgu|cgv-cgu|conditions[-_]generales[-_]d?[-_]?utilisation|conditions[-_]d[-_]?utilisation|conditions[-_]generales)(?:[/.?#-]|$)/i,
  /\/(?:terms|terms[-_]of[-_](?:use|service)|terms[-_]and[-_]conditions|tos)(?:[/.?#-]|$)/i,
  /\/(?:mentions[-_]legales|legal[-_]notice|legal|imprint)(?:[/.?#-]|$)/i,
];

/** Le rang d'un lien de conditions (0 le plus utile), ou null. */
export function termsLinkRank(text: string, href: string): number | null {
  const folded = foldTermsText(text).trim();
  const index = TERMS_LINK_TEXTS.findIndex(
    words => folded === words || (folded.length <= 80 && folded.includes(words))
  );
  if (index !== -1) return index;
  const path = (() => {
    try {
      return decodeURIComponent(
        new URL(href, "https://site.invalid/").pathname
      );
    } catch {
      return "";
    }
  })();
  const pathIndex = TERMS_LINK_PATHS.findIndex(pattern => pattern.test(path));
  return pathIndex === -1 ? null : TERMS_LINK_TEXTS.length + pathIndex;
}

/** Les mots d'interdiction, par langue. */
const PROHIBITIONS: Record<"fr" | "en" | "ar", readonly string[]> = {
  fr: fold([
    "interdit",
    "interdite",
    "interdits",
    "interdites",
    "interdiction",
    "interdisons",
    "prohibe",
    "prohibee",
    "prohibes",
    "prohibees",
    "proscrit",
    "proscrite",
    "proscrits",
    "proscrites",
    "n'est pas autorise",
    "ne sont pas autorises",
    "non autorise",
    "sans autorisation",
    "sans l'autorisation",
    "sans l'accord",
    "s'interdit",
    "vous vous engagez a ne pas",
    "s'engage a ne pas",
    "reserve",
    "reservee",
    "reserves",
    "reservees",
    "s'oppose",
    "s'opposent",
  ]),
  en: fold([
    "prohibited",
    "forbidden",
    "not permitted",
    "not allowed",
    "may not",
    "must not",
    "shall not",
    "agree not to",
    "without prior written",
    "without our prior",
    "without the prior",
    "without our express",
    "opt out",
    "opts out",
    "opted out",
    "reserve",
    "reserves",
    "reserved",
  ]),
  ar: fold([
    "يحظر",
    "يُحظر",
    "محظور",
    "يمنع",
    "يُمنع",
    "ممنوع",
    "لا يجوز",
    "لا يسمح",
    "غير مسموح",
    "غير مصرح",
    "دون إذن",
    "بدون إذن",
    "دون موافقة",
  ]),
};

/** Les mots de la collecte automatisée, par langue (un mot court se compare à un mot entier). */
const AUTOMATION: Record<"fr" | "en" | "ar", readonly string[]> = {
  fr: fold([
    "robot",
    "aspiration",
    "aspirer",
    "aspirateur",
    "extraction automatique",
    "extraction automatisee",
    "extraction systematique",
    "extraction repetee",
    "extraction substantielle",
    "collecte automatique",
    "collecte automatisee",
    "moyens automatises",
    "moyen automatise",
    "outil automatise",
    "outils automatises",
    "logiciel automatise",
    "programme automatise",
    "moissonnage",
    "moissonner",
    "fouille de textes",
    "fouille de donnees",
    "fouille de texte",
    "exploration de textes",
    "scraping",
    "crawler",
    "crawling",
    "indexation automatique",
    "intelligence artificielle",
  ]),
  en: fold([
    "robot",
    "spider",
    "scraper",
    "scraping",
    "scrape",
    "crawler",
    "crawling",
    "crawl",
    "data mining",
    "text and data mining",
    "text or data mining",
    "harvest",
    "harvesting",
    "automated means",
    "automated system",
    "automated tool",
    "automated software",
    "automated process",
    "automated collection",
    "automated access",
    "automatic means",
    "artificial intelligence",
    "machine learning",
    "bot",
    "bots",
    "tdm",
  ]),
  ar: fold([
    "روبوت",
    "الروبوتات",
    "برامج آلية",
    "برامج الية",
    "وسائل آلية",
    "وسيلة آلية",
    "أدوات آلية",
    "بشكل آلي",
    "بطريقة آلية",
    "آليا",
    "زاحف",
    "الزحف",
    "كشط",
    "استخراج البيانات",
    "جمع البيانات",
    "التنقيب عن البيانات",
    "تنقيب النصوص",
    "الذكاء الاصطناعي",
  ]),
};

const LATIN = /^[a-z0-9' &-]+$/;
const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Le motif d'un mot (replié) : en arabe, une sous-chaîne (l'article et les
 * préfixes s'y collent) ; en lettres latines, un mot entier pour une
 * interdiction et un mot de 4 lettres au plus (« bot », « tdm »), le début
 * d'un mot sinon (« robot » couvre « robots », « crawl » « crawlers »).
 */
function wordPattern(word: string, stem: boolean): RegExp {
  if (!LATIN.test(word)) return new RegExp(escape(word));
  const end = stem && word.length > 4 ? "" : "(?![a-z0-9])";
  return new RegExp(`(?<![a-z0-9])${escape(word)}${end}`);
}

const patterns = (
  words: Record<"fr" | "en" | "ar", readonly string[]>,
  stem: boolean
) =>
  Object.fromEntries(
    Object.entries(words).map(([language, list]) => [
      language,
      list.map(word => wordPattern(word, stem)),
    ])
  ) as Record<"fr" | "en" | "ar", RegExp[]>;

const PROHIBITION_PATTERNS = patterns(PROHIBITIONS, false);
const AUTOMATION_PATTERNS = patterns(AUTOMATION, true);

export type TermsProhibition = { language: "fr" | "en" | "ar" };

/**
 * L'interdiction de la collecte automatisée que porte un texte de
 * conditions, ou null : une phrase qui contient à la fois un mot
 * d'interdiction et un mot de collecte automatisée, dans une même langue.
 */
export function termsProhibition(text: string): TermsProhibition | null {
  const sentences = text
    .split(/[.!?;\u061f\u061b\u06d4\r\n]+/)
    .map(sentence => foldTermsText(sentence).trim())
    .filter(Boolean);
  for (const sentence of sentences)
    for (const language of ["fr", "en", "ar"] as const)
      if (
        PROHIBITION_PATTERNS[language].some(pattern =>
          pattern.test(sentence)
        ) &&
        AUTOMATION_PATTERNS[language].some(pattern => pattern.test(sentence))
      )
        return { language };
  return null;
}
