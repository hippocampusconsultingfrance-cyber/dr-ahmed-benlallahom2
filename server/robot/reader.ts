import { createHash } from "node:crypto";
import { domainToUnicode } from "node:url";
import { sql } from "drizzle-orm";
import {
  DOCUMENT_TEXT_MAX_CHARS,
  DOCUMENT_TEXT_MAX_DAYS,
  type DocumentAccessDecision,
  type DocumentOutcome,
  type SiteAccessState,
} from "../../shared/prospection/constants";
import { httpUrlOf } from "../../shared/prospection/csv";
import { neutralizeExternalText } from "../guardrails/externalText";
import { raiseAlert } from "./db/alerts";
import { appendAudit } from "./db/audit";
import { databaseError, rowsOf, type RobotDb } from "./db/client";
import { readGuard } from "./db/guard";
import {
  claimJob,
  completeJob,
  enqueueJob,
  failJob,
  releaseJob,
} from "./db/queue";
import { hostRefusal, sameSite } from "./web/address";
import { decodeHtmlBody, htmlVisibleText } from "./web/htmlVisibleText";
import { readPdfText, type PdfReader } from "./web/pdf";
import {
  ROBOTS_TRANSIENT,
  addressRefusalCode,
  fetchRobotsPolicy,
  productToken,
  type RobotsPolicy,
} from "./web/robotsTxt";
import {
  mediaType,
  type SafeFetch,
  type SafeFetchResult,
} from "./web/safeFetch";
import {
  TDM_SKIPPED,
  TDMREP_PATH,
  fetchTdmPolicy,
  headerReservation,
  metaNofollow,
  metaReservation,
  type TdmPolicy,
} from "./web/tdmrep";
import { TERMS_PAGES_MAX, termsLinkRank, termsProhibition } from "./web/terms";

/**
 * Le lecteur de pages (M3, EX-M3-01 à 04, ENF-05, ENF-26, CONF-09) : il lit
 * le site officiel d'un établissement, au rythme du domaine, et tient le
 * journal de lecture (prosp_documents : URL, date, empreinte, décision
 * d'accès, issue), que la base borne elle aussi (documents_guard).
 *
 * Pour un établissement (une tâche read_site par mois) :
 *  1. l'hôte du site doit être public (address.ts) ;
 *  2. robots.txt de l'origine : tout interdit, ou la page d'accueil
 *     interdite, et le site ne reçoit que /robots.txt ; un robots.txt refusé
 *     pour son adresse (adresse interne, redirection vers un autre site)
 *     bloque l'établissement sans rien dire de ce que permet le site ;
 *  3. le fichier TDMRep de chaque origine contactée (si son robots.txt le
 *     permet ; ses redirections suivent robots.txt) : une réserve sur la page
 *     d'accueil, et rien d'autre n'est demandé ; une redirection ou un lien
 *     vers une autre origine du site suit la réserve de cette origine ;
 *  4. la page d'accueil : une réserve (en-tête, meta) vaut pour tout le site ;
 *  5. au plus deux pages de conditions ou de mentions légales, repérées parmi
 *     tous les liens du même site (rel=nofollow, meta nofollow et PDF
 *     compris) : une interdiction de la collecte automatisée, cherchée dans
 *     tout le texte de la page (caché compris), bloque le domaine (aucun
 *     texte gardé pour les établissements de ce site, même d'une lecture
 *     précédente ; alerte tos_blocked_domain) ; une page de conditions qui
 *     n'a pas été lue en entier (interdite par robots.txt, PDF sans lecteur,
 *     type refusé, trop grande, redirection refusée, sans réponse, budget
 *     épuisé ; hors 404 et 410) laisse le site non vérifié (aucun texte
 *     gardé, échec compté, nouvel essai le mois suivant) ;
 *  6. les autres pages du même site, les plus utiles d'abord, jusqu'à
 *     max_pages_per_establishment pages demandées sur 24 heures (10 au plus,
 *     pages d'accueil et de conditions comprises) ; un PDF seulement avec
 *     ROBOT_READ_PDF.
 * Entre deux requêtes au site, redirections comprises : au moins
 * max(Crawl-delay, 2 s), d'un établissement à l'autre du même site pendant
 * une passe ; un Crawl-delay de plus de READ_CRAWL_DELAY_MAX_MS laisse le
 * site non lu ce mois-ci (aucune passe ne peut le suivre) ; l'arrêt général
 * est relu avant chaque page ; la lecture s'interrompt avant de dépasser le
 * budget de la passe. Un robots.txt ou un fichier TDMRep qui ne répond pas
 * (5xx, 429, absence de réponse) ne bloque pas le site : rien n'est lu, il
 * est réessayé (échec compté). Seul le texte visible d'une page permise,
 * neutralisé (balises des données externes), est gardé, 90 jours au plus.
 */

export const READ_JOB_TYPE = "read_site" as const;
export const READ_ACTOR = "robot:reader";
/** Intervalle minimal entre deux requêtes au même site (ENF-26). */
export const READ_MIN_DELAY_MS = 2_000;
/** Établissements lus par passe work. */
export const READ_ESTABLISHMENTS_PER_PASS = 5;
/** Tâches mises en file par passe. */
export const READ_ENQUEUE_PER_PASS = 50;
/** Échecs (site injoignable) après lesquels l'établissement n'est plus mis en file. */
export const READ_MAX_FAILURES = 3;
/** Temps gardé, avant la fin de la passe, pour une requête et son écriture. */
export const READ_REQUEST_RESERVE_MS = 15_000;
/** Temps qu'un établissement doit pouvoir avoir pour être commencé. */
export const READ_ESTABLISHMENT_MIN_MS = 30_000;
/** Au-delà de ce Crawl-delay, aucune passe ne peut suivre le rythme du site : il n'est pas lu ce mois-ci. */
export const READ_CRAWL_DELAY_MAX_MS = 60_000;
/** Une lecture remise faute de temps, après avoir contacté le site, ne reprend pas avant ce délai. */
export const READ_RELEASE_DELAY_SECONDS = 600;
/** Code de refus rendu par la règle des redirections quand la passe n'a plus le temps. */
const OUT_OF_TIME = "reader_out_of_time";
/** Code de refus d'une redirection vers une origine dont robots.txt a été refusé pour son adresse. */
const ROBOTS_ADDRESS_REFUSED = "robots_address_refused";
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;
export const PAGE_MAX_DECODED_BYTES = 4 * 1024 * 1024;
export const PDF_MAX_BYTES = 8 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 12_000;
const HTML_TYPES = ["text/html", "application/xhtml+xml"];
const PDF_TYPE = "application/pdf";
const URL_MAX_CHARS = 2000;

/** Extensions qui ne sont pas des pages (images, styles, archives, médias, bureautique). */
const NOT_A_PAGE =
  /\.(?:jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|css|js|mjs|json|xml|rss|atom|zip|rar|7z|gz|tgz|bz2|mp3|wav|ogg|mp4|m4v|avi|mov|webm|wmv|docx?|xlsx?|pptx?|odt|ods|odp|rtf|csv|ics|vcf|exe|dmg|apk|msi|woff2?|ttf|eot)$/i;
/** Pages sans intérêt ou réservées (connexion, panier, recherche, administration). */
const SKIPPED_PATH =
  /(?:^|\/)(?:wp-admin|wp-login|login|logout|connexion|deconnexion|signin|sign-in|register|inscription|account|compte|mon-compte|cart|panier|checkout|search|recherche|feed|print|share|partage)(?:[/.?#]|$)/i;
/** Mots (dans l'adresse ou le texte du lien) des pages les plus utiles, du plus au moins utile. */
const USEFUL_PAGE_WORDS: ReadonlyArray<RegExp> = [
  /equipe|team|medecins?|praticiens?|docteurs?|staff|direction|management|leadership|gouvernance|board|فريق|الأطباء|اطباء|الإدارة/i,
  /a-propos|about|qui-sommes|presentation|notre-histoire|histoire|mission|من-نحن|عن-|نبذة/i,
  /services|specialites|specialties|departements|departments|poles|soins|consultations|expertises|خدمات|الأقسام|اقسام|التخصصات/i,
  /contact|nous-contacter|acces|coordonnees|اتصل|تواصل/i,
];

export type ReaderDeps = {
  fetcher: SafeFetch;
  readPdf: boolean;
  pdfReader?: PdfReader;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Fin de la passe (horloge de `now`) : aucune requête ne commence après la marge. */
  deadline: number;
};

export type SiteReadOutcome =
  | "read"
  | "blocked"
  | "unreachable"
  | "unverified"
  | "stopped"
  | "deadline"
  | "crawl_delay"
  | "skipped";

export type SiteReadResult = {
  outcome: SiteReadOutcome;
  /** Pages qui ont coûté une requête au site (journal, hors not_read). */
  pages: number;
  stored: number;
  /** Requêtes envoyées au site (robots.txt et TDMRep compris, redirections comprises). */
  requests: number;
  siteAccess: SiteAccessState | null;
};

type Establishment = {
  id: number;
  reference: string;
  website_url: string | null;
};

type JournalRow = {
  url: string;
  finalUrl: string | null;
  domain: string;
  httpStatus: number | null;
  contentType: string | null;
  sha256: string | null;
  access: DocumentAccessDecision;
  outcome: DocumentOutcome;
  text: string | null;
};

/** Le texte gardé : neutralisé, sans caractère nul (que la base refuse), borné, sans moitié de caractère à la coupe. */
function storedText(visible: string): string {
  let text = neutralizeExternalText(visible).split("\u0000").join("");
  if (text.length > DOCUMENT_TEXT_MAX_CHARS) {
    text = text.slice(0, DOCUMENT_TEXT_MAX_CHARS);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  }
  return text;
}

const sha256 = (body: Buffer) =>
  createHash("sha256").update(body).digest("hex");

const pathOf = (url: URL) => `${url.pathname}${url.search}`;

/** Écrit une ligne du journal ; false quand la base refuse la page (budget de 24 heures atteint). */
async function journal(
  db: RobotDb,
  establishmentId: number,
  row: JournalRow
): Promise<boolean> {
  const text = row.outcome === "stored" ? row.text : null;
  try {
    await db.execute(sql`
      INSERT INTO prospection.prosp_documents
        (establishment_id, url, final_url, domain, http_status, content_type, content_sha256,
         access_decision, outcome, text_stored, text, fetched_at, text_purge_at)
      VALUES (${establishmentId}, ${row.url.slice(0, URL_MAX_CHARS)},
        ${row.finalUrl && row.finalUrl !== row.url ? row.finalUrl.slice(0, URL_MAX_CHARS) : null},
        ${row.domain.slice(0, 253)}, ${row.httpStatus}, ${row.contentType?.slice(0, 100) ?? null},
        ${row.sha256}, ${row.access}, ${row.outcome}, ${text !== null}, ${text},
        now(), now() + make_interval(days => ${DOCUMENT_TEXT_MAX_DAYS}))`);
    return true;
  } catch (error) {
    if (databaseError(error)?.message === "document_refused:page_budget")
      return false;
    throw error;
  }
}

/** Ce que dit le journal d'une lecture qui n'a pas donné de page lisible. */
function failureOf(
  result: SafeFetchResult
): Pick<JournalRow, "access" | "outcome" | "httpStatus" | "contentType"> {
  const requested = result.requests > 0;
  if (result.kind === "unreachable")
    return {
      access: "unreachable",
      outcome: requested ? "unreachable" : "not_read",
      httpStatus: null,
      contentType: null,
    };
  if (result.kind === "response")
    return {
      access: "http_error",
      outcome: "http_error",
      httpStatus: result.status,
      contentType: result.contentType,
    };
  const contentType = result.contentType ?? null;
  const status = result.status ?? null;
  if (result.code === "robots_disallowed")
    return {
      access: "robots_disallowed",
      outcome: requested ? "refused" : "not_read",
      httpStatus: status,
      contentType,
    };
  if (result.code === "content_type")
    return {
      access: "allowed",
      outcome:
        mediaType(contentType) === PDF_TYPE ? "pdf_disabled" : "content_type",
      httpStatus: status,
      contentType,
    };
  if (result.code === "too_large")
    return {
      access: "allowed",
      outcome: "too_large",
      httpStatus: status,
      contentType,
    };
  if (result.code === "content_encoding" || result.code === "decoding")
    return {
      access: "allowed",
      outcome: "content_type",
      httpStatus: status,
      contentType,
    };
  if (addressRefusalCode(result.code) || result.code === ROBOTS_ADDRESS_REFUSED)
    return {
      access: "address_refused",
      outcome: requested ? "refused" : "not_read",
      httpStatus: status,
      contentType,
    };
  // Trop de redirections, redirection illisible, robots.txt d'une redirection injoignable : passager.
  return {
    access: "unreachable",
    outcome: requested ? "unreachable" : "not_read",
    httpStatus: status,
    contentType,
  };
}

/** Le chemin décodé d'une URL (pour les mots qu'il contient), tel quel s'il ne se décode pas. */
function decodedPath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

type Candidate = { url: URL; text: string; order: number };
type Links = ReadonlyArray<{ href: string; text: string; nofollow: boolean }>;

/**
 * Les liens d'une page qui mènent à une page du même site, une fois chacun ;
 * `nofollow` garde les liens rel=nofollow (pages de conditions : une
 * indication, pas une interdiction).
 */
function candidatesOf(
  links: Links,
  base: URL,
  siteHost: string,
  options: { readPdf: boolean; nofollow?: boolean }
): Candidate[] {
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  links.forEach((link, order) => {
    if (link.nofollow && !options.nofollow) return;
    let url: URL;
    try {
      url = new URL(link.href, base);
    } catch {
      return;
    }
    url.hash = "";
    if (url.protocol !== "https:" && url.protocol !== "http:") return;
    if (url.username || url.password || url.port) return;
    if (!sameSite(url.hostname, siteHost) || hostRefusal(url.hostname)) return;
    if (url.href.length > URL_MAX_CHARS || url.href.includes("@")) return;
    const path = decodedPath(url);
    if (SKIPPED_PATH.test(path)) return;
    const pdf = /\.pdf$/i.test(path);
    if (pdf ? !options.readPdf : NOT_A_PAGE.test(path)) return;
    if (seen.has(url.href)) return;
    seen.add(url.href);
    candidates.push({ url, text: link.text, order });
  });
  return candidates;
}

/** Les pages ordinaires, les plus utiles d'abord (mots de l'adresse et du lien), puis dans l'ordre de la page. */
function byUsefulness(candidates: Candidate[]): Candidate[] {
  const score = (candidate: Candidate) => {
    const haystack =
      `${decodedPath(candidate.url)} ${candidate.text}`.toLowerCase();
    const index = USEFUL_PAGE_WORDS.findIndex(pattern =>
      pattern.test(haystack)
    );
    return index === -1 ? USEFUL_PAGE_WORDS.length : index;
  };
  return [...candidates].sort(
    (left, right) => score(left) - score(right) || left.order - right.order
  );
}

/** Met à jour l'établissement : l'accès au site, l'étape (seulement depuis « new »), les échecs. */
async function updateEstablishment(
  db: RobotDb,
  id: number,
  change: {
    siteAccess?: SiteAccessState;
    pipeline?: "read" | "blocked";
    failure?: boolean;
  }
): Promise<void> {
  await db.execute(sql`
    UPDATE prospection.prosp_establishments
    SET site_access = coalesce(${change.siteAccess ?? null}, site_access),
        pipeline_state = CASE WHEN pipeline_state = 'new' THEN coalesce(${change.pipeline ?? null}, pipeline_state)
                              ELSE pipeline_state END,
        failure_count = CASE WHEN ${change.failure === true} THEN least(failure_count + 1, 32000)
                             WHEN ${change.pipeline === "read"} THEN 0 ELSE failure_count END
    WHERE id = ${id}`);
}

type PageRead =
  | { kind: "deadline" }
  | {
      kind: "done";
      row: JournalRow;
      /**
       * Tout le texte de la page, caché compris (hors scripts et styles), pour la
       * seule règle des conditions ; null quand le corps n'a pas été lu.
       */
      termsText: string | null;
      /** Le texte de `termsText` est entier (une page trop complexe ne l'est pas). */
      termsComplete: boolean;
      /** Les liens à suivre (aucun sous une meta nofollow). */
      links: Links;
      /** Tous les liens, rel=nofollow et meta nofollow compris (recherche des pages de conditions). */
      allLinks: Links;
      base: URL | null;
      /** Réserve d'en-tête ou de meta (code). */
      reservation: string | null;
    };

/** Le rythme d'un site pendant une passe, partagé par ses établissements. */
type SitePace = { lastRequestEnd: number | null; delayMs: number };

/** Le site d'un hôte, pour le rythme et le blocage des conditions : minuscules, sans point final ni « www. ». */
function siteKey(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");
}

/** Ce que dit le journal d'une page qu'un robots.txt ne laisse pas demander. */
function robotsRefusal(policy: RobotsPolicy): DocumentAccessDecision {
  if (policy.basis === "refused") return "address_refused";
  return ROBOTS_TRANSIENT.has(policy.basis)
    ? "unreachable"
    : "robots_disallowed";
}

/** Lit le site d'un établissement (voir l'en-tête du module) ; `pace` porte le rythme de chaque site d'un établissement à l'autre. */
export async function readSite(
  db: RobotDb,
  establishment: Establishment,
  deps: ReaderDeps,
  pace: Map<string, SitePace> = new Map()
): Promise<SiteReadResult> {
  const result: SiteReadResult = {
    outcome: "read",
    pages: 0,
    stored: 0,
    requests: 0,
    siteAccess: null,
  };
  const token = productToken(deps.fetcher.userAgent);
  const start = establishment.website_url
    ? httpUrlOf(establishment.website_url)
    : null;
  if (!start || start.href.length > URL_MAX_CHARS) {
    await updateEstablishment(db, establishment.id, { pipeline: "blocked" });
    return { ...result, outcome: "blocked" };
  }
  start.hash = "";
  const siteHost = start.hostname;
  const domain = siteHost.replace(/\.$/, "");
  const refusal =
    hostRefusal(siteHost) ??
    (start.username || start.password
      ? "userinfo"
      : start.port
        ? "port"
        : null);
  if (refusal) {
    await journal(db, establishment.id, {
      url: start.href,
      finalUrl: null,
      domain,
      httpStatus: null,
      contentType: null,
      sha256: null,
      access: "address_refused",
      outcome: "not_read",
      text: null,
    });
    await updateEstablishment(db, establishment.id, { pipeline: "blocked" });
    return { ...result, outcome: "blocked" };
  }

  const [settings] = rowsOf<{
    max_pages_per_establishment: number;
    read: number | string;
  }>(
    await db.execute(sql`
      SELECT s.max_pages_per_establishment,
        (SELECT count(*) FROM prospection.prosp_documents d
         WHERE d.establishment_id = ${establishment.id} AND d.outcome IS DISTINCT FROM 'not_read'
           AND d.created_at > now() - interval '24 hours') AS read
      FROM prospection.prosp_settings s WHERE s.id = 1`)
  );
  if (!settings) throw new Error("reader_settings_unreadable");
  let budget =
    Math.min(10, Number(settings.max_pages_per_establishment)) -
    Number(settings.read);
  // Budget des 24 heures déjà pris : rien n'est demandé au site.
  if (budget <= 0) return { ...result, outcome: "skipped" };

  // Rythme du site : au moins max(Crawl-delay, 2 s) entre la fin d'une requête et la suivante,
  // redirections comprises, et d'un établissement à l'autre du même site pendant la passe.
  const key = siteKey(siteHost);
  const sitePace = pace.get(key) ?? {
    lastRequestEnd: null,
    delayMs: READ_MIN_DELAY_MS,
  };
  pace.set(key, sitePace);
  /** Le Crawl-delay d'une origine dépasse ce qu'une passe peut suivre. */
  let tooSlow = sitePace.delayMs > READ_CRAWL_DELAY_MAX_MS;
  /** Attend le tour de la prochaine requête ; false quand la passe n'en a plus le temps. */
  const waitTurn = async (): Promise<boolean> => {
    if (tooSlow) return false;
    const wait =
      sitePace.lastRequestEnd === null
        ? 0
        : Math.max(0, sitePace.lastRequestEnd + sitePace.delayMs - deps.now());
    if (deps.now() + wait + READ_REQUEST_RESERVE_MS > deps.deadline)
      return false;
    if (wait > 0) await deps.sleep(wait);
    return true;
  };
  /** Une redirection est arrivée quand la passe n'avait plus le temps (ou le rythme est impossible). */
  let outOfTime = false;
  const paced = async <T extends { requests: number }>(
    run: () => Promise<T>
  ): Promise<T | "deadline"> => {
    if (!(await waitTurn())) return "deadline";
    outOfTime = false;
    const value = await run();
    if (value.requests > 0) sitePace.lastRequestEnd = deps.now();
    result.requests += value.requests;
    if (outOfTime) return "deadline";
    return value;
  };
  /** Une redirection vient d'être reçue : la suivante attend son tour, ou la lecture s'arrête. */
  const hopTurn = async (): Promise<string | null> => {
    sitePace.lastRequestEnd = deps.now();
    if (await waitTurn()) return null;
    outOfTime = true;
    return OUT_OF_TIME;
  };
  /** Ce que vaut une lecture interrompue faute de temps (ou de rythme possible). */
  const outOfTimeOutcome = (): SiteReadOutcome =>
    tooSlow ? "crawl_delay" : "deadline";
  /** Le site n'est pas lu ce mois-ci : son Crawl-delay dépasse ce qu'une passe peut suivre. */
  const crawlDelayStop = async (): Promise<SiteReadResult> => {
    await journal(db, establishment.id, {
      url: start.href,
      finalUrl: null,
      domain,
      httpStatus: null,
      contentType: null,
      sha256: null,
      access: "robots_disallowed",
      outcome: "not_read",
      text: null,
    });
    return { ...result, outcome: "crawl_delay" };
  };
  // Un établissement précédent de la passe a déjà trouvé ce Crawl-delay : le site n'est pas contacté.
  if (tooSlow) return crawlDelayStop();

  const policies = new Map<string, RobotsPolicy>();
  const loadRobots = async (
    origin: string
  ): Promise<RobotsPolicy | "deadline"> => {
    const known = policies.get(origin);
    if (known) return known;
    // Les redirections de robots.txt lui-même se suivent sans lui (RFC 9309), au rythme du site.
    const loaded = await paced(() =>
      fetchRobotsPolicy(deps.fetcher, origin, siteHost, hopTurn)
    );
    if (loaded === "deadline") return loaded;
    policies.set(origin, loaded.policy);
    if (loaded.policy.crawlDelaySeconds !== null)
      sitePace.delayMs = Math.max(
        sitePace.delayMs,
        Math.ceil(loaded.policy.crawlDelaySeconds * 1000)
      );
    if (sitePace.delayMs > READ_CRAWL_DELAY_MAX_MS) tooSlow = true;
    return loaded.policy;
  };
  /** Une redirection du fichier TDMRep : le robots.txt de son origine (lu d'abord), puis le rythme. */
  const tdmHop = async (hop: URL): Promise<string | null> => {
    sitePace.lastRequestEnd = deps.now();
    const policy = await loadRobots(hop.origin);
    if (policy === "deadline") {
      outOfTime = true;
      return OUT_OF_TIME;
    }
    // Un fichier qu'on ne peut pas demander n'est pas lu : passager, comme un fichier sans réponse.
    if (!policy.isAllowed(pathOf(hop))) return "robots_disallowed";
    return hopTurn();
  };
  const tdmPolicies = new Map<string, TdmPolicy>();
  /** La réserve TDMRep d'une origine, lue la première fois qu'elle est contactée (si son robots.txt le permet). */
  const loadTdm = async (origin: string): Promise<TdmPolicy | "deadline"> => {
    const known = tdmPolicies.get(origin);
    if (known) return known;
    const robotsPolicy = await loadRobots(origin);
    if (robotsPolicy === "deadline") return robotsPolicy;
    let policy = TDM_SKIPPED;
    if (robotsPolicy.isAllowed(TDMREP_PATH)) {
      const loaded = await paced(() =>
        fetchTdmPolicy(deps.fetcher, origin, siteHost, tdmHop)
      );
      if (loaded === "deadline") return loaded;
      policy = loaded.policy;
    }
    tdmPolicies.set(origin, policy);
    return policy;
  };
  /** Un robots.txt ou un fichier TDMRep qui ne répond pas : rien n'est lu, le site sera réessayé. */
  const transientStop = async (): Promise<SiteReadResult> => {
    await journal(db, establishment.id, {
      url: start.href,
      finalUrl: null,
      domain,
      httpStatus: null,
      contentType: null,
      sha256: null,
      access: "unreachable",
      outcome: "not_read",
      text: null,
    });
    await updateEstablishment(db, establishment.id, { failure: true });
    return { ...result, outcome: "unreachable" };
  };
  const stopRow = (access: DocumentAccessDecision): JournalRow => ({
    url: start.href,
    finalUrl: null,
    domain,
    httpStatus: null,
    contentType: null,
    sha256: null,
    access,
    outcome: "not_read",
    text: null,
  });

  // 2. robots.txt de l'origine de départ.
  const robots = await loadRobots(start.origin);
  if (robots === "deadline")
    return tooSlow ? crawlDelayStop() : { ...result, outcome: "deadline" };
  if (robots.disallowAll && ROBOTS_TRANSIENT.has(robots.basis))
    return transientStop();
  // Refusé pour son adresse (adresse interne, redirection vers un autre site) : le site n'a rien dit.
  if (robots.basis === "refused") {
    await journal(db, establishment.id, stopRow("address_refused"));
    await updateEstablishment(db, establishment.id, { pipeline: "blocked" });
    return { ...result, outcome: "blocked" };
  }
  if (robots.disallowAll || !robots.isAllowed(pathOf(start))) {
    await journal(db, establishment.id, stopRow("robots_disallowed"));
    await updateEstablishment(db, establishment.id, {
      siteAccess: "robots_disallowed",
      pipeline: "blocked",
    });
    return { ...result, outcome: "blocked", siteAccess: "robots_disallowed" };
  }
  if (tooSlow) return crawlDelayStop();

  // 3. Le fichier TDMRep de l'origine de départ, si robots.txt le permet.
  const startTdm = await loadTdm(start.origin);
  if (startTdm === "deadline")
    return tooSlow ? crawlDelayStop() : { ...result, outcome: "deadline" };
  if (startTdm.basis === "transient") return transientStop();
  if (startTdm.reserves(pathOf(start))) {
    await journal(db, establishment.id, stopRow("tdm_reserved"));
    await updateEstablishment(db, establishment.id, {
      siteAccess: "tdm_reserved",
      pipeline: "blocked",
    });
    return { ...result, outcome: "blocked", siteAccess: "tdm_reserved" };
  }

  /**
   * Le texte d'une page de conditions, lu pour la seule règle des conditions
   * (jamais gardé), et ce que dit le journal quand il n'est pas lu en entier.
   */
  const termsTextOf = async (
    body: Buffer,
    contentType: string | null
  ): Promise<{
    text: string | null;
    complete: boolean;
    outcome: DocumentOutcome;
  }> => {
    const type = mediaType(contentType);
    if (type === PDF_TYPE) {
      const pdf = await readPdfText(body, {
        enabled: deps.readPdf,
        reader: deps.pdfReader,
      });
      return pdf.kind === "text"
        ? { text: pdf.text, complete: true, outcome: "empty" }
        : { text: null, complete: false, outcome: pdf.outcome };
    }
    if (type === "text/plain")
      return {
        text: decodeHtmlBody(body, contentType).split("\u0000").join(""),
        complete: true,
        outcome: "content_type",
      };
    const reading = htmlVisibleText(decodeHtmlBody(body, contentType), {
      withHidden: true,
    });
    return {
      text: reading.allText,
      // Une page trop complexe n'a pas été lue jusqu'au bout ; une page écartée pour son texte caché l'a été.
      complete: reading.discard !== "too_complex",
      outcome: reading.discard ?? "empty",
    };
  };

  /** Une page : demandée au rythme du site, jugée, jamais écrite ici (l'appelant tient le journal). */
  const readPage = async (
    url: URL,
    kind: "page" | "terms"
  ): Promise<PageRead> => {
    // Une page de conditions se lit aussi en texte brut (jamais gardée).
    const accept = [
      ...HTML_TYPES,
      ...(deps.readPdf ? [PDF_TYPE] : []),
      ...(kind === "terms" ? ["text/plain"] : []),
    ];
    const fetched = await paced(() =>
      deps.fetcher.fetch(url, {
        accept,
        maxBytes: accept.includes(PDF_TYPE) ? PDF_MAX_BYTES : PAGE_MAX_BYTES,
        maxDecodedBytes: accept.includes(PDF_TYPE)
          ? PDF_MAX_BYTES
          : PAGE_MAX_DECODED_BYTES,
        timeoutMs: PAGE_TIMEOUT_MS,
        siteHost,
        // Chaque redirection : le robots.txt de son origine (lu d'abord s'il ne l'est pas), la réserve
        // TDMRep de cette origine (lue d'abord elle aussi), puis le rythme du site.
        allowHop: async hop => {
          sitePace.lastRequestEnd = deps.now();
          const policy = await loadRobots(hop.origin);
          if (policy === "deadline") {
            outOfTime = true;
            return OUT_OF_TIME;
          }
          if (policy.basis === "refused") return ROBOTS_ADDRESS_REFUSED;
          if (!policy.isAllowed(pathOf(hop)))
            return ROBOTS_TRANSIENT.has(policy.basis)
              ? "robots_unreachable"
              : "robots_disallowed";
          const reserve = await loadTdm(hop.origin);
          if (reserve === "deadline") {
            outOfTime = true;
            return OUT_OF_TIME;
          }
          if (reserve.basis === "transient") return "tdm_unreachable";
          if (reserve.reserves(pathOf(hop))) return "tdm_reserved";
          return hopTurn();
        },
      })
    );
    if (fetched === "deadline") return { kind: "deadline" };
    const nothing = {
      termsText: null,
      termsComplete: false,
      links: [],
      allLinks: [],
      base: null,
    };
    const base: JournalRow = {
      url: url.href,
      finalUrl: fetched.url,
      domain,
      httpStatus: null,
      contentType: null,
      sha256: null,
      access: "allowed",
      outcome: "refused",
      text: null,
    };
    if (fetched.kind === "refused" && fetched.code === "tdm_reserved")
      return {
        kind: "done",
        ...nothing,
        row: {
          ...base,
          access: "tdm_reserved",
          outcome: fetched.requests > 0 ? "reserved" : "not_read",
        },
        reservation: "tdmrep",
      };
    if (
      fetched.kind !== "response" ||
      fetched.status < 200 ||
      fetched.status > 299
    )
      return {
        kind: "done",
        ...nothing,
        row: { ...base, ...failureOf(fetched) },
        reservation: null,
      };
    const finalUrl = new URL(fetched.url);
    const page: JournalRow = {
      ...base,
      httpStatus: fetched.status,
      contentType: fetched.contentType,
      sha256: sha256(fetched.body),
    };
    const finalReserve = tdmPolicies.get(finalUrl.origin) ?? TDM_SKIPPED;
    const reservation =
      headerReservation(fetched.headers, token) ??
      (finalReserve.reserves(pathOf(finalUrl)) ? "tdmrep" : null);
    if (reservation || kind === "terms") {
      // Une page de conditions est lue pour la seule règle des conditions, jamais gardée (réservée ou non).
      const terms =
        kind === "terms"
          ? await termsTextOf(fetched.body, fetched.contentType)
          : null;
      return {
        kind: "done",
        ...nothing,
        row: reservation
          ? { ...page, access: "tdm_reserved", outcome: "reserved" }
          : { ...page, outcome: terms?.outcome ?? "empty" },
        termsText: terms?.text ?? null,
        termsComplete: terms?.complete ?? false,
        reservation,
      };
    }
    if (mediaType(fetched.contentType) === PDF_TYPE) {
      const pdf = await readPdfText(fetched.body, {
        enabled: deps.readPdf,
        reader: deps.pdfReader,
      });
      if (pdf.kind === "text")
        return {
          kind: "done",
          ...nothing,
          row: pdf.text.trim()
            ? { ...page, outcome: "stored", text: storedText(pdf.text) }
            : { ...page, outcome: "empty" },
          termsText: pdf.text,
          termsComplete: true,
          reservation: null,
        };
      return {
        kind: "done",
        ...nothing,
        row: { ...page, outcome: pdf.outcome },
        reservation: null,
      };
    }
    const reading = htmlVisibleText(
      decodeHtmlBody(fetched.body, fetched.contentType),
      { withHidden: true }
    );
    const metaReserved = metaReservation(reading.metas, token);
    if (metaReserved)
      return {
        kind: "done",
        ...nothing,
        row: { ...page, access: "tdm_reserved", outcome: "reserved" },
        reservation: metaReserved,
      };
    let linkBase = finalUrl;
    if (reading.baseHref) {
      try {
        const declared = new URL(reading.baseHref, finalUrl);
        if (sameSite(declared.hostname, siteHost)) linkBase = declared;
      } catch {
        // Une <base> illisible est ignorée.
      }
    }
    return {
      kind: "done",
      row: reading.discard
        ? { ...page, outcome: reading.discard }
        : reading.text
          ? { ...page, outcome: "stored", text: storedText(reading.text) }
          : { ...page, outcome: "empty" },
      termsText: reading.allText,
      termsComplete: reading.discard !== "too_complex",
      links: metaNofollow(reading.metas, token) ? [] : reading.links,
      allLinks: reading.links,
      base: linkBase,
      reservation: null,
    };
  };

  const stopped = async (): Promise<boolean> => (await readGuard(db)).stopped;
  /** robots.txt de l'origine de l'URL (lu d'abord s'il ne l'est pas) : permis, la décision du journal, ou plus de temps. */
  const robotsAccess = async (
    url: URL
  ): Promise<"allowed" | DocumentAccessDecision | "deadline"> => {
    const policy = await loadRobots(url.origin);
    if (policy === "deadline") return policy;
    return policy.isAllowed(pathOf(url)) ? "allowed" : robotsRefusal(policy);
  };
  /** Une page jamais demandée (robots.txt, réserve TDMRep, PDF sans lecteur) : au journal sans compter, 20 par passe au plus. */
  let notRead = 0;
  const recordNotRead = async (url: URL, access: DocumentAccessDecision) => {
    if (notRead >= 20) return;
    notRead += 1;
    await journal(db, establishment.id, {
      url: url.href,
      finalUrl: null,
      domain,
      httpStatus: null,
      contentType: null,
      sha256: null,
      access,
      outcome: "not_read",
      text: null,
    });
  };
  /** Une page demandée : au journal, dans le budget (déjà réservé pour la page d'accueil). */
  const record = async (
    row: JournalRow,
    reserved = false
  ): Promise<boolean> => {
    if (!reserved) {
      if (budget <= 0) return false;
      budget -= 1;
    }
    if (!(await journal(db, establishment.id, row))) {
      budget = 0;
      return false;
    }
    result.pages += 1;
    if (row.outcome === "stored") result.stored += 1;
    return true;
  };
  const finish = async (
    outcome: SiteReadOutcome,
    change: Parameters<typeof updateEstablishment>[2]
  ): Promise<SiteReadResult> => {
    await updateEstablishment(db, establishment.id, change);
    return { ...result, outcome, siteAccess: change.siteAccess ?? null };
  };

  // 4. La page d'accueil : gardée en mémoire jusqu'à la vérification des conditions.
  if (await stopped()) return { ...result, outcome: "stopped" };
  const home = await readPage(start, "page");
  if (home.kind === "deadline")
    return tooSlow ? crawlDelayStop() : { ...result, outcome: "deadline" };
  budget -= 1;
  if (home.reservation) {
    await record(home.row, true);
    return finish("blocked", {
      siteAccess: "tdm_reserved",
      pipeline: "blocked",
    });
  }
  if (home.row.access !== "allowed") {
    await record(home.row, true);
    // Une adresse refusée ou interdite après redirection bloque ; un site qui ne répond pas sera réessayé.
    if (home.row.access === "address_refused")
      return finish("blocked", { pipeline: "blocked" });
    if (home.row.access === "robots_disallowed")
      return finish("blocked", {
        siteAccess: "robots_disallowed",
        pipeline: "blocked",
      });
    return finish("unreachable", { failure: true });
  }
  const candidates = home.base
    ? candidatesOf(home.links, home.base, siteHost, { readPdf: deps.readPdf })
    : [];
  const seen = new Set([start.href, home.row.finalUrl ?? start.href]);

  // 5. Les conditions d'utilisation (règle provisoire) ; la page d'accueil n'est écrite qu'après.
  // Tous les liens comptent : rel=nofollow et meta nofollow sont des indications, pas des interdictions,
  // et des conditions publiées en PDF restent des conditions.
  const terms = (
    home.base
      ? candidatesOf(home.allLinks, home.base, siteHost, {
          readPdf: true,
          nofollow: true,
        })
      : []
  )
    .map(candidate => ({
      candidate,
      rank: termsLinkRank(candidate.text, candidate.url.href),
    }))
    .filter(
      (entry): entry is { candidate: Candidate; rank: number } =>
        entry.rank !== null
    )
    .sort(
      (left, right) =>
        left.rank - right.rank || left.candidate.order - right.candidate.order
    )
    .slice(0, TERMS_PAGES_MAX)
    .map(entry => entry.candidate);
  /**
   * Une interdiction de la collecte automatisée : le domaine est bloqué. Rien
   * de ce site n'est gardé, même d'une lecture précédente ou d'un autre
   * établissement du même site, et ces établissements sont bloqués aussi.
   */
  const termsBlock = async (
    termsRow: JournalRow | null,
    prohibition: { language: string }
  ): Promise<SiteReadResult> => {
    if (termsRow)
      await record({
        ...termsRow,
        access: "terms_blocked",
        outcome: "terms_prohibition",
        text: null,
      });
    await record(
      {
        ...home.row,
        access: "terms_blocked",
        outcome: "terms_prohibition",
        text: null,
      },
      true
    );
    await blockSiteTerms(db, establishment.id, key);
    await raiseAlert(db, {
      kind: "tos_blocked_domain",
      dedupeKey: `tos_blocked_domain:${domain}`,
      entityRef: establishment.reference,
      details: { language: prohibition.language },
    });
    return finish("blocked", {
      siteAccess: "terms_blocked",
      pipeline: "blocked",
    });
  };
  /** Pourquoi les conditions n'ont pas été vérifiées (la page d'accueil n'est alors pas gardée). */
  let unverified: "stopped" | "deadline" | "unverified" | null = null;
  for (const candidate of terms) {
    // Un lien vers la page d'accueil (une ancre) : son texte est déjà lu.
    if (seen.has(candidate.url.href)) {
      const prohibition =
        home.termsText !== null ? termsProhibition(home.termsText) : null;
      if (prohibition) return termsBlock(null, prohibition);
      if (!home.termsComplete) unverified ??= "unverified";
      continue;
    }
    seen.add(candidate.url.href);
    if (await stopped()) {
      unverified = "stopped";
      break;
    }
    // robots.txt d'abord : une page interdite ne coûte rien au budget, mais laisse les conditions non vérifiées.
    const access = await robotsAccess(candidate.url);
    if (access === "deadline") {
      unverified = "deadline";
      break;
    }
    if (access !== "allowed") {
      await recordNotRead(candidate.url, access);
      unverified = "unverified";
      continue;
    }
    // Des conditions en PDF sans lecteur de PDF : jamais demandées, non vérifiées.
    if (!deps.readPdf && /\.pdf$/i.test(decodedPath(candidate.url))) {
      await recordNotRead(candidate.url, "allowed");
      unverified = "unverified";
      continue;
    }
    // Plus de budget pour une page de conditions : la page d'accueil n'est pas gardée sans elle.
    if (budget <= 0) {
      unverified = "unverified";
      break;
    }
    const reserve = await loadTdm(candidate.url.origin);
    if (reserve === "deadline") {
      unverified = "deadline";
      break;
    }
    const page = await readPage(candidate.url, "terms");
    if (page.kind === "deadline") {
      unverified = "deadline";
      break;
    }
    const prohibition =
      page.termsText !== null ? termsProhibition(page.termsText) : null;
    if (prohibition) return termsBlock(page.row, prohibition);
    const checked = page.termsText !== null && page.termsComplete;
    await record({
      ...page.row,
      outcome: checked ? "terms_checked" : page.row.outcome,
      text: null,
    });
    // Une page de conditions lue en entier est vérifiée ; un lien mort (404, 410) n'a rien à vérifier ;
    // toute autre page (sans réponse, type refusé, trop grande, redirection refusée…) laisse le site non vérifié.
    if (
      !checked &&
      !(
        page.row.access === "http_error" &&
        (page.row.httpStatus === 404 || page.row.httpStatus === 410)
      )
    )
      unverified = "unverified";
  }
  if (unverified) {
    await record(
      { ...home.row, outcome: "terms_unverified", text: null },
      true
    );
    // Non vérifié : un échec de plus (au troisième, plus d'essai), nouvel essai le mois suivant.
    if (unverified === "unverified")
      return finish("unverified", { siteAccess: "allowed", failure: true });
    return {
      ...result,
      outcome: unverified === "deadline" ? outOfTimeOutcome() : unverified,
    };
  }
  await record(home.row, true);

  // 6. Les autres pages, les plus utiles d'abord.
  for (const candidate of byUsefulness(candidates)) {
    if (budget <= 0) break;
    if (seen.has(candidate.url.href)) continue;
    seen.add(candidate.url.href);
    if (await stopped()) {
      result.outcome = "stopped";
      break;
    }
    const access = await robotsAccess(candidate.url);
    if (access === "deadline") {
      result.outcome = outOfTimeOutcome();
      break;
    }
    if (access !== "allowed") {
      await recordNotRead(candidate.url, access);
      continue;
    }
    // La réserve TDMRep de l'origine du lien (lue d'abord si elle ne l'est pas).
    const reserve = await loadTdm(candidate.url.origin);
    if (reserve === "deadline") {
      result.outcome = outOfTimeOutcome();
      break;
    }
    if (reserve.basis === "transient") {
      await recordNotRead(candidate.url, "unreachable");
      continue;
    }
    if (reserve.reserves(pathOf(candidate.url))) {
      await recordNotRead(candidate.url, "tdm_reserved");
      continue;
    }
    const page = await readPage(candidate.url, "page");
    if (page.kind === "deadline") {
      result.outcome = outOfTimeOutcome();
      break;
    }
    if (!(await record(page.row))) break;
  }
  await updateEstablishment(db, establishment.id, {
    siteAccess: "allowed",
    pipeline: "read",
  });
  return { ...result, siteAccess: "allowed" };
}

/**
 * Bloque un site pour ses conditions d'utilisation : plus aucun texte gardé
 * de ce site (hôte nu ou « www. », tout établissement), et ses autres
 * établissements passent en terms_blocked (bloqués s'ils n'étaient pas lus).
 */
async function blockSiteTerms(
  db: RobotDb,
  establishmentId: number,
  key: string
): Promise<void> {
  await db.execute(sql`
    UPDATE prospection.prosp_documents SET text = NULL, text_purged_at = now()
    WHERE text IS NOT NULL
      AND (establishment_id = ${establishmentId}
           OR regexp_replace(rtrim(lower(domain), '.'), '^www\\.', '') = ${key})`);
  const like = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = rowsOf<{ id: number | string; website_url: string | null }>(
    await db.execute(sql`
      SELECT id, website_url FROM prospection.prosp_establishments
      WHERE id <> ${establishmentId} AND site_access <> 'terms_blocked'
        AND (website_url ILIKE ${like(key)} OR website_url ILIKE ${like(domainToUnicode(key))})`)
  );
  const others = rows
    .filter(row => {
      const url = row.website_url ? httpUrlOf(row.website_url) : null;
      return url !== null && siteKey(url.hostname) === key;
    })
    .map(row => Number(row.id));
  if (others.length === 0) return;
  await db.execute(sql`
    UPDATE prospection.prosp_establishments
    SET site_access = 'terms_blocked',
        pipeline_state = CASE WHEN pipeline_state = 'new' THEN 'blocked' ELSE pipeline_state END
    WHERE id IN (${sql.join(
      others.map(id => sql`${id}`),
      sql`, `
    )})`);
}

/** Met en file la lecture des établissements à lire (une tâche par mois et par établissement). */
export async function enqueueReadJobs(
  db: RobotDb,
  now: () => number = Date.now
): Promise<number> {
  const month = new Date(now()).toISOString().slice(0, 7);
  const rows = rowsOf<{ id: number; reference: string }>(
    await db.execute(sql`
      SELECT e.id, e.reference FROM prospection.prosp_establishments e
      WHERE e.pipeline_state = 'new' AND e.website_url IS NOT NULL
        AND e.site_access NOT IN ('robots_disallowed', 'tdm_reserved', 'terms_blocked', 'site_blocked')
        AND e.failure_count < ${READ_MAX_FAILURES}
        AND NOT EXISTS (SELECT 1 FROM prospection.prosp_suppressions s
                        WHERE s.scope = 'domain' AND s.fingerprint = e.domain_fingerprint)
        AND NOT EXISTS (SELECT 1 FROM prospection.prosp_jobs j
                        WHERE j.dedupe_key = 'read:' || e.reference || ':' || ${month})
      ORDER BY e.id
      LIMIT ${READ_ENQUEUE_PER_PASS}`)
  );
  let enqueued = 0;
  for (const row of rows) {
    const { enqueued: added } = await enqueueJob(db, {
      jobType: READ_JOB_TYPE,
      dedupeKey: `read:${row.reference}:${month}`,
      payload: { establishment_id: Number(row.id) },
    });
    if (added) enqueued += 1;
  }
  return enqueued;
}

export type SiteReadingSummary = {
  enqueued: number;
  read: number;
  blocked: number;
  unreachable: number;
  skipped: number;
  failed: number;
  pages: number;
  stopped: boolean;
};

/** La lecture d'une passe work : mise en file, puis au plus READ_ESTABLISHMENTS_PER_PASS établissements. */
export async function runSiteReading(
  db: RobotDb,
  deps: ReaderDeps
): Promise<SiteReadingSummary> {
  const summary: SiteReadingSummary = {
    enqueued: await enqueueReadJobs(db, deps.now),
    read: 0,
    blocked: 0,
    unreachable: 0,
    skipped: 0,
    failed: 0,
    pages: 0,
    stopped: false,
  };
  // Le rythme de chaque site, d'un établissement à l'autre de la passe.
  const pace = new Map<string, SitePace>();
  for (let count = 0; count < READ_ESTABLISHMENTS_PER_PASS; count++) {
    if (deps.now() + READ_ESTABLISHMENT_MIN_MS > deps.deadline) break;
    if ((await readGuard(db)).stopped) {
      summary.stopped = true;
      break;
    }
    const job = await claimJob(db, [READ_JOB_TYPE]);
    if (!job) break;
    try {
      const id = Number(job.payload.establishment_id);
      const [establishment] = rowsOf<Establishment & { readable: boolean }>(
        await db.execute(sql`
          SELECT e.id, e.reference, e.website_url,
            (e.pipeline_state = 'new' AND e.site_access NOT IN ('terms_blocked', 'site_blocked')
             AND NOT EXISTS (SELECT 1 FROM prospection.prosp_suppressions s
                             WHERE s.scope = 'domain' AND s.fingerprint = e.domain_fingerprint)) AS readable
          FROM prospection.prosp_establishments e WHERE e.id = ${Number.isInteger(id) ? id : -1}`)
      );
      if (!establishment || !establishment.readable) {
        await completeJob(db, job);
        summary.skipped += 1;
        continue;
      }
      const read = await readSite(
        db,
        { ...establishment, id: Number(establishment.id) },
        deps,
        pace
      );
      summary.pages += read.pages;
      await appendAudit(db, {
        actorKind: "robot",
        actorRef: READ_ACTOR,
        action: "page_read",
        entityType: "establishment",
        entityRef: establishment.reference,
        metadata: {
          outcome: read.outcome,
          pages: read.pages,
          stored: read.stored,
          requests: read.requests,
          site_access: read.siteAccess,
        },
      });
      // Arrêté ou à court de temps avant toute page : la lecture reprendra (pas avant
      // READ_RELEASE_DELAY_SECONDS si le site a déjà été contacté) ; sinon elle est faite.
      if (
        (read.outcome === "stopped" || read.outcome === "deadline") &&
        read.pages === 0
      ) {
        await releaseJob(db, job, {
          delaySeconds: read.requests > 0 ? READ_RELEASE_DELAY_SECONDS : 0,
        });
        if (read.outcome === "stopped") summary.stopped = true;
        break;
      }
      await completeJob(db, job);
      if (read.outcome === "read") summary.read += 1;
      else if (read.outcome === "blocked") summary.blocked += 1;
      else if (read.outcome === "unreachable" || read.outcome === "unverified")
        summary.unreachable += 1;
      else if (
        read.outcome === "skipped" ||
        (read.outcome === "crawl_delay" && read.pages === 0)
      )
        summary.skipped += 1;
      if (read.outcome === "stopped") {
        summary.stopped = true;
        break;
      }
      if (read.outcome === "deadline") break;
    } catch (error) {
      const code =
        databaseError(error)?.message ??
        (error instanceof Error ? error.message : "");
      await failJob(
        db,
        job,
        /^[a-z0-9_:.-]{1,80}$/.test(code) ? code : "reader_error"
      );
      summary.failed += 1;
    }
  }
  return summary;
}
