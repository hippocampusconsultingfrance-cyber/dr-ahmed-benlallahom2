import { neutralizeExternalText } from "../../guardrails/externalText";
import type { MetaTag } from "./tdmrep";

/**
 * Le texte visible d'une page HTML (EX-M3-04, ENF-06, décision OD-14 : un
 * découpeur écrit dans le dépôt, sans dépendance) : ce qu'un visiteur voit,
 * jamais ce que la page cache à ses yeux.
 *  - Mis de côté sans compter : <head>, scripts (échappements « <!-- » et
 *    « <script » compris, comme dans un navigateur), styles, <template>, SVG
 *    et MathML, commentaires (un commentaire jamais fermé court jusqu'à la
 *    fin), attributs (alt, title, aria-label…), balises meta (lues à part).
 *  - Mis de côté et compté comme caché : un élément `hidden`,
 *    `aria-hidden="true"`, `popover` (fermé tant qu'un script ne l'ouvre
 *    pas), un <dialog> fermé, ce qu'un <details> fermé contient hors de son
 *    premier <summary>, <datalist>, <rp>, les enfants de l'hôte d'un shadow
 *    DOM déclaratif (<template shadowrootmode>, même écrits avant lui), un
 *    style qui cache (display:none, visibility:hidden, opacité ou taille de
 *    police nulle, raccourci `font` compris, découpe, décalage hors de
 *    l'écran, échelle presque nulle, filtre d'opacité, taille nulle avec
 *    débordement caché ; une valeur !important l'emporte sur les suivantes),
 *    une classe d'accessibilité ou de masquage connue (sr-only, d-none…) sans
 *    classe qui la révèle, une classe, un id ou un élément qu'une règle simple
 *    d'un <style> de la page cache (hors @media) ; un texte dont la couleur
 *    (style, règle simple, <font color>, <body text>, héritée) se lit à peine
 *    sur le fond qui est derrière lui (le blanc de la page par défaut, ou le
 *    fond du plus proche ancêtre : style, règle simple, bgcolor) ;
 *    <noscript>, <noembed>, <noframes>, le contenu de remplacement
 *    d'<iframe>, <object>, <canvas>, <video>, <audio> ; les caractères
 *    invisibles (étiquettes Unicode, espaces de largeur nulle, contrôles de
 *    direction, sélecteurs de variante, caractère nul). Un élément caché
 *    jamais fermé cache tout ce qui suit.
 *  - La page est écartée (aucun texte gardé) quand elle imite une balise des
 *    données externes (dans son source ou son texte visible) ou quand son
 *    texte caché passe HIDDEN_TEXT_MAX_CHARS, ou HIDDEN_TEXT_RATIO_MIN_CHARS
 *    et HIDDEN_TEXT_MAX_RATIO du texte.
 * L'arbre suit la construction d'un navigateur sur ce qui compte pour la
 * visibilité : une fermeture ne remonte pas au-delà d'une cellule, d'un
 * tableau ou d'un élément spécial ouvert dedans ; un élément de mise en
 * forme caché fermé sans sa balise se recrée autour du texte qui suit ; un
 * lien dans un lien, un <form> dans un autre, les parties d'un tableau, le
 * <select>, le SVG et le MathML (et ce qui en sort) suivent leurs règles ;
 * les échappements CSS (d\69splay) sont lus. En cas de doute, le découpeur
 * cache plus qu'un navigateur, jamais moins. Une page plus profonde que
 * HTML_MAX_DEPTH, aux imbrications ou aux règles de style trop nombreuses
 * (STYLE_RULES_MAX, travail borné), est écartée (too_complex). Pour la règle
 * des conditions d'utilisation, `withHidden` rend aussi le texte entier de la
 * page, caché compris (hors scripts et styles). Limite connue : le masquage
 * par une feuille de style externe ne se voit pas.
 */

export const HIDDEN_TEXT_MAX_CHARS = 1000;
export const HIDDEN_TEXT_RATIO_MIN_CHARS = 200;
export const HIDDEN_TEXT_MAX_RATIO = 0.2;

export type HtmlLink = { href: string; text: string; nofollow: boolean };

export type HtmlDiscard = "tag_imitation" | "hidden_text" | "too_complex";

export type HtmlReading = {
  /** Le texte visible, blancs simplifiés, une ligne par bloc. */
  text: string;
  /** Caractères du texte caché, mis de côté. */
  hiddenChars: number;
  metas: MetaTag[];
  /** Les liens visibles, dans l'ordre de la page. */
  links: HtmlLink[];
  /** L'adresse de <base href>, telle qu'écrite. */
  baseHref: string | null;
  discard: HtmlDiscard | null;
  /** Avec `withHidden` : tout le texte de la page, caché compris (hors scripts, styles et commentaires). */
  allText: string | null;
};

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
  "image",
]);

/** Contenu brut jusqu'à la fermeture : mis de côté (sans compter), caché (compté) ou visible. */
const RAW_TEXT: Readonly<Record<string, "aside" | "hidden" | "visible">> = {
  script: "aside",
  style: "aside",
  title: "aside",
  noscript: "hidden",
  noembed: "hidden",
  noframes: "hidden",
  iframe: "hidden",
  xmp: "visible",
  textarea: "visible",
};
/** Contenu brut où les entités se décodent. */
const RCDATA = new Set(["title", "textarea"]);

/** Ce que <head> peut contenir : toute autre ouverture le ferme, comme dans un navigateur. */
const HEAD_CONTENT = new Set([
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "title",
  "style",
  "script",
  "noscript",
  "noframes",
  "template",
  "head",
]);

/** Éléments dont le contenu est mis de côté sans compter. */
const ASIDE_ELEMENTS = new Set(["head", "template", "svg", "math", "select"]);
/** Contenu de remplacement, que le visiteur ne voit pas : compté comme caché. */
const FALLBACK_ELEMENTS = new Set([
  "object",
  "canvas",
  "video",
  "audio",
  "applet",
]);
/** Éléments HTML que la feuille de style d'un navigateur cache (display:none) : comptés comme cachés. */
const UA_HIDDEN_ELEMENTS = new Set(["datalist", "rp"]);
/** Éléments dont un navigateur peint l'attribut bgcolor. */
const BGCOLOR_ELEMENTS = new Set([
  "body",
  "table",
  "tbody",
  "thead",
  "tfoot",
  "tr",
  "td",
  "th",
  "marquee",
]);

/** Une fermeture ne remonte pas au-delà de ces éléments HTML (portée d'un navigateur). */
const SCOPE_BOUNDARIES = new Set([
  "applet",
  "caption",
  "html",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
]);
/** Les éléments SVG « spéciaux » (limites de portée et points d'intégration du HTML). */
const SVG_SPECIAL = new Set(["foreignobject", "desc", "title"]);
/** Les éléments MathML « spéciaux » (et points d'intégration du texte). */
const MATH_SPECIAL = new Set([
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "annotation-xml",
]);
/** Éléments qui posent une marque dans la liste des éléments de mise en forme (cellule, légende…). */
const MARKERS = new Set([
  "applet",
  "caption",
  "marquee",
  "object",
  "td",
  "th",
  "template",
]);
/** Cellules (et légende) d'un tableau : les fermer efface les éléments de mise en forme ouverts dedans. */
const CELLS = new Set(["td", "th", "caption"]);
/**
 * Les éléments « spéciaux » du HTML : une fermeture d'élément ordinaire
 * (span, label, élément personnalisé…) ne les traverse pas, elle est ignorée,
 * comme dans un navigateur.
 */
const SPECIAL_ELEMENTS = new Set([
  "address",
  "applet",
  "area",
  "article",
  "aside",
  "base",
  "basefont",
  "bgsound",
  "blockquote",
  "body",
  "br",
  "button",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dir",
  "div",
  "dl",
  "dt",
  "embed",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hgroup",
  "hr",
  "html",
  "iframe",
  "img",
  "input",
  "keygen",
  "li",
  "link",
  "listing",
  "main",
  "marquee",
  "menu",
  "meta",
  "nav",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "ol",
  "p",
  "param",
  "plaintext",
  "pre",
  "script",
  "search",
  "section",
  "select",
  "source",
  "style",
  "summary",
  "table",
  "tbody",
  "td",
  "template",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
  "wbr",
  "xmp",
]);
/** Éléments de mise en forme : fermés sans leur balise, un navigateur les recrée autour du texte qui suit. */
const FORMATTING_ELEMENTS = new Set([
  "a",
  "b",
  "big",
  "code",
  "em",
  "font",
  "i",
  "nobr",
  "s",
  "small",
  "strike",
  "strong",
  "tt",
  "u",
]);
/** Fermetures qui ferment l'élément et tout ce qu'il contient encore, s'il est dans la portée. */
const CLOSES_IN_SCOPE = new Set([...SPECIAL_ELEMENTS, "dialog"]);
/** Ouvertures qui font sortir d'un SVG ou d'un MathML, comme dans un navigateur. */
const BREAKS_OUT_OF_FOREIGN = new Set([
  "b",
  "big",
  "blockquote",
  "body",
  "br",
  "center",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "hr",
  "i",
  "img",
  "li",
  "listing",
  "menu",
  "meta",
  "nobr",
  "ol",
  "p",
  "pre",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "strike",
  "sub",
  "sup",
  "table",
  "tt",
  "u",
  "ul",
  "var",
]);
/** Parties d'un tableau : ignorées hors d'un tableau. */
const TABLE_PARTS = new Set([
  "caption",
  "col",
  "colgroup",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
]);
/** Limites de la portée d'un tableau (et d'un <select>, prudence). */
const TABLE_SCOPE_BOUNDARIES = new Set(["html", "table", "template", "select"]);
/** Fermetures jugées dans la portée du tableau : elles ferment aussi la cellule ou la ligne en cours. */
const TABLE_ENDS = new Set([
  "caption",
  "col",
  "colgroup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
]);
/** Préfixe des éléments SVG et MathML dans l'index des éléments ouverts (distincts des éléments HTML). */
const FOREIGN_KEY = "\u0000";
/** Ce qui, écrit dans le contenu brut d'un élément à l'intérieur d'un <select>, peut compter pour un navigateur. */
const SELECT_ESCAPES =
  /<(?:\/?(?:caption|select|table|tbody|td|template|tfoot|th|thead|tr)|body|html|input|keygen|textarea)[\s/>]/i;
/** Éléments courants où un blanc ne recrée pas les éléments de mise en forme. */
const TABLE_TEXT_CONTEXTS = new Set(["table", "tbody", "tfoot", "thead", "tr"]);
/** Ouvertures qui, chez un navigateur, ne recréent pas les éléments de mise en forme fermés sans leur balise. */
const NO_RECONSTRUCTION = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "bgsound",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hgroup",
  "hr",
  "html",
  "iframe",
  "li",
  "link",
  "listing",
  "main",
  "menu",
  "meta",
  "nav",
  "noembed",
  "noframes",
  "noscript",
  "ol",
  "p",
  "param",
  "plaintext",
  "pre",
  "rb",
  "rp",
  "rt",
  "rtc",
  "script",
  "search",
  "section",
  "source",
  "style",
  "summary",
  "table",
  "tbody",
  "td",
  "template",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
]);
/** Ouvertures qui ferment un <select> ouvert. */
const SELECT_CLOSERS = new Set(["input", "keygen", "select", "textarea"]);
/** Ouvertures qui ferment un <select> ouvert dans un tableau. */
const SELECT_TABLE_PARTS = new Set([
  "caption",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
]);
/** Parties d'un <ruby> : leur ouverture ferme les fins implicites ouvertes dans le <ruby>. */
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
/** Fins implicites qu'un navigateur ferme avant un formulaire. */
const IMPLIED_END_TAGS = new Set([
  "dd",
  "dt",
  "li",
  "optgroup",
  "option",
  "p",
  "rb",
  "rp",
  "rt",
  "rtc",
]);
/** Profondeur au-delà de laquelle la page est écartée (un navigateur aplatit l'arbre vers 512). */
export const HTML_MAX_DEPTH = 400;
/** Éléments de mise en forme cachés en attente d'être recréés, au plus. */
const PENDING_HIDDEN_MAX = 64;
/** Taille de la liste des éléments de mise en forme fermés sans leur balise. */
const PENDING_MAX = 256;
/** Travail de remise en ordre des éléments mal imbriqués, au plus (au-delà : page écartée). */
const MISNESTING_WORK_MAX = 2_000_000;
/** Règles simples distinctes des <style> de la page qui comptent (cacher, couleur, fond), au plus (au-delà : page écartée). */
export const STYLE_RULES_MAX = 5_000;
/** Règles comparées aux éléments de la page, au plus (au-delà : page écartée ; travail borné, linéaire). */
const RULE_WORK_MAX = 2_000_000;
/** Contraste (texte sur fond, au sens des WCAG) sous lequel un texte se lit à peine : compté comme caché. */
const FAINT_CONTRAST = 1.2;

/** Ouvertures qui ferment un <p> ouvert, comme dans un navigateur (sans <table>, que le mode quirks garde dedans). */
const CLOSES_P = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "center",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "listing",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "plaintext",
  "pre",
  "search",
  "section",
  "summary",
  "ul",
  "xmp",
]);

/** Éléments qui coupent le texte en lignes. */
const BLOCK_ELEMENTS = new Set([
  ...CLOSES_P,
  "br",
  "body",
  "caption",
  "dd",
  "dt",
  "li",
  "option",
  "table",
  "tbody",
  "thead",
  "tfoot",
  "tr",
  "td",
  "th",
  "textarea",
  "xmp",
]);

/** Classes de masquage connues (Bootstrap, Tailwind, WordPress, Drupal, accessibilité). */
const HIDING_CLASSES = new Set([
  "sr-only",
  "sr-only-focusable",
  "visually-hidden",
  "visually-hidden-focusable",
  "visuallyhidden",
  "screen-reader-text",
  "screen-reader-only",
  "element-invisible",
  "hidden",
  "d-none",
  "invisible",
  "hide",
  "is-hidden",
  "u-hidden",
  "offscreen",
  "off-screen",
]);
/** Classes qui révèlent un élément masqué à partir d'une taille d'écran (md:block, d-lg-flex…). */
const REVEALING_CLASS =
  /(?:^|:)(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|table-cell|contents|visible)$|^d-(?:sm|md|lg|xl|xxl)-(?:block|inline|inline-block|flex|inline-flex|grid|table|table-cell)$|^visible-/;

/** Caractères invisibles comptés comme texte caché. */
const COUNTED_INVISIBLE =
  /[\u{E0000}-\u{E007F}\u200B\u2060-\u2064\u202A-\u202E\u2066-\u2069\u180E\u115F\u1160\u3164\uFFA0]|[\u{E0100}-\u{E01EF}]|\u034F/gu;
/** Caractères invisibles retirés sans compter (césure, liants de l'écriture, marque d'ordre). */
const SILENT_INVISIBLE =
  /[\u00AD\u200C\u200E\u200F\uFEFF\u061C]|[\uFE00-\uFE0F]|\u200D/g;
/** Le caractère nul, retiré sans compter : un navigateur l'ignore dans le texte, la base le refuse. */
const NUL = "\u0000";

/** Entités nommées décodées (les plus courantes ; une autre reste telle quelle). */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  shy: "\u00ad",
  zwj: "\u200d",
  zwnj: "\u200c",
  lrm: "\u200e",
  rlm: "\u200f",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  middot: "·",
  bull: "•",
  hellip: "…",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  laquo: "«",
  raquo: "»",
  lsaquo: "‹",
  rsaquo: "›",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
  times: "×",
  divide: "÷",
  plusmn: "±",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  sup2: "²",
  sup3: "³",
  ordf: "ª",
  ordm: "º",
  iexcl: "¡",
  iquest: "¿",
  sol: "/",
  lowbar: "_",
  hyphen: "-",
  dash: "-",
  colon: ":",
  semi: ";",
  comma: ",",
  period: ".",
  excl: "!",
  quest: "?",
  num: "#",
  percnt: "%",
  lpar: "(",
  rpar: ")",
  ast: "*",
  plus: "+",
  equals: "=",
  commat: "@",
  lsqb: "[",
  rsqb: "]",
  lcub: "{",
  rcub: "}",
  verbar: "|",
  bsol: "\\",
  tab: "\t",
  newline: "\n",
  agrave: "à",
  aacute: "á",
  acirc: "â",
  atilde: "ã",
  auml: "ä",
  aring: "å",
  aelig: "æ",
  ccedil: "ç",
  egrave: "è",
  eacute: "é",
  ecirc: "ê",
  euml: "ë",
  igrave: "ì",
  iacute: "í",
  icirc: "î",
  iuml: "ï",
  ntilde: "ñ",
  ograve: "ò",
  oacute: "ó",
  ocirc: "ô",
  otilde: "õ",
  ouml: "ö",
  oslash: "ø",
  oelig: "œ",
  ugrave: "ù",
  uacute: "ú",
  ucirc: "û",
  uuml: "ü",
  yacute: "ý",
  yuml: "ÿ",
  szlig: "ß",
  Agrave: "À",
  Aacute: "Á",
  Acirc: "Â",
  Auml: "Ä",
  AElig: "Æ",
  Ccedil: "Ç",
  Egrave: "È",
  Eacute: "É",
  Ecirc: "Ê",
  Euml: "Ë",
  Icirc: "Î",
  Iuml: "Ï",
  Ocirc: "Ô",
  Ouml: "Ö",
  OElig: "Œ",
  Ugrave: "Ù",
  Ucirc: "Û",
  Uuml: "Ü",
  Yuml: "Ÿ",
};

/** Les C1 que les navigateurs lisent en Windows-1252 dans une entité numérique. */
const WINDOWS_1252: Readonly<Record<number, number>> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

/** Le texte avec ses entités HTML décodées. */
export function decodeEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(
    /&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));?/g,
    (
      match,
      decimal: string | undefined,
      hex: string | undefined,
      name: string | undefined
    ) => {
      if (name !== undefined) {
        const named =
          NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()];
        return named !== undefined && (match.endsWith(";") || name.length <= 6)
          ? named
          : match;
      }
      let code =
        decimal !== undefined ? Number(decimal) : Number.parseInt(hex!, 16);
      code = WINDOWS_1252[code] ?? code;
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
        return "\ufffd";
      return String.fromCodePoint(code);
    }
  );
}

/** Une longueur CSS en pixels (approximation : 1em = 16px, 1vw = 10px, 1% = `percent` px), ou null. */
function cssLength(value: string | undefined, percent = 10): number | null {
  if (value === undefined) return null;
  const match =
    /^(-?(?:\d+\.?\d*|\.\d+))(px|em|rem|pt|pc|vw|vh|vmin|vmax|%|cm|mm|in|ex|ch|q)?$/.exec(
      value.trim().split(/\s+/)[0] ?? ""
    );
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] ?? "px";
  const factor: Record<string, number> = {
    px: 1,
    pt: 4 / 3,
    pc: 16,
    em: 16,
    rem: 16,
    ex: 8,
    ch: 8,
    vw: 10,
    vh: 10,
    vmin: 10,
    vmax: 10,
    "%": percent,
    cm: 37.8,
    mm: 3.78,
    q: 0.945,
    in: 96,
  };
  return amount * (factor[unit] ?? 1);
}

function opacityValue(value: string): number | null {
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(%)?$/.exec(value.trim());
  if (!match) return null;
  return match[2] ? Number(match[1]) / 100 : Number(match[1]);
}

/** Un nombre CSS (« 0.5 », « 1e2 »), un pourcentage valant `full` à 100 %, ou null. */
function cssNumber(value: string, full: number): number | null {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%)?$/.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  return match[2] ? (amount / 100) * full : amount;
}

/** Une couleur : rouge, vert et bleu (0 à 255), opacité (0 à 1). */
type Rgba = readonly [number, number, number, number];
const WHITE: Rgba = [255, 255, 255, 1];
const BLACK: Rgba = [0, 0, 0, 1];
const TRANSPARENT: Rgba = [0, 0, 0, 0];

/** Les couleurs nommées de CSS, et les couleurs système d'un fond ou d'un texte (thème clair). */
const NAMED_COLORS: ReadonlyMap<string, string> = new Map(
  [
    "aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc",
    "bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a",
    "burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 chocolate:d2691e coral:ff7f50",
    "cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c cyan:00ffff darkblue:00008b darkcyan:008b8b",
    "darkgoldenrod:b8860b darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b",
    "darkmagenta:8b008b darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000",
    "darksalmon:e9967a darkseagreen:8fbc8f darkslateblue:483d8b darkslategray:2f4f4f",
    "darkslategrey:2f4f4f darkturquoise:00ced1 darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff",
    "dimgray:696969 dimgrey:696969 dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0",
    "forestgreen:228b22 fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700",
    "goldenrod:daa520 gray:808080 green:008000 greenyellow:adff2f grey:808080 honeydew:f0fff0",
    "hotpink:ff69b4 indianred:cd5c5c indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa",
    "lavenderblush:fff0f5 lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080",
    "lightcyan:e0ffff lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3",
    "lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa",
    "lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0",
    "lime:00ff00 limegreen:32cd32 linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa",
    "mediumblue:0000cd mediumorchid:ba55d3 mediumpurple:9370db mediumseagreen:3cb371",
    "mediumslateblue:7b68ee mediumspringgreen:00fa9a mediumturquoise:48d1cc mediumvioletred:c71585",
    "midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead",
    "navy:000080 oldlace:fdf5e6 olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500",
    "orchid:da70d6 palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093",
    "papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6",
    "purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f royalblue:4169e1",
    "saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee",
    "sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd slategray:708090 slategrey:708090",
    "snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8",
    "tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff whitesmoke:f5f5f5",
    "yellow:ffff00 yellowgreen:9acd32",
    "canvas:ffffff canvastext:000000 field:ffffff fieldtext:000000 window:ffffff windowtext:000000",
  ]
    .join(" ")
    .split(" ")
    .map(pair => pair.split(":") as [string, string])
);

/** Valeurs qui rendent à une propriété sa valeur de départ (ou celle de son parent). */
const CSS_RESETS = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);

function hexColor(hex: string): Rgba | null {
  if (!/^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return null;
  const digits =
    hex.length <= 4 ? [...hex].map(digit => digit + digit) : hex.match(/../g)!;
  const [red, green, blue, alpha = "ff"] = digits;
  return [
    Number.parseInt(red!, 16),
    Number.parseInt(green!, 16),
    Number.parseInt(blue!, 16),
    Number.parseInt(alpha, 16) / 255,
  ];
}

/** Une teinte CSS en degrés (0 à 360), ou null. */
function hueDegrees(value: string): number | null {
  if (value === "none") return 0;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|grad|rad|turn)?$/.exec(value);
  if (!match) return null;
  const factor =
    match[2] === "turn"
      ? 360
      : match[2] === "rad"
        ? 180 / Math.PI
        : match[2] === "grad"
          ? 0.9
          : 1;
  return (((Number(match[1]) * factor) % 360) + 360) % 360;
}

/** Une couleur TSL (saturation et luminosité de 0 à 1) en rouge, vert, bleu. */
function hslChannels(
  hue: number,
  saturation: number,
  lightness: number
): number[] {
  const amount = saturation * Math.min(lightness, 1 - lightness);
  return [0, 8, 4].map(offset => {
    const k = (offset + hue / 30) % 12;
    return 255 * (lightness - amount * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  });
}

/** Une couleur CSS (nommée, hexadécimale, rgb(), hsl(), hwb()), ou null quand elle ne se lit pas. */
function cssColor(raw: string): Rgba | null {
  const value = raw.trim().toLowerCase();
  if (value === "transparent") return TRANSPARENT;
  const named = NAMED_COLORS.get(value);
  if (named !== undefined) return hexColor(named);
  if (value.startsWith("#")) return hexColor(value.slice(1));
  const functional = /^(rgba?|hsla?|hwb)\(([^()]*)\)$/.exec(value);
  if (!functional) return null;
  const parts = functional[2]!.split(/\s*[,/]\s*|\s+/).filter(Boolean);
  if (parts.length !== 3 && parts.length !== 4) return null;
  const alpha = parts.length === 4 ? cssNumber(parts[3]!, 1) : 1;
  if (alpha === null) return null;
  let channels: number[];
  if (functional[1]!.startsWith("rgb")) {
    const read = parts
      .slice(0, 3)
      .map(part => (part === "none" ? 0 : cssNumber(part, 255)));
    if (read.some(channel => channel === null)) return null;
    channels = read as number[];
  } else {
    const hue = hueDegrees(parts[0]!);
    const first = parts[1] === "none" ? 0 : cssNumber(parts[1]!, 100);
    const second = parts[2] === "none" ? 0 : cssNumber(parts[2]!, 100);
    if (hue === null || first === null || second === null) return null;
    const x = Math.min(1, Math.max(0, first / 100));
    const y = Math.min(1, Math.max(0, second / 100));
    if (functional[1]!.startsWith("hsl")) channels = hslChannels(hue, x, y);
    else if (x + y >= 1) channels = Array(3).fill((255 * x) / (x + y));
    else
      channels = hslChannels(hue, 1, 0.5).map(
        channel => channel * (1 - x - y) + 255 * x
      );
  }
  const [red, green, blue] = channels.map(channel =>
    Math.min(255, Math.max(0, channel))
  );
  return [red!, green!, blue!, Math.min(1, Math.max(0, alpha))];
}

/** Une couleur d'attribut (font color, bgcolor, body text), lue comme un navigateur (« ffffff » sans # compris). */
function legacyColor(raw: string): Rgba | null {
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "transparent") return null;
  const named = NAMED_COLORS.get(value);
  if (named !== undefined) return hexColor(named);
  if (/^#[0-9a-f]{3}$/.test(value)) return hexColor(value.slice(1));
  let digits = value
    .slice(0, 128)
    .replace(/^#/, "")
    .replace(/[^0-9a-f]/g, "0");
  while (digits.length === 0 || digits.length % 3 !== 0) digits += "0";
  let length = digits.length / 3;
  let parts = [0, 1, 2].map(index =>
    digits.slice(index * length, (index + 1) * length)
  );
  if (length > 8) {
    parts = parts.map(part => part.slice(length - 8));
    length = 8;
  }
  while (length > 2 && parts.every(part => part[0] === "0")) {
    parts = parts.map(part => part.slice(1));
    length -= 1;
  }
  if (length > 2) parts = parts.map(part => part.slice(0, 2));
  const [red, green, blue] = parts.map(part => Number.parseInt(part, 16));
  return [red!, green!, blue!, 1];
}

/** La couleur vue d'une couleur (peut-être translucide) posée sur un fond opaque. */
function over(color: Rgba, background: Rgba): Rgba {
  const alpha = color[3];
  return [
    color[0] * alpha + background[0] * (1 - alpha),
    color[1] * alpha + background[1] * (1 - alpha),
    color[2] * alpha + background[2] * (1 - alpha),
    1,
  ];
}

/** La luminance relative d'une couleur (WCAG). */
function luminance(color: Rgba): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * linear(color[0]) +
    0.7152 * linear(color[1]) +
    0.0722 * linear(color[2])
  );
}

/** Si un texte de cette couleur se lit à peine sur ce fond opaque (contraste sous FAINT_CONTRAST). */
function faintOn(color: Rgba, background: Rgba): boolean {
  const text = luminance(over(color, background));
  const back = luminance(background);
  return (
    (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05) <
    FAINT_CONTRAST
  );
}

/** Si une couleur CSS est transparente (ou presque). */
function transparentColor(value: string): boolean {
  const color = cssColor(value);
  if (color !== null) return color[3] <= 0.1;
  const functional = /^(?:lab|lch|oklab|oklch|color)\((.*)\)$/.exec(
    value.trim()
  );
  if (!functional) return false;
  const parts = functional[1]!.split(/\s*[,/]\s*|\s+/).filter(Boolean);
  if (parts.length < 4) return false;
  const alpha = opacityValue(parts[parts.length - 1]!);
  return alpha !== null && alpha <= 0.1;
}

/** Les mots d'une valeur CSS, hors parenthèses (« white url(a b.png) » → « white », « url(a b.png) »). */
function cssTokens(value: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of value) {
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && /[\s,/]/.test(char)) {
      if (current) tokens.push(current);
      current = "";
    } else current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Ce qu'un élément dit de la couleur de son texte et de son fond. */
type Paint = {
  /** Absente : héritée ; null : celle du navigateur (un lien) ou illisible, jamais comparée. */
  color?: Rgba | null;
  /** Absent : aucun (celui du parent) ; null : inconnu (une image, une valeur illisible) ; « current » : la couleur du texte. */
  background?: Rgba | null | "current";
};

/** Le fond que donne le raccourci `background`. */
function backgroundLayer(value: string): Rgba | null | "current" {
  if (/(?:url|gradient|image|element|cross-fade|var|env|attr)\(/.test(value))
    return null;
  if (CSS_RESETS.has(value) || value === "none") return TRANSPARENT;
  for (const token of cssTokens(value)) {
    if (token === "currentcolor") return "current";
    const color = cssColor(token);
    if (color) return color;
  }
  return TRANSPARENT;
}

/** Ajoute à `paint` la couleur et le fond d'un bloc de déclarations. */
function applyPaint(d: ReadonlyMap<string, string>, paint: Paint): void {
  const color = d.get("color");
  if (color !== undefined) {
    if (color === "inherit" || color === "unset" || color === "currentcolor")
      delete paint.color;
    else paint.color = color === "initial" ? BLACK : cssColor(color);
  }
  const fill = d.get("-webkit-text-fill-color");
  const fillColor = fill === undefined ? null : cssColor(fill);
  if (fillColor) paint.color = fillColor;
  const background = d.get("background");
  if (background !== undefined) paint.background = backgroundLayer(background);
  const backgroundColor = d.get("background-color");
  if (backgroundColor !== undefined && paint.background !== null)
    paint.background =
      backgroundColor === "currentcolor"
        ? "current"
        : (cssColor(backgroundColor) ??
          (CSS_RESETS.has(backgroundColor) ? TRANSPARENT : null));
  const image = d.get("background-image");
  if (image !== undefined && image !== "none" && !CSS_RESETS.has(image))
    paint.background = null;
}

/** La couleur du texte et le fond opaque derrière lui (null : inconnus, jamais comparés). */
type Painted = { color: Rgba | null; background: Rgba | null };

/** Ce que peint un élément, sous un parent déjà peint. */
function painted(paint: Paint, parent: Painted): Painted {
  const color = "color" in paint ? (paint.color ?? null) : parent.color;
  const own = paint.background === "current" ? color : paint.background;
  let background: Rgba | null;
  if (own === undefined) background = parent.background;
  else if (own === null) background = null;
  else if (own[3] >= 1) background = own;
  else if (own[3] <= 0) background = parent.background;
  else background = parent.background ? over(own, parent.background) : null;
  return { color, background };
}

/** Si le texte peint ainsi se lit à peine (couleur et fond connus, contraste trop faible). */
const faint = (colors: Painted): boolean =>
  colors.color !== null &&
  colors.background !== null &&
  faintOn(colors.color, colors.background);

/** Un texte CSS sans ses échappements (« d\69splay » → « display », « \:" → « : »). */
function cssUnescape(value: string): string {
  if (!value.includes("\\")) return value;
  return value.replace(
    /\\([0-9a-fA-F]{1,6})[ \t\n\f\r]?|\\([\s\S])/g,
    (_match, hex: string | undefined, other: string | undefined) => {
      if (hex === undefined) return other ?? "";
      const code = Number.parseInt(hex, 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
        ? "\ufffd"
        : String.fromCodePoint(code);
    }
  );
}

/**
 * Les déclarations d'un style (propriétés et valeurs en minuscules, sans
 * échappements ni commentaires) : la dernière valeur l'emporte, sauf sur une
 * valeur !important, comme dans un navigateur.
 */
function declarations(style: string): Map<string, string> {
  const map = new Map<string, string>();
  const important = new Set<string>();
  // Un commentaire jamais fermé court jusqu'à la fin (et la recherche reste linéaire).
  const plain = cssUnescape(style.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ""));
  for (const declaration of plain.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon <= 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    let value = declaration
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    const isImportant = /!\s*important$/.test(value);
    if (isImportant) value = value.replace(/!\s*important$/, "").trim();
    if (!property || !value) continue;
    if (important.has(property) && !isImportant) continue;
    map.set(property, value);
    if (isImportant) important.add(property);
  }
  return map;
}

/** Décalage au-delà duquel un élément est hors de l'écran. */
const OFFSCREEN_PX = -500;
/** Échelle sous laquelle un texte est trop petit pour être lu. */
const TINY_SCALE = 0.05;

/** La taille de police d'un raccourci `font` (« 0/0 a », « bold 0px serif »), en pixels, ou null. */
function fontShorthandSize(font: string): number | null {
  for (const token of font.split(/\s+/)) {
    const size = token.split("/")[0] ?? "";
    if (
      size === "0" ||
      /^-?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|pt|pc|vw|vh|vmin|vmax|%|cm|mm|in|ex|ch|q)$/.test(
        size
      )
    )
      return cssLength(size, 0.16);
  }
  return null;
}

/** Les facteurs d'échelle (horizontal, vertical) d'une transformation et de la propriété `scale`. */
function scaleFactors(transform: string, scale: string | undefined): number[] {
  const factors: number[] = [];
  for (const match of transform.matchAll(
    /(scale(?:x|y|3d)?|matrix(?:3d)?)\(([^)]*)\)/g
  )) {
    const values = match[2]!
      .split(/\s*,\s*|\s+/)
      .filter(Boolean)
      .map(value => cssNumber(value, 1) ?? Number.NaN);
    const [a = Number.NaN, b = Number.NaN] = values;
    if (match[1] === "scale") factors.push(a, values.length > 1 ? b : a);
    else if (match[1] === "scalex" || match[1] === "scaley") factors.push(a);
    else if (match[1] === "scale3d") factors.push(a, b);
    else if (match[1] === "matrix")
      factors.push(
        Math.hypot(a, b),
        Math.hypot(values[2] ?? Number.NaN, values[3] ?? Number.NaN)
      );
    else
      factors.push(
        Math.hypot(a, b),
        Math.hypot(values[4] ?? Number.NaN, values[5] ?? Number.NaN)
      );
  }
  if (scale !== undefined) {
    const values = scale
      .split(/\s+/)
      .map(value => cssNumber(value, 1) ?? Number.NaN);
    factors.push(values[0]!, values.length > 1 ? values[1]! : values[0]!);
  }
  return factors.filter(factor => Number.isFinite(factor));
}

/** Si des déclarations (en ligne ou d'une règle) cachent le texte. */
function declarationsHide(d: ReadonlyMap<string, string>): boolean {
  if (d.get("display") === "none") return true;
  const visibility = d.get("visibility");
  if (visibility === "hidden" || visibility === "collapse") return true;
  if (d.get("content-visibility") === "hidden") return true;
  const opacity = d.get("opacity");
  if (opacity !== undefined) {
    const value = opacityValue(opacity);
    if (value !== null && value <= 0.1) return true;
  }
  for (const match of (d.get("filter") ?? "").matchAll(
    /opacity\(\s*([^)]*?)\s*\)/g
  )) {
    const value = opacityValue(match[1]!);
    if (value !== null && value <= 0.1) return true;
  }
  const fontSize = cssLength(d.get("font-size"), 0.16);
  if (fontSize !== null && fontSize <= 2) return true;
  const font = d.get("font");
  const shorthandSize = font === undefined ? null : fontShorthandSize(font);
  if (shorthandSize !== null && shorthandSize <= 2) return true;
  const color = d.get("color");
  if (color && transparentColor(color)) return true;
  const background =
    d.get("background-color") ?? d.get("background")?.split(/\s+/)[0];
  if (color && background) {
    const text = cssColor(color);
    const back = cssColor(background);
    if (text && back && back[3] >= 1 && faintOn(text, back)) return true;
  }
  if (
    d.get("-webkit-text-fill-color") &&
    transparentColor(d.get("-webkit-text-fill-color")!)
  )
    return true;
  const clip = d.get("clip");
  if (
    clip &&
    /^rect\(\s*(?:0|1px)(?:px)?[\s,]+(?:0|1px)(?:px)?[\s,]+(?:0|1px)(?:px)?[\s,]+(?:0|1px)(?:px)?\s*\)$/.test(
      clip
    )
  )
    return true;
  const clipPath = d.get("clip-path");
  if (
    clipPath &&
    /inset\(\s*(?:50|100)%|circle\(\s*0|ellipse\(\s*0/.test(clipPath)
  )
    return true;
  for (const property of [
    "left",
    "top",
    "right",
    "bottom",
    "text-indent",
    "margin-left",
    "margin-top",
    "inset",
    "inset-inline-start",
    "inset-block-start",
  ]) {
    const offset = cssLength(d.get(property));
    if (offset !== null && offset <= OFFSCREEN_PX) return true;
  }
  const transform = d.get("transform") ?? "";
  if (
    scaleFactors(transform, d.get("scale")).some(
      factor => Math.abs(factor) <= TINY_SCALE
    )
  )
    return true;
  for (const match of transform.matchAll(/translate[xy3d]*\(\s*([^,)]+)/g)) {
    const offset = cssLength(match[1]);
    if (offset !== null && offset <= OFFSCREEN_PX) return true;
  }
  const translate = cssLength(d.get("translate"));
  if (translate !== null && translate <= OFFSCREEN_PX) return true;
  const overflowHidden = ["overflow", "overflow-x", "overflow-y"].some(
    property => /hidden|clip/.test(d.get(property) ?? "")
  );
  if (overflowHidden) {
    for (const property of ["width", "height", "max-width", "max-height"]) {
      const size = cssLength(d.get(property));
      if (size !== null && size <= 1) return true;
    }
  }
  return false;
}

/** Si un style (en ligne ou d'une règle) cache le texte. */
export function styleHides(style: string): boolean {
  return declarationsHide(declarations(style));
}

/** Une règle simple d'un <style> de la page (élément, classes, ids) qui cache ou peint. */
type StyleRule = {
  tag: string | null;
  classes: readonly string[];
  ids: readonly string[];
  /** Spécificité (ids, classes, élément), puis ordre : la plus forte s'applique en dernier. */
  specificity: number;
  order: number;
  hides: boolean;
  paint: Paint | null;
};

type StyleRules = {
  /** Les règles par clé : « #id », « .classe » ou nom d'élément (la première exigence de la règle). */
  byKey: Map<string, StyleRule[]>;
  /** Plus de STYLE_RULES_MAX règles distinctes : page écartée. */
  tooMany: boolean;
};

/** Le contenu des <style> d'une page, en une seule passe (un <style> jamais fermé court jusqu'à la fin). */
function styleBlocks(html: string): string[] {
  const blocks: string[] = [];
  const opening = /<style\b/gi;
  // La même fin qu'au découpage : « </style » suivi d'un blanc, de « / » ou de « > ».
  const closing = /<\/style[\t\n\f\r />]/gi;
  for (;;) {
    const open = opening.exec(html);
    if (!open) break;
    const contentStart = html.indexOf(">", open.index + 6);
    // Une balise jamais finie : un navigateur n'affiche rien après, le découpeur non plus.
    if (contentStart === -1) break;
    closing.lastIndex = contentStart + 1;
    const close = closing.exec(html);
    blocks.push(
      html.slice(contentStart + 1, close ? close.index : html.length)
    );
    if (!close) break;
    opening.lastIndex = close.index + 7;
  }
  return blocks;
}

/**
 * Les règles simples (classe, id, élément, sans @media) des <style> de la
 * page qui cachent le texte ou donnent une couleur ou un fond, sans doublon,
 * indexées pour qu'un élément ne compare que celles qui peuvent le viser.
 */
function styleRules(html: string): StyleRules {
  const rules: StyleRules = { byKey: new Map(), tooMany: false };
  const known = new Map<string, StyleRule>();
  let order = 0;
  for (const block of styleBlocks(html)) {
    const css = block.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
    let depth = 0;
    let start = 0;
    let skipDepth = -1;
    let selector = "";
    for (let index = 0; index < css.length; index++) {
      const char = css[index];
      if (char === "{") {
        const head = css.slice(start, index).trim();
        if (depth === 0) {
          if (head.startsWith("@")) skipDepth = 0;
          else selector = head;
        }
        depth++;
        start = index + 1;
      } else if (char === "}") {
        depth = Math.max(0, depth - 1);
        if (depth === 0 && skipDepth === -1 && selector) {
          const d = declarations(css.slice(start, index));
          const hides = declarationsHide(d);
          const paint: Paint = {};
          applyPaint(d, paint);
          const painting = Object.keys(paint).length > 0;
          if (hides || painting) {
            const meaning = `${hides}|${painting ? JSON.stringify(paint) : ""}`;
            for (const part of selector.split(",")) {
              const simple =
                /^([a-z][a-z0-9-]*)?((?:[.#][A-Za-z0-9_-]+)*)$/i.exec(
                  part.trim()
                );
              if (!simple || (!simple[1] && !simple[2])) continue;
              const pieces = simple[2]!.match(/[.#][A-Za-z0-9_-]+/g) ?? [];
              const tag = simple[1]?.toLowerCase() ?? null;
              const classes = pieces
                .filter(piece => piece.startsWith("."))
                .map(piece => piece.slice(1));
              const ids = pieces
                .filter(piece => piece.startsWith("#"))
                .map(piece => piece.slice(1));
              order += 1;
              const key = `${tag ?? ""}|${[...classes].sort().join(".")}|${[...ids].sort().join("#")}|${meaning}`;
              const same = known.get(key);
              if (same) {
                // La même règle répétée : elle ne compte qu'une fois, à sa dernière place.
                same.order = order;
                continue;
              }
              if (known.size >= STYLE_RULES_MAX) {
                rules.tooMany = true;
                return rules;
              }
              const rule: StyleRule = {
                tag,
                classes,
                ids,
                specificity:
                  ids.length * 10_000 + classes.length * 100 + (tag ? 1 : 0),
                order,
                hides,
                paint: painting ? paint : null,
              };
              known.set(key, rule);
              const index =
                ids.length > 0
                  ? `#${ids[0]}`
                  : classes.length > 0
                    ? `.${classes[0]}`
                    : tag!;
              const list = rules.byKey.get(index);
              if (list) list.push(rule);
              else rules.byKey.set(index, [rule]);
            }
          }
          selector = "";
        }
        if (depth === 0) skipDepth = -1;
        start = index + 1;
      } else if (char === ";" && depth === 0) {
        start = index + 1;
      }
    }
  }
  return rules;
}

type Attributes = Map<string, string>;

/** Les classes d'un élément. */
const classesOf = (attributes: Attributes): string[] =>
  (attributes.get("class") ?? "").split(/[\t\n\f\r ]+/).filter(Boolean);

/** Si un élément, par lui-même, se cache (`matched` : les règles des <style> qui le visent). */
function elementHides(
  name: string,
  attributes: Attributes,
  matched: readonly StyleRule[]
): boolean {
  if (attributes.has("hidden")) return true;
  if ((attributes.get("aria-hidden") ?? "").trim().toLowerCase() === "true")
    return true;
  if (name === "dialog" && !attributes.has("open")) return true;
  // Un popover reste fermé (display:none) tant qu'un script ne l'ouvre pas, sauf un <dialog> ouvert.
  if (
    attributes.has("popover") &&
    !(name === "dialog" && attributes.has("open"))
  )
    return true;
  if (
    name === "input" &&
    (attributes.get("type") ?? "").toLowerCase() === "hidden"
  )
    return true;
  const style = attributes.get("style");
  if (style && styleHides(style)) return true;
  const classes = classesOf(attributes);
  if (
    classes.some(value => HIDING_CLASSES.has(value.toLowerCase())) &&
    !classes.some(value => REVEALING_CLASS.test(value.toLowerCase()))
  )
    return true;
  return matched.some(rule => rule.hides);
}

/** La couleur et le fond qu'un élément se donne : attributs, puis règles des <style>, puis style en ligne. */
function elementPaint(
  name: string,
  attributes: Attributes,
  matched: readonly StyleRule[]
): Paint {
  const paint: Paint = {};
  // Un lien prend la couleur des liens du navigateur, pas celle de son parent.
  if (name === "a" && attributes.has("href")) paint.color = null;
  const legacy =
    name === "font" || name === "basefont"
      ? attributes.get("color")
      : name === "body"
        ? attributes.get("text")
        : undefined;
  const legacyText = legacy === undefined ? null : legacyColor(legacy);
  if (legacyText) paint.color = legacyText;
  const bgcolor = BGCOLOR_ELEMENTS.has(name)
    ? attributes.get("bgcolor")
    : undefined;
  const legacyBackground = bgcolor === undefined ? null : legacyColor(bgcolor);
  if (legacyBackground) paint.background = legacyBackground;
  for (const rule of matched) {
    if (!rule.paint) continue;
    if ("color" in rule.paint) paint.color = rule.paint.color;
    if ("background" in rule.paint) paint.background = rule.paint.background;
  }
  const style = attributes.get("style");
  if (style) applyPaint(declarations(style), paint);
  return paint;
}

/** Les attributs d'une balise ouvrante (noms en minuscules, première occurrence gardée, entités décodées). */
function parseAttributes(source: string): Attributes {
  const attributes: Attributes = new Map();
  const pattern = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1]!.toLowerCase();
    if (attributes.has(name)) continue;
    attributes.set(
      name,
      decodeEntities(match[2] ?? match[3] ?? match[4] ?? "")
    );
  }
  return attributes;
}

/** La fin d'une balise (l'index après « > »), en sautant les valeurs entre guillemets ; -1 si la page finit avant. */
function tagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let index = from; index < html.length; index++) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      // Un guillemet ne s'ouvre qu'après « = » (une valeur d'attribut), comme chez un navigateur.
      let back = index - 1;
      while (back >= from && /\s/.test(html[back]!)) back--;
      if (html[back] === "=") quote = char;
    } else if (char === ">") return index + 1;
  }
  return -1;
}

/** « </script » ou « <script » suivi d'un blanc, de « / » ou de « > » (sans la casse), à une position donnée. */
const SCRIPT_END_AT = /<\/script[\t\n\f\r />]/iy;
const SCRIPT_START_AT = /<script[\t\n\f\r />]/iy;

/**
 * La fin du contenu d'un <script> (l'index de son « </script »), -1 s'il
 * n'est jamais fermé. Comme un navigateur : après « <!-- », un
 * « <script » ouvre un double échappement où « </script » ne ferme plus
 * rien (il revient à l'échappement simple) ; « --> » sort des deux. Une seule
 * passe (chaque recherche reprend où la précédente s'est arrêtée).
 */
function scriptDataEnd(html: string, from: number): number {
  const matchesAt = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return pattern.test(html);
  };
  const endTags = /<\/script[\t\n\f\r />]/gi;
  let state: "data" | "escaped" | "double" = "data";
  let at = from;
  let nextDashes = -2;
  let nextEnd = -2;
  for (;;) {
    if (nextDashes !== -1 && nextDashes < at)
      nextDashes = html.indexOf("-->", at);
    if (state === "double") {
      if (nextEnd !== -1 && nextEnd < at) {
        endTags.lastIndex = at;
        nextEnd = endTags.exec(html)?.index ?? -1;
      }
      if (nextDashes !== -1 && (nextEnd === -1 || nextDashes < nextEnd)) {
        state = "data";
        at = nextDashes + 3;
      } else if (nextEnd !== -1) {
        state = "escaped";
        at = nextEnd + 8;
      } else return -1;
      continue;
    }
    const lt = html.indexOf("<", at);
    if (
      state === "escaped" &&
      nextDashes !== -1 &&
      (lt === -1 || nextDashes < lt)
    ) {
      state = "data";
      at = nextDashes + 3;
      continue;
    }
    if (lt === -1) return -1;
    if (matchesAt(SCRIPT_END_AT, lt)) return lt;
    if (state === "data" && html.startsWith("<!--", lt)) {
      // Les deux tirets de « <!-- » peuvent commencer le « --> » qui ferme (« <!--> »).
      state = "escaped";
      at = lt + 2;
    } else if (state === "escaped" && matchesAt(SCRIPT_START_AT, lt)) {
      state = "double";
      at = lt + 7;
    } else at = lt + 1;
  }
}

type Frame = {
  name: string;
  /** Caché aux yeux du visiteur : compté. */
  hidden: boolean;
  /** Mis de côté sans compter. */
  aside: boolean;
  foreign: boolean;
  /** L'élément se cache par ses propres attributs (un navigateur recrée ses copies avec eux). */
  ownHidden: boolean;
  /** Ordre d'ouverture. */
  seq: number;
  /** Retiré de la pile par un navigateur, gardé ici pour ce qu'il cachait : aucune fermeture ne le trouve plus. */
  ghost: boolean;
  /** Index de l'élément spécial le plus proche (lui compris), -1 sans. */
  special: number;
  /** Nombre d'éléments spéciaux de la racine à lui. */
  specials: number;
  /** Index de la limite de portée la plus proche (portée ordinaire, d'un bouton, d'une liste). */
  boundary: number;
  buttonBoundary: number;
  listBoundary: number;
  /** Index de la limite de la portée d'un tableau (table, template, html, select) la plus proche. */
  tableBoundary: number;
  /** Index de la marque (cellule, légende…) la plus proche. */
  marker: number;
  /** Index de l'élément HTML (hors SVG et MathML) le plus proche. */
  htmlAt: number;
  /** Élément MathML (sinon SVG, pour un élément étranger). */
  math: boolean;
  /** Point d'intégration : ce qui s'y ouvre redevient HTML. */
  point: boolean;
  /**
   * Élément de mise en forme ouvert dans un <select> (ou recréé d'un tel
   * élément) : les navigateurs récents le gardent, les anciens l'ignorent ;
   * il cache comme chez les premiers, sa balise de fin ne ferme rien comme
   * chez les seconds (prudence).
   */
  phantom: boolean;
  /** Sa couleur et son fond (attributs, règles, style), recréés avec ses copies. */
  paint: Paint;
  /** La couleur de son texte et le fond derrière lui. */
  color: Rgba | null;
  background: Rgba | null;
  /** Son texte se lit à peine (couleur trop proche du fond) : compté comme caché. */
  faint: boolean;
  /** Le texte et les liens écrits depuis son ouverture commencent à ces index (shadow DOM déclaratif). */
  outAt: number;
  linksAt: number;
  /** <details> fermé : si son premier <summary> est caché (null pour tout autre élément). */
  summaryHidden: boolean | null;
  summaryTaken: boolean;
};

/** Un élément de mise en forme fermé sans sa balise, que le navigateur garde dans sa liste. */
type PendingFormatting = {
  name: string;
  seq: number;
  hidden: boolean;
  phantom: boolean;
  paint: Paint;
};

type Count = { hidden: number };

/** Le texte sans ses caractères invisibles, sans les compter. */
function stripInvisible(text: string): string {
  const plain = text
    .replace(COUNTED_INVISIBLE, "")
    .replace(SILENT_INVISIBLE, "");
  return plain.includes(NUL) ? plain.split(NUL).join("") : plain;
}

function countInvisible(text: string, count: Count): string {
  const counted = text.match(COUNTED_INVISIBLE);
  if (counted) count.hidden += counted.length;
  return stripInvisible(text);
}

/** Le texte sans ses caractères invisibles, et leur nombre (pour un texte venu d'ailleurs que du HTML, un PDF). */
export function withoutInvisible(text: string): {
  text: string;
  invisible: number;
} {
  const count: Count = { hidden: 0 };
  return { text: countInvisible(text, count), invisible: count.hidden };
}

const collapsedLength = (text: string) =>
  text.replace(/\s+/g, " ").trim().length;

/** Le nombre de marques « balise retirée » qu'ajoute la lecture stricte des balises de données externes. */
export function imitatesExternalTag(value: string): boolean {
  const marks = (text: string) => text.split("[balise retirée]").length - 1;
  return marks(neutralizeExternalText(value)) > marks(value);
}

/** La fin d'un commentaire (après « --> » ou « --!> »), -1 s'il n'est jamais fermé ; une seule passe. */
function commentEnd(html: string, from: number): number {
  let at = from;
  for (;;) {
    const dashes = html.indexOf("--", at);
    if (dashes === -1) return -1;
    if (html[dashes + 2] === ">") return dashes + 3;
    if (html.startsWith("!>", dashes + 2)) return dashes + 4;
    at = dashes + 1;
  }
}

/** Les règles des <style> qui visent un élément : aucune. */
const NO_RULES: readonly StyleRule[] = [];

/** Le texte d'une suite de morceaux, blancs simplifiés, une ligne par bloc. */
const joinedText = (parts: readonly string[]): string =>
  parts
    .join("")
    .replace(/[\t\f\r \u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, " ")
    .split("\n")
    .map(line => line.trim())
    .filter(line => line !== "")
    .join("\n")
    .trim();

/**
 * Le texte visible d'une page HTML déjà décodée en texte ; avec
 * `withHidden`, aussi tout son texte, caché compris (règle des conditions).
 */
export function htmlVisibleText(
  html: string,
  options: { withHidden?: boolean } = {}
): HtmlReading {
  const rules = styleRules(html);
  const count: Count = { hidden: 0 };
  const stack: Frame[] = [];
  /** Les index des éléments ouverts (hors fantômes), par nom, du plus ancien au plus récent. */
  const open = new Map<string, number[]>();
  const pending: PendingFormatting[] = [];
  let pendingHidden = 0;
  const dropPending = (at: number) => {
    if (pending[at]!.hidden) pendingHidden -= 1;
    pending.splice(at, 1);
  };
  /** Numéros des marques (cellules, légendes, <object>…) posées et pas encore effacées, comme dans un navigateur. */
  const markers: number[] = [];
  const out: string[] = [];
  /** Tout le texte, caché compris (withHidden). */
  const all: string[] | null = options.withHidden ? [] : null;
  const metas: MetaTag[] = [];
  const links: HtmlLink[] = [];
  let baseHref: string | null = null;
  let link: {
    href: string;
    nofollow: boolean;
    parts: string[];
    depth: number;
  } | null = null;
  let sequence = 0;
  let work = 0;
  let ruleWork = 0;
  let tooComplex = rules.tooMany;
  /** <html> ou <body> qui se cache : un navigateur n'affiche rien de la page. */
  let documentHidden = false;
  /** La couleur du texte et le fond de la page (blanc par défaut), que <html> et <body> peuvent changer. */
  let root: Painted = { color: null, background: WHITE };
  let rootFaint = false;
  /**
   * Les attributs de l'unique <html> et de l'unique <body> : une seconde
   * balise n'ajoute que les attributs absents, comme un navigateur.
   */
  const pageAttributes = {
    html: new Map<string, string>(),
    body: new Map<string, string>(),
  };
  let headSeen = false;
  /** Un <form> a été ouvert (hors <template>) et pas fermé par sa balise : un navigateur ignore les suivants. */
  let formPointer = false;
  let sawText = false;

  const top = () => stack[stack.length - 1];
  const state = () => {
    const frame = top();
    return {
      hidden: frame?.hidden ?? false,
      aside: frame?.aside ?? false,
      foreign: frame?.foreign ?? false,
      faint: frame ? frame.faint : rootFaint,
    };
  };
  /** Les règles des <style> qui visent un élément, de la plus faible à la plus forte (travail borné). */
  const matchRules = (
    name: string,
    attributes: Attributes
  ): readonly StyleRule[] => {
    if (rules.byKey.size === 0) return NO_RULES;
    const classes = new Set(classesOf(attributes));
    const id = attributes.get("id") ?? null;
    const matched: StyleRule[] = [];
    const consider = (key: string) => {
      for (const rule of rules.byKey.get(key) ?? NO_RULES) {
        if (++ruleWork > RULE_WORK_MAX) {
          tooComplex = true;
          return;
        }
        if (
          (rule.tag === null || rule.tag === name) &&
          rule.classes.every(value => classes.has(value)) &&
          rule.ids.every(value => value === id)
        )
          matched.push(rule);
      }
    };
    consider(name);
    for (const value of classes) consider(`.${value}`);
    if (id !== null) consider(`#${id}`);
    return matched.sort(
      (left, right) =>
        left.specificity - right.specificity || left.order - right.order
    );
  };
  /** La couleur et le fond de la page : <body> sur <html> sur le blanc, règles des <style> comprises. */
  const paintPage = () => {
    let page: Painted = { color: null, background: WHITE };
    for (const name of ["html", "body"] as const) {
      const attributes = pageAttributes[name];
      page = painted(
        elementPaint(name, attributes, matchRules(name, attributes)),
        page
      );
    }
    root = page;
    rootFaint = faint(root);
  };
  // <html> et <body> existent même sans leur balise : les règles qui les visent s'appliquent.
  paintPage();
  /** La couleur et le fond d'un élément ouvert sous l'élément courant (ou la page). */
  const paintedUnder = (paint: Paint): Painted => {
    const above = top();
    return painted(
      paint,
      above ? { color: above.color, background: above.background } : root
    );
  };
  const emitText = (
    raw: string,
    decode = true,
    mode?: "aside" | "hidden" | "visible"
  ) => {
    if (mode === undefined) {
      const blank = !/[^\t\n\f\r ]/.test(raw);
      if (!blank) sawText = true;
      // Comme un navigateur : le texte recrée les éléments de mise en forme fermés sans leur balise (pas un
      // blanc posé dans un tableau, ni dans un SVG ou un MathML).
      if (
        !inForeignContent() &&
        !(blank && TABLE_TEXT_CONTEXTS.has(top()?.name ?? "")) &&
        !reconstruct()
      )
        return;
    }
    // Tout le texte de la page (règle des conditions), hors scripts et styles (mis de côté sans compter).
    if (all !== null && mode !== "aside")
      all.push(
        stripInvisible(decode ? decodeEntities(raw) : raw).replace(
          /[\n\v]/g,
          " "
        )
      );
    const current = state();
    const where =
      mode === "aside" || current.aside
        ? "aside"
        : mode === "hidden" ||
            current.hidden ||
            (mode === undefined && current.faint)
          ? "hidden"
          : "visible";
    if (where === "aside") return;
    const text = countInvisible(decode ? decodeEntities(raw) : raw, count);
    if (where === "hidden") {
      count.hidden += collapsedLength(text);
      return;
    }
    // Un saut de ligne du source n'est qu'un blanc : seuls les blocs coupent les lignes.
    const flowing = text.replace(/[\n\v]/g, " ");
    out.push(flowing);
    if (link) link.parts.push(flowing);
  };
  const block = () => {
    if (all !== null) all.push("\n");
    if (!state().hidden && !state().aside) out.push("\n");
  };
  const closeLink = () => {
    if (!link) return;
    const text = link.parts.join("").replace(/\s+/g, " ").trim();
    links.push({ href: link.href, text, nofollow: link.nofollow });
    link = null;
  };
  /**
   * L'hôte d'un shadow DOM déclaratif (l'élément courant) : un navigateur ne
   * peint plus ses enfants, même ceux écrits avant le <template> (prudence :
   * comptés cachés, qu'un <slot> les montre ou non).
   */
  const hideShadowHost = () => {
    const host = top();
    if (!host) {
      // L'hôte est le <body> : rien de la page n'est peint.
      documentHidden = true;
      return;
    }
    if (host.hidden || host.aside) return;
    const shown = out.splice(host.outAt);
    count.hidden += collapsedLength(shown.join(""));
    links.length = Math.min(links.length, host.linksAt);
    if (link && link.depth >= stack.length) link = null;
    host.hidden = true;
  };

  /** L'élément courant est un élément SVG ou MathML (hors point d'intégration) : ses règles, pas celles du HTML. */
  const inForeignContent = (): boolean => {
    const frame = top();
    return frame !== undefined && frame.foreign && !frame.point;
  };
  /** Ouvre un élément sous l'élément courant ; false (page écartée) au-delà de la profondeur permise. */
  const push = (
    name: string,
    own: boolean,
    options: {
      htmlPoint?: boolean;
      phantom?: boolean;
      paint?: Paint;
      /** Un <details> sans `open`. */
      closed?: boolean;
    } = {}
  ): boolean => {
    if (stack.length >= HTML_MAX_DEPTH) {
      tooComplex = true;
      return false;
    }
    const index = stack.length;
    const above = top();
    // Sous un point d'intégration (foreignObject, desc…), les éléments redeviennent HTML (toujours mis de côté).
    const nested = inForeignContent();
    const foreign = name === "svg" || name === "math" || nested;
    const isHtml = !foreign;
    // Comme un navigateur : dans un SVG ou un MathML, un élément prend l'espace de son parent (un <math>
    // dans un SVG est un élément SVG) ; seul un <svg> sous annotation-xml redevient SVG.
    const math = !foreign
      ? false
      : !nested
        ? name === "math"
        : name === "svg" && above!.name === "annotation-xml"
          ? false
          : above!.math;
    // foreignObject, desc et title d'un SVG, mi… et annotation-xml d'un MathML (pas l'inverse).
    const foreignSpecial =
      foreign && (math ? MATH_SPECIAL : SVG_SPECIAL).has(name);
    // Un <select> borne aussi les fermetures : un navigateur n'y lit que ses options (prudence).
    const boundary = isHtml
      ? SCOPE_BOUNDARIES.has(name) || name === "select"
      : foreignSpecial;
    const special = isHtml ? SPECIAL_ELEMENTS.has(name) : foreignSpecial;
    // Le caché d'un élément de mise en forme en attente n'est pas hérité : il suit sa balise de fin.
    let hidden =
      (above?.hidden ?? false) ||
      own ||
      FALLBACK_ELEMENTS.has(name) ||
      (isHtml && UA_HIDDEN_ELEMENTS.has(name));
    // Le premier <summary> d'un <details> fermé reste visible (le reste du <details> est caché).
    if (
      isHtml &&
      name === "summary" &&
      above !== undefined &&
      above.summaryHidden !== null &&
      !above.summaryTaken
    ) {
      above.summaryTaken = true;
      hidden = above.summaryHidden || own;
    }
    const closed = isHtml && options.closed === true;
    const paint = options.paint ?? {};
    const colors = paintedUnder(paint);
    stack.push({
      name,
      hidden: hidden || closed,
      aside: (above?.aside ?? false) || ASIDE_ELEMENTS.has(name),
      foreign,
      ownHidden: own,
      seq: ++sequence,
      ghost: false,
      special: special ? index : (above?.special ?? -1),
      specials: (above?.specials ?? 0) + (special ? 1 : 0),
      boundary: boundary ? index : (above?.boundary ?? -1),
      buttonBoundary:
        boundary || (isHtml && name === "button")
          ? index
          : (above?.buttonBoundary ?? -1),
      listBoundary:
        boundary || (isHtml && (name === "ol" || name === "ul"))
          ? index
          : (above?.listBoundary ?? -1),
      tableBoundary:
        isHtml && TABLE_SCOPE_BOUNDARIES.has(name)
          ? index
          : (above?.tableBoundary ?? -1),
      marker: isHtml && MARKERS.has(name) ? index : (above?.marker ?? -1),
      htmlAt: isHtml ? index : (above?.htmlAt ?? -1),
      math,
      point:
        foreignSpecial &&
        (name !== "annotation-xml" || options.htmlPoint !== false),
      phantom:
        isHtml &&
        FORMATTING_ELEMENTS.has(name) &&
        (options.phantom === true || nearestOpen("select") !== -1),
      paint,
      color: colors.color,
      background: colors.background,
      faint: faint(colors),
      outAt: out.length,
      linksAt: links.length,
      summaryHidden: closed ? hidden : null,
      summaryTaken: false,
    });
    if (isHtml && MARKERS.has(name)) markers.push(sequence);
    const key = isHtml ? name : FOREIGN_KEY + name;
    const indexes = open.get(key);
    if (indexes) indexes.push(index);
    else open.set(key, [index]);
    return true;
  };
  /** L'élément HTML `name` ouvert le plus proche (ou SVG et MathML, avec `foreign`), ou -1. */
  const nearestOpen = (name: string, foreign = false): number => {
    const indexes = open.get(foreign ? FOREIGN_KEY + name : name);
    return indexes && indexes.length > 0 ? indexes[indexes.length - 1]! : -1;
  };
  const keyOf = (frame: Frame) =>
    frame.foreign ? FOREIGN_KEY + frame.name : frame.name;
  const forget = (frame: Frame, index: number) => {
    const indexes = open.get(keyOf(frame))!;
    const at = indexes.lastIndexOf(index);
    if (at !== -1) indexes.splice(at, 1);
  };
  /**
   * Un élément de mise en forme fermé sans sa balise : un navigateur le garde
   * dans sa liste et le recrée autour du texte qui suit (caché s'il se cachait).
   */
  const keepPending = (frame: Frame) => {
    if (frame.foreign || !FORMATTING_ELEMENTS.has(frame.name)) return;
    const lastMarker = markers.at(-1) ?? -1;
    if (frame.ownHidden) {
      if (pendingHidden >= PENDING_HIDDEN_MAX) {
        tooComplex = true;
        return;
      }
      pendingHidden += 1;
    } else {
      // Comme l'« arche de Noé » d'un navigateur : trois éléments visibles du même nom au plus.
      let same = 0;
      for (let at = pending.length - 1; at >= 0; at--) {
        const entry = pending[at]!;
        if (entry.seq < lastMarker) break;
        if (entry.name !== frame.name || entry.hidden) continue;
        same += 1;
        if (same >= 3) {
          dropPending(at);
          break;
        }
      }
    }
    // Liste bornée : au-delà, le plus ancien élément visible en sort.
    if (pending.length >= PENDING_MAX) {
      const oldest = pending.findIndex(entry => !entry.hidden);
      if (oldest !== -1) dropPending(oldest);
    }
    // La liste reste dans l'ordre d'ouverture (une fermeture dépile du plus récent au plus ancien).
    let low = 0;
    let high = pending.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pending[middle]!.seq < frame.seq) low = middle + 1;
      else high = middle;
    }
    pending.splice(low, 0, {
      name: frame.name,
      seq: frame.seq,
      hidden: frame.ownHidden,
      phantom: frame.phantom,
      paint: frame.paint,
    });
  };
  /**
   * Comme un navigateur : les éléments de mise en forme fermés sans leur
   * balise (après la dernière marque) sont recréés sous l'élément courant,
   * avec leurs propres attributs (cachés s'ils se cachaient). false : page
   * trop profonde.
   */
  const reconstruct = (): boolean => {
    if (pending.length === 0) return true;
    const lastMarker = markers.at(-1) ?? -1;
    const entries = pending
      .filter(entry => entry.seq > lastMarker)
      .sort((a, b) => a.seq - b.seq);
    for (const entry of entries) {
      dropPending(pending.indexOf(entry));
      if (
        !push(entry.name, entry.hidden, {
          phantom: entry.phantom,
          paint: entry.paint,
        })
      )
        return false;
    }
    return true;
  };
  /**
   * Un élément de mise en forme fermé sans sa balise a pu être recréé par un
   * navigateur au-dessus de l'élément courant : les règles qui ne regardent
   * que l'élément courant ne s'appliquent plus (prudence).
   */
  const reconstructs = (): boolean => {
    const lastMarker = markers.at(-1) ?? -1;
    return pending.some(entry => entry.seq > lastMarker);
  };
  /** Dépile jusqu'à `length` éléments ; `closed` est l'élément fermé par sa propre balise (pas recréé). */
  const popTo = (length: number, closed: Frame | null = null) => {
    let clear = false;
    while (stack.length > length) {
      const frame = stack.pop()!;
      if (frame.ghost) continue;
      open.get(keyOf(frame))!.pop();
      if (frame !== closed) keepPending(frame);
      if (
        !frame.foreign &&
        MARKERS.has(frame.name) &&
        (frame === closed || CELLS.has(frame.name))
      )
        clear = true;
    }
    // Fermer une cellule (ou une marque par sa balise) efface, comme un navigateur, les éléments de mise en
    // forme ouverts après la dernière marque (une seule fois, prudence).
    if (clear) {
      const last = markers.pop() ?? -1;
      for (let at = pending.length - 1; at >= 0; at--)
        if (pending[at]!.seq > last) dropPending(at);
    }
    if (link && link.depth > stack.length) closeLink();
  };
  /** Ferme l'élément `name` le plus proche s'il est dans la portée (ordinaire, d'un bouton ou d'une liste). */
  const closeInScope = (
    name: string,
    scope: "default" | "button" | "list" = "default"
  ): boolean => {
    const at = nearestOpen(name);
    const frame = top();
    if (at === -1 || !frame) return false;
    const limit =
      scope === "button"
        ? frame.buttonBoundary
        : scope === "list"
          ? frame.listBoundary
          : frame.boundary;
    if (at < limit) return false;
    popTo(at, stack[at]!);
    return true;
  };
  /** Dans un SVG ou un MathML : ferme l'élément du même nom s'il y est ouvert ; sinon, les règles du HTML. */
  const closeForeign = (name: string): boolean => {
    const at = nearestOpen(name, true);
    const frame = top();
    if (at === -1 || !frame || at <= frame.htmlAt) return false;
    popTo(at, stack[at]!);
    return true;
  };
  /** Une fermeture d'élément ordinaire : ignorée si un élément spécial est ouvert dedans (comme un navigateur). */
  const closeOrdinary = (name: string) => {
    const at = nearestOpen(name);
    const frame = top();
    if (at === -1 || !frame) return;
    if (frame.special > at) return;
    popTo(at, stack[at]!);
  };
  /**
   * La fermeture d'un élément de mise en forme (algorithme d'adoption d'un
   * navigateur, réduit à ce qui compte pour la visibilité) : les éléments
   * spéciaux ouverts dedans restent ouverts, avec tout ce qui les cachait ;
   * l'élément et les éléments ordinaires entre eux ne se ferment plus ; ce qui
   * suit le dernier élément spécial se ferme. `opening` : ouverture d'un <a>
   * dans un autre.
   */
  const closeFormatting = (name: string, opening = false): void => {
    const frame = top();
    const marker = frame?.marker ?? -1;
    const at = nearestOpen(name);
    const lastMarker = markers.at(-1) ?? -1;
    const eligible = at > marker && stack[at]!.seq > lastMarker ? at : -1;
    let latestPending = -1;
    for (let index = pending.length - 1; index >= 0; index--)
      if (pending[index]!.name === name && pending[index]!.seq > lastMarker) {
        latestPending = index;
        break;
      }
    if (
      latestPending !== -1 &&
      (eligible === -1 || pending[latestPending]!.seq > stack[eligible]!.seq)
    ) {
      // Jamais recréé depuis : la balise de fin le retire de la liste, sans rien fermer.
      dropPending(latestPending);
      return;
    }
    if (eligible === -1 || !frame) {
      if (!opening) closeOrdinary(name);
      return;
    }
    // Ouvert dans un <select> : un ancien navigateur ne l'a jamais eu, rien n'est fermé (prudence).
    if (stack[eligible]!.phantom) return;
    if (at < frame.boundary) return;
    const fe = stack[at]!;
    if (frame.special <= at) {
      popTo(at, fe);
      return;
    }
    // Huit éléments spéciaux ou plus : un navigateur s'arrête en chemin ; rien n'est fermé ici (prudence).
    if (frame.specials - fe.specials > 7) return;
    const furthest = frame.special;
    // De l'élément spécial le plus profond vers l'élément fermé : un élément ordinaire quitte la pile ;
    // un élément de mise en forme est recréé (trois au plus entre deux éléments spéciaux).
    let counter = 0;
    for (let index = furthest - 1; index >= at; index--) {
      if (++work > MISNESTING_WORK_MAX) {
        tooComplex = true;
        return;
      }
      const between = stack[index]!;
      if (between.ghost) continue;
      if (index !== at && SPECIAL_ELEMENTS.has(between.name)) {
        counter = 0;
        continue;
      }
      counter += 1;
      if (
        index === at ||
        !FORMATTING_ELEMENTS.has(between.name) ||
        counter > 3
      ) {
        between.ghost = true;
        forget(between, index);
      }
    }
    popTo(furthest + 1);
  };

  /** L'index de l'élément `name` ouvert dans la portée du tableau courant, ou -1. */
  const inTableScope = (name: string): number => {
    const at = nearestOpen(name);
    const frame = top();
    return at !== -1 && frame && at >= frame.tableBoundary ? at : -1;
  };
  /** <rb>, <rtc> (et <rp>, <rt> sauf <rtc>) : un navigateur ferme les fins implicites ouvertes dans le <ruby>. */
  const closeRubyEnds = (name: string): void => {
    const ruby = nearestOpen("ruby");
    if (ruby === -1 || ruby < (top()?.boundary ?? -1)) return;
    for (;;) {
      const frame = top();
      if (!frame || stack.length - 1 <= ruby || frame.foreign) return;
      if (!IMPLIED_END_TAGS.has(frame.name)) return;
      if (frame.name === "rtc" && (name === "rp" || name === "rt")) return;
      popTo(stack.length - 1, frame);
    }
  };
  /** L'index du <select> qui borne la portée courante, ou -1. */
  const openSelect = (): number => {
    const at = top()?.tableBoundary ?? -1;
    return at !== -1 && stack[at]!.name === "select" ? at : -1;
  };
  /**
   * Dans un <select> ouvert dans un tableau, une partie du tableau (ouverture,
   * ou fermeture d'une partie ouverte) ferme le <select>, comme dans un navigateur.
   */
  const leaveSelectInTable = (name: string, end: boolean): void => {
    for (;;) {
      const at = openSelect();
      if (at === -1) return;
      const table = nearestOpen("table");
      if (table === -1 || table > at) return;
      if (end) {
        const target = nearestOpen(name);
        const floor = at > 0 ? stack[at - 1]!.tableBoundary : -1;
        if (target === -1 || target > at || target < floor) return;
      }
      popTo(at, stack[at]!);
    }
  };
  /** Dans le tableau courant, la ligne vide d'un nouveau corps (tbody implicite si aucun n'est ouvert). */
  const tableBody = (table: number): boolean => {
    const section = Math.max(
      inTableScope("tbody"),
      inTableScope("thead"),
      inTableScope("tfoot")
    );
    if (section !== -1) {
      popTo(section + 1);
      return true;
    }
    popTo(table + 1);
    return stack[table]!.name === "template" || push("tbody", false);
  };
  /**
   * Les parties d'un tableau, comme dans un navigateur : hors d'un tableau,
   * elles sont ignorées (false : rien n'est ouvert) ; une ouverture ferme la
   * cellule, la légende ou la ligne en cours ; une cellule sans ligne en
   * reçoit une implicite ; un <table> hors cellule ferme le tableau courant.
   */
  const tableStart = (name: string): boolean => {
    if (SELECT_TABLE_PARTS.has(name)) leaveSelectInTable(name, false);
    const frame = top();
    const tableAt = frame?.tableBoundary ?? -1;
    // Un <template> reçoit les parties d'un tableau comme un tableau, sans corps ni ligne implicites.
    const context = tableAt === -1 ? "" : stack[tableAt]!.name;
    const table = context === "table" || context === "template" ? tableAt : -1;
    if (name === "table") {
      if (context === "table" && stack[frame!.boundary]?.name === "table")
        popTo(table, stack[table]!);
      return true;
    }
    if (table === -1) return false;
    const cell = Math.max(
      inTableScope("td"),
      inTableScope("th"),
      inTableScope("caption")
    );
    if (cell !== -1) popTo(cell, stack[cell]!);
    if (name === "td" || name === "th") {
      const row = inTableScope("tr");
      if (row !== -1) {
        popTo(row + 1);
        return true;
      }
      if (context === "template") {
        popTo(table + 1);
        return true;
      }
      return tableBody(table) && push("tr", false);
    }
    const row = inTableScope("tr");
    if (row !== -1) popTo(row, stack[row]!);
    if (name === "tr") return tableBody(table);
    // <colgroup> et <col> ne contiennent jamais de texte : rien n'est ouvert.
    if (name === "col" || name === "colgroup") {
      const section = Math.max(
        inTableScope("tbody"),
        inTableScope("thead"),
        inTableScope("tfoot")
      );
      if (section !== -1) popTo(section, stack[section]!);
      popTo(table + 1);
      return false;
    }
    const section = Math.max(
      inTableScope("tbody"),
      inTableScope("thead"),
      inTableScope("tfoot")
    );
    if (section !== -1) popTo(section, stack[section]!);
    popTo(table + 1);
    return true;
  };
  /** </h1> à </h6> : un navigateur ferme le titre ouvert dans la portée, quel que soit son niveau. */
  const closeHeading = () => {
    const frame = top();
    if (!frame) return;
    let at = -1;
    for (const level of ["h1", "h2", "h3", "h4", "h5", "h6"])
      at = Math.max(at, nearestOpen(level));
    if (at === -1 || at < frame.boundary) return;
    popTo(at, stack[at]!);
  };
  /** Un <li> (ou <dd>, <dt>) ferme l'élément de liste ouvert, sauf derrière un élément spécial (hors address, div, p). */
  const closeListItem = (names: readonly string[]) => {
    for (let index = stack.length - 1; index >= 0; index--) {
      if (++work > MISNESTING_WORK_MAX) {
        tooComplex = true;
        return;
      }
      const frame = stack[index]!;
      if (frame.ghost) continue;
      if (!frame.foreign && names.includes(frame.name)) {
        popTo(index, frame);
        return;
      }
      if (
        frame.special === index &&
        frame.name !== "address" &&
        frame.name !== "div" &&
        frame.name !== "p"
      )
        return;
    }
  };
  /**
   * </form> : un navigateur ferme les fins implicites (p, li, option…), puis
   * retire le formulaire seul ; ce qui y est encore ouvert le reste (avec ce
   * qui le cachait).
   */
  const closeForm = () => {
    if (nearestOpen("template") === -1) formPointer = false;
    const at = nearestOpen("form");
    const frame = top();
    if (at === -1 || !frame || at < frame.boundary) return;
    let length = stack.length;
    while (length - 1 > at) {
      const above = stack[length - 1]!;
      if (!above.ghost && !IMPLIED_END_TAGS.has(above.name)) break;
      length -= 1;
    }
    if (length - 1 === at) {
      popTo(at, stack[at]!);
      return;
    }
    popTo(length);
    stack[at]!.ghost = true;
    forget(stack[at]!, at);
  };

  let index = 0;
  while (index < html.length && !tooComplex) {
    const lt = html.indexOf("<", index);
    if (lt === -1) {
      emitText(html.slice(index));
      break;
    }
    if (lt > index) emitText(html.slice(index, lt));
    const next = html[lt + 1] ?? "";
    if (html.startsWith("<!--", lt)) {
      // « <!--> » et « <!---> » sont des commentaires vides ; un commentaire non fermé court jusqu'à la fin.
      if (html.startsWith("<!-->", lt)) {
        index = lt + 5;
        continue;
      }
      if (html.startsWith("<!--->", lt)) {
        index = lt + 6;
        continue;
      }
      const close = commentEnd(html, lt + 4);
      if (close === -1) break;
      index = close;
      continue;
    }
    if (next === "!" || next === "?") {
      // Doctype, CDATA hors SVG, instruction : jusqu'au prochain « > ».
      const end = html.indexOf(">", lt + 2);
      if (end === -1) break;
      index = end + 1;
      continue;
    }
    if (next === "/") {
      const nameMatch = /^<\/([A-Za-z][^\s/>]*)/.exec(html.slice(lt, lt + 64));
      if (!nameMatch) {
        // « </ » suivi d'autre chose : un commentaire factice jusqu'au « > ».
        const end = html.indexOf(">", lt + 2);
        if (end === -1) break;
        index = end + 1;
        continue;
      }
      const end = tagEnd(html, lt + 2);
      if (end === -1) break;
      const name = nameMatch[1]!.toLowerCase();
      // </p> et </br> font sortir d'un SVG ou d'un MathML, comme dans un navigateur.
      if (name === "p" || name === "br")
        while (inForeignContent()) popTo(stack.length - 1);
      if (name === "br") {
        block();
      } else if (name === "body" || name === "html") {
        // Comme un navigateur : ces fermetures ne ferment rien, le texte qui suit reste où il était.
      } else {
        if (BLOCK_ELEMENTS.has(name)) block();
        if (top()?.foreign && closeForeign(name)) {
          // Fermé dans le SVG ou le MathML.
        } else if (name === "p") closeInScope(name, "button");
        else if (/^h[1-6]$/.test(name)) closeHeading();
        else if (name === "li") closeInScope(name, "list");
        else if (name === "form") closeForm();
        else if (FORMATTING_ELEMENTS.has(name)) closeFormatting(name);
        else if (name === "template") {
          // Comme un navigateur : </template> ferme le <template> ouvert, quelle que soit la portée.
          const at = nearestOpen("template");
          if (at !== -1) popTo(at, stack[at]!);
        } else if (TABLE_ENDS.has(name)) {
          if (SELECT_TABLE_PARTS.has(name)) leaveSelectInTable(name, true);
          const at = inTableScope(name);
          if (at !== -1) popTo(at, stack[at]!);
        } else if (CLOSES_IN_SCOPE.has(name)) closeInScope(name);
        else closeOrdinary(name);
        if (name === "a") closeLink();
      }
      index = end;
      continue;
    }
    if (!/[A-Za-z]/.test(next)) {
      emitText("<", false);
      index = lt + 1;
      continue;
    }
    const end = tagEnd(html, lt + 1);
    // Une balise que la page ne ferme jamais : un navigateur n'affiche rien après.
    if (end === -1) break;
    const inner = html.slice(lt + 1, end - 1);
    const nameMatch = /^[A-Za-z][^\s/>]*/.exec(inner)!;
    const name = nameMatch[0].toLowerCase();
    const selfClosing = /\/\s*$/.test(inner);
    const attributes = parseAttributes(
      inner.slice(nameMatch[0].length).replace(/\/\s*$/, "")
    );
    index = end;
    let foreign = inForeignContent();
    if (
      foreign &&
      (BREAKS_OUT_OF_FOREIGN.has(name) ||
        (name === "font" &&
          ["color", "face", "size"].some(key => attributes.has(key))))
    ) {
      // Comme un navigateur : cette balise ferme le SVG ou le MathML ouvert (jusqu'à un élément HTML).
      while (inForeignContent()) popTo(stack.length - 1);
      foreign = false;
    }

    if (name === "meta") {
      const metaName = attributes.get("name") ?? attributes.get("property");
      if (metaName !== undefined)
        metas.push({
          name: metaName,
          content: attributes.get("content") ?? "",
        });
      continue;
    }
    if (name === "base" && baseHref === null && attributes.has("href")) {
      baseHref = attributes.get("href")!;
      continue;
    }
    // Un élément SVG ou MathML écrit « <x/> » est fermé aussitôt (pas un élément HTML).
    if (selfClosing && (foreign || name === "svg" || name === "math")) continue;
    // <head> se ferme tout seul devant une ouverture qu'il ne peut contenir (pas dans un <template>).
    if (!HEAD_CONTENT.has(name) && top()?.name === "head")
      popTo(stack.length - 1, top()!);
    const matched = matchRules(name, attributes);
    const own = elementHides(name, attributes, matched);
    if (name === "html" || name === "body") {
      // La couleur du texte et le fond de la page (le blanc par défaut).
      const known = pageAttributes[name];
      for (const [key, value] of attributes)
        if (!known.has(key)) known.set(key, value);
      paintPage();
    }
    if ((name === "html" || name === "body") && own) {
      // Un navigateur porte ces attributs sur l'unique <html> ou <body> : toute la page est cachée (même
      // écrite dans un SVG ou un <select>, prudence).
      documentHidden = true;
    }
    // <html> et <body> n'ouvrent rien (un navigateur les a déjà, implicites), ni un second <head>.
    if (
      !foreign &&
      (name === "html" ||
        name === "body" ||
        (name === "head" && (headSeen || stack.length > 0 || out.length > 0)))
    )
      continue;
    if (name === "head" && !foreign) headSeen = true;
    if (name === "frameset" && !foreign) {
      // Avant tout texte, un navigateur peut remplacer la page par des cadres : rien n'en est lu (prudence).
      if (!sawText) documentHidden = true;
      continue;
    }
    if (
      foreign &&
      (name === "template" || name === "script") &&
      nearestOpen("select") !== -1
    )
      // Dans un <select>, un ancien navigateur ignore le SVG et ouvre un vrai <template> ou <script> (dont
      // la suite peut ne jamais sortir) : tout est caché (prudence).
      documentHidden = true;
    if (SELECT_CLOSERS.has(name) && nearestOpen("select") !== -1) {
      const select = openSelect();
      if (foreign) {
        // Dans un SVG ou un MathML ouvert dans un <select>, les navigateurs divergent : tout est caché (prudence).
        documentHidden = true;
      } else if (select !== -1 && select >= (top()?.boundary ?? -1)) {
        // Comme un navigateur : ces ouvertures ferment le <select> ouvert (un second <select> n'ouvre rien).
        popTo(select, stack[select]!);
        if (name === "select") continue;
      }
    }
    if (name === "form" && !foreign) {
      // Comme un navigateur : un <form> dans un autre n'ouvre rien ; dans un tableau (hors cellule), il
      // est vide et ne ferme rien.
      const inTemplate = nearestOpen("template") !== -1;
      if (formPointer && !inTemplate) continue;
      // Dans un <select>, certains navigateurs ignorent le <form> : il ne compte pas (prudence).
      if (!inTemplate && nearestOpen("select") === -1) formPointer = true;
      if (stack[top()?.boundary ?? -1]?.name === "table") continue;
    }
    if (!foreign) {
      // Comme un navigateur : un élément de liste ferme le précédent, un titre le titre courant, un bouton le bouton.
      if (name === "li") closeListItem(["li"]);
      else if (name === "button") closeInScope("button");
      else if (name === "dd" || name === "dt") closeListItem(["dd", "dt"]);
      else if (RUBY_PARTS.has(name)) closeRubyEnds(name);
      else if (
        /^h[1-6]$/.test(name) &&
        /^h[1-6]$/.test(top()?.name ?? "") &&
        !reconstructs()
      )
        popTo(stack.length - 1, top()!);
      else if (
        (name === "option" || name === "optgroup") &&
        top()?.name === "option" &&
        !reconstructs()
      )
        popTo(stack.length - 1, top()!);
      // L'ouverture d'un bloc ferme un <p> ouvert dans la portée d'un bouton.
      if (CLOSES_P.has(name)) closeInScope("p", "button");
      if (name === "a" || name === "nobr") {
        // Un <a> dans un autre : le premier se ferme (adoption), sans fermer un élément spécial ouvert dedans.
        if (name === "a") closeLink();
        closeFormatting(name, true);
      }
      if (!NO_RECONSTRUCTION.has(name) && !reconstruct()) break;
    }
    if (BLOCK_ELEMENTS.has(name)) block();
    if (VOID_ELEMENTS.has(name) && !foreign) continue;

    const rawMode = RAW_TEXT[name];
    if (rawMode && !foreign) {
      // Contenu brut jusqu'à « </nom » suivi d'un blanc, de « / » ou de « > » (un <script> suit ses
      // échappements) : un contenu jamais fermé court jusqu'à la fin.
      let contentEnd: number;
      if (name === "script") contentEnd = scriptDataEnd(html, index);
      else {
        const closer = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi");
        closer.lastIndex = index;
        contentEnd = closer.exec(html)?.index ?? -1;
      }
      const content = html.slice(
        index,
        contentEnd === -1 ? html.length : contentEnd
      );
      // Dans un <select>, un navigateur peut lire ce contenu comme du balisage : ce qui peut y fermer le
      // <select> ou cacher la page fait tout cacher (prudence).
      if (
        name !== "script" &&
        nearestOpen("select") !== -1 &&
        SELECT_ESCAPES.test(content)
      )
        documentHidden = true;
      // Un texte brut visible (textarea, xmp) dont la couleur se lit à peine sur son fond : caché.
      const faintRaw =
        rawMode === "visible" &&
        faint(paintedUnder(elementPaint(name, attributes, matched)));
      const mode = own || faintRaw ? "hidden" : rawMode;
      emitText(content, RCDATA.has(name), mode);
      if (contentEnd === -1) break;
      const closeEnd = tagEnd(html, contentEnd + 2);
      index = closeEnd === -1 ? html.length : closeEnd;
      if (BLOCK_ELEMENTS.has(name)) block();
      continue;
    }
    if (name === "plaintext") {
      emitText(html.slice(index), false);
      break;
    }
    if (
      (TABLE_PARTS.has(name) || name === "table") &&
      !foreign &&
      !tableStart(name)
    )
      continue;
    // Un shadow DOM déclaratif : l'élément courant devient son hôte, ses enfants ne sont plus peints.
    if (
      !foreign &&
      name === "template" &&
      (attributes.has("shadowrootmode") || attributes.has("shadowroot"))
    )
      hideShadowHost();
    const htmlPoint = /^(?:text\/html|application\/xhtml\+xml)$/i.test(
      attributes.get("encoding") ?? ""
    );
    if (
      !push(name, own, {
        htmlPoint,
        paint: elementPaint(name, attributes, matched),
        closed: name === "details" && !attributes.has("open"),
      })
    )
      break;
    if (name === "a" && attributes.has("href")) {
      const current = state();
      if (!current.hidden && !current.aside && !current.faint)
        link = {
          href: attributes.get("href")!.trim(),
          nofollow: (attributes.get("rel") ?? "")
            .toLowerCase()
            .split(/\s+/)
            .includes("nofollow"),
          parts: [],
          depth: stack.length,
        };
    }
  }
  closeLink();

  let text = joinedText(out);
  if (documentHidden) {
    count.hidden += collapsedLength(text);
    text = "";
    links.length = 0;
  }

  const hiddenChars = count.hidden;
  const visibleChars = text.length;
  let discard: HtmlDiscard | null = null;
  if (imitatesExternalTag(html) || imitatesExternalTag(text))
    discard = "tag_imitation";
  else if (tooComplex) discard = "too_complex";
  else if (
    hiddenChars > HIDDEN_TEXT_MAX_CHARS ||
    (hiddenChars > HIDDEN_TEXT_RATIO_MIN_CHARS &&
      hiddenChars > HIDDEN_TEXT_MAX_RATIO * (hiddenChars + visibleChars))
  )
    discard = "hidden_text";
  return {
    text,
    hiddenChars,
    metas,
    links,
    baseHref,
    discard,
    allText: all === null ? null : joinedText(all),
  };
}

/**
 * Le jeu de caractères d'une page, comme un navigateur : une marque d'ordre
 * des octets d'abord (UTF-8, UTF-16 BE ou LE), puis l'en-tête, puis une meta
 * des 2 048 premiers octets (qui ne peut pas dire UTF-16 : UTF-8), sinon
 * UTF-8.
 */
export function decodeHtmlBody(
  body: Buffer,
  contentType: string | null
): string {
  const fromHeader = /charset\s*=\s*"?([A-Za-z0-9._:-]+)/i.exec(
    contentType ?? ""
  )?.[1];
  const head = body.subarray(0, 2048).toString("latin1");
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/i.exec(
    head
  )?.[1];
  const bom =
    body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf
      ? "utf-8"
      : body[0] === 0xfe && body[1] === 0xff
        ? "utf-16be"
        : body[0] === 0xff && body[1] === 0xfe
          ? "utf-16le"
          : null;
  const meta =
    fromMeta !== undefined && /^utf-16/i.test(fromMeta) ? "utf-8" : fromMeta;
  const label = bom ?? fromHeader ?? meta ?? "utf-8";
  try {
    return new TextDecoder(label.toLowerCase()).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}
