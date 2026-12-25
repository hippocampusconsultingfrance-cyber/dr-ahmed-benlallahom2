import { addressRefusalCode, normalizeRobotsPath } from "./robotsTxt";
import type { SafeFetch, SafeFetchResult } from "./safeFetch";

/**
 * Les réserves de fouille de textes et de données (EX-M3-01, CONF-09) :
 *  - le fichier TDMRep du site (/.well-known/tdmrep.json, protocole TDMRep) :
 *    une liste de règles { location, tdm-reservation, tdm-policy } ; une
 *    règle qui couvre le chemin et réserve (1) suffit, quel que soit l'ordre ;
 *    le corps est lu quel que soit son type déclaré ; 404 et les autres 4xx
 *    (hors 401, 403, 408 et 429) : aucune règle ; un corps qui n'a rien d'un
 *    JSON (page HTML ou texte à la place du fichier, « fausse 404 ») : aucune
 *    règle ; un JSON illisible, 401, 403, 408, 429, une redirection non
 *    suivie, 5xx, une absence de réponse ou un refus : tout est réservé
 *    (prudence) ; 408, 429, 5xx, une absence de réponse et une redirection
 *    non suivie sont passagers (basis « transient » : le site est réessayé
 *    plus tard, sans être marqué réservé) ;
 *  - l'en-tête HTTP `tdm-reservation: 1` et la balise meta du même nom ;
 *  - les réserves d'indexation ou d'IA : `X-Robots-Tag` et les balises meta
 *    `robots` ou de notre jeton (noindex, none, noai, noimageai). Chaque
 *    en-tête X-Robots-Tag est lu à part (le transport les sépare par un saut
 *    de ligne) ; une directive à valeur (max-snippet: -1…) n'est pas prise
 *    pour un nom de robot.
 * Toute réserve vaut zéro extraction : la page n'est pas gardée ; sur la page
 * d'accueil, elle vaut pour tout le site.
 */

export const TDMREP_PATH = "/.well-known/tdmrep.json";
export const TDMREP_MAX_BYTES = 64 * 1024;

type TdmRule = { location: string; reserved: boolean };

export type TdmBasis =
  | "rules"
  | "none"
  | "unreadable"
  | "unavailable"
  | "transient"
  | "skipped";

export type TdmPolicy = {
  basis: TdmBasis;
  /** Si une règle du fichier réserve ce chemin (avec sa requête). */
  reserves(pathAndQuery: string): boolean;
};

/** Directives d'indexation qui valent une réserve. */
const RESERVING_DIRECTIVES = new Set(["noindex", "none", "noai", "noimageai"]);
/** Directives suivies d'une valeur (« max-snippet: -1 ») : ce ne sont pas des noms de robot. */
const VALUED_DIRECTIVES = new Set([
  "max-snippet",
  "max-image-preview",
  "max-video-preview",
  "unavailable_after",
]);
/** Statuts passagers : le fichier n'a pas pu être lu cette fois, tout est réservé (réessayé plus tard). */
const TRANSIENT_STATUSES = new Set([408, 429]);

function locationMatches(location: string, path: string): boolean {
  const anchored = location.endsWith("$");
  const body = anchored ? location.slice(0, -1) : location;
  const parts = body.split("*").map(part => normalizeRobotsPath(part));
  let position = 0;
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      if (!path.startsWith(part)) return false;
      position = part.length;
      continue;
    }
    // Le dernier morceau d'un motif ancré doit finir le chemin.
    if (anchored && index === parts.length - 1) {
      return path.length - part.length >= position && path.endsWith(part);
    }
    const found = path.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return !anchored || position === path.length;
}

/** Les règles d'un fichier TDMRep, ou null quand il est illisible. */
export function parseTdmrep(text: string): TdmRule[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const rules: TdmRule[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const record = entry as Record<string, unknown>;
    const location = record.location;
    const reservation = record["tdm-reservation"];
    if (typeof location !== "string" || !location.startsWith("/")) return null;
    // Une valeur autre que 0 ou 1 : prudence, réservé.
    rules.push({
      location,
      reserved: !(reservation === 0 || reservation === "0"),
    });
  }
  return rules;
}

function constantTdm(basis: TdmBasis, reserved: boolean): TdmPolicy {
  return { basis, reserves: () => reserved };
}

/** La règle qu'impose une lecture du fichier TDMRep, réponse ou échec. */
export function tdmPolicyFromResult(result: SafeFetchResult): TdmPolicy {
  // Le fichier est demandé pour tout type : un refus (type compris) n'est jamais une absence de règle.
  if (result.kind === "unreachable") return constantTdm("transient", true);
  if (result.kind === "refused")
    return addressRefusalCode(result.code) || result.code === "too_large"
      ? constantTdm("unavailable", true)
      : constantTdm("transient", true);
  const { status } = result;
  if (status === 401 || status === 403) return constantTdm("unavailable", true);
  // 408, 429, 5xx, 1xx et une redirection non suivie : passager.
  if (
    TRANSIENT_STATUSES.has(status) ||
    status >= 500 ||
    status < 200 ||
    (status >= 300 && status <= 399)
  )
    return constantTdm("transient", true);
  if (status >= 400) return constantTdm("none", false);
  // Une page HTML ou un texte à la place du fichier (« fausse 404 ») : aucune règle.
  const text = result.body.toString("utf8").trim();
  if (!text.startsWith("[") && !text.startsWith("{"))
    return constantTdm("none", false);
  const rules = parseTdmrep(text);
  if (!rules) return constantTdm("unreadable", true);
  return {
    basis: "rules",
    reserves(pathAndQuery) {
      const path = normalizeRobotsPath(pathAndQuery || "/");
      return rules.some(
        rule => rule.reserved && locationMatches(rule.location, path)
      );
    },
  };
}

/** Quand robots.txt interdit le fichier TDMRep : il n'est pas demandé (en-têtes et meta restent lus). */
export const TDM_SKIPPED: TdmPolicy = constantTdm("skipped", false);

/** Le fichier TDMRep d'une origine ; `requests` compte les requêtes envoyées. */
export async function fetchTdmPolicy(
  fetcher: SafeFetch,
  origin: string,
  siteHost: string,
  allowHop?: (url: URL) => Promise<string | null>
): Promise<{ policy: TdmPolicy; requests: number }> {
  const result = await fetcher.fetch(new URL(TDMREP_PATH, origin), {
    // Tout type est lu : le corps décide (un JSON servi en octet-stream reste un fichier de règles).
    accept: ["*"],
    maxBytes: TDMREP_MAX_BYTES,
    maxDecodedBytes: TDMREP_MAX_BYTES,
    siteHost,
    allowHop,
  });
  return { policy: tdmPolicyFromResult(result), requests: result.requests };
}

/** Les directives d'une valeur `X-Robots-Tag` ou d'une meta, pour notre jeton (ou tous). */
function directivesFor(value: string, token: string): string[] {
  const directives: string[] = [];
  let agent: string | null = null;
  for (const raw of value.split(",")) {
    let part = raw.trim().toLowerCase();
    const prefixed = /^([a-z0-9_*-]+)\s*:\s*(.*)$/.exec(part);
    if (prefixed && !VALUED_DIRECTIVES.has(prefixed[1]!)) {
      agent = prefixed[1]!;
      part = prefixed[2]!.trim();
    }
    if (agent === null || agent === "*" || agent === token)
      directives.push(...part.split(/\s+/).filter(Boolean));
  }
  return directives;
}

/** La réserve que portent les en-têtes d'une réponse (code), ou null. */
export function headerReservation(
  headers: Readonly<Record<string, string>> | undefined,
  userAgentToken: string
): string | null {
  if (!headers) return null;
  const token = userAgentToken.toLowerCase();
  if (
    (headers["tdm-reservation"] ?? "")
      .split(/[,\n]/)
      .some(value => value.trim() === "1")
  )
    return "tdm_header";
  // Un en-tête X-Robots-Tag par ligne : le nom de robot de l'un ne vaut pas pour les suivants.
  const robots = (headers["x-robots-tag"] ?? "").split("\n");
  if (
    robots.some(value =>
      directivesFor(value, token).some(d => RESERVING_DIRECTIVES.has(d))
    )
  )
    return "x_robots_tag";
  return null;
}

export type MetaTag = { name: string; content: string };

/** La réserve que portent les balises meta d'une page (code), ou null. */
export function metaReservation(
  metas: readonly MetaTag[],
  userAgentToken: string
): string | null {
  const token = userAgentToken.toLowerCase();
  for (const { name, content } of metas) {
    const key = name.trim().toLowerCase();
    if (key === "tdm-reservation" && content.trim() !== "0") return "tdm_meta";
    if (
      (key === "robots" || key === token) &&
      content
        .toLowerCase()
        .split(/[\s,]+/)
        .some(directive => RESERVING_DIRECTIVES.has(directive))
    )
      return "meta_robots";
  }
  return null;
}

/** Si les balises meta interdisent de suivre les liens de la page. */
export function metaNofollow(
  metas: readonly MetaTag[],
  userAgentToken: string
): boolean {
  const token = userAgentToken.toLowerCase();
  return metas.some(
    ({ name, content }) =>
      (name.trim().toLowerCase() === "robots" ||
        name.trim().toLowerCase() === token) &&
      content
        .toLowerCase()
        .split(/[\s,]+/)
        .some(directive => directive === "nofollow" || directive === "none")
  );
}
