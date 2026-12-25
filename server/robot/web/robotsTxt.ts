import type { SafeFetch, SafeFetchResult } from "./safeFetch";

/**
 * robots.txt (RFC 9309, EX-M3-01, ENF-26) :
 *  - le groupe de notre jeton de produit (la partie de ROBOT_USER_AGENT avant
 *    « / », comparée sans la casse), sinon celui de « * » ; plusieurs groupes
 *    du même agent se fondent ; une règle avant tout « User-agent » ne vaut
 *    rien ;
 *  - motifs avec « * » et « $ » final, comparés après normalisation des
 *    encodages « %XX » ; la règle la plus longue l'emporte, Allow l'emporte à
 *    longueur égale ; /robots.txt reste toujours permis ;
 *  - Crawl-delay du groupe retenu, en secondes ;
 *  - réponses : 2xx lue ; 404, 410 et autres 4xx valent « tout permis » ;
 *    401, 403 et 429 valent « tout interdit », comme 5xx, une absence de
 *    réponse, une durée dépassée, une redirection refusée (autre site,
 *    adresse interne) ou un fichier de plus de 500 Kio (prudent : la fin
 *    d'un fichier tronqué pourrait nous viser) ; 429, 5xx, une absence de
 *    réponse et une redirection impossible à suivre sont passagers
 *    (ROBOTS_TRANSIENT) : rien n'est lu, le site est réessayé plus tard.
 * La comparaison est linéaire en pratique (jokers sans retour arrière
 * exponentiel) : un fichier hostile ne bloque pas le lecteur.
 */

export const ROBOTS_TXT_MAX_BYTES = 500 * 1024;
export const ROBOTS_TXT_TIMEOUT_MS = 10_000;

type Rule = { allow: boolean; pattern: string };
type Group = { agents: string[]; rules: Rule[]; crawlDelay: number | null };

export type RobotsBasis =
  | "parsed"
  | "not_found"
  | "client_error"
  | "forbidden"
  | "rate_limited"
  | "server_error"
  | "unreachable"
  | "refused"
  | "too_large";

export type RobotsPolicy = {
  /** D'où vient la règle (code du journal). */
  basis: RobotsBasis;
  /** Tout interdit sans lire de règle (statut, absence, taille). */
  disallowAll: boolean;
  /** Le délai d'exploration du groupe retenu, en secondes, ou null. */
  crawlDelaySeconds: number | null;
  /** Si le chemin (avec sa requête) d'une URL de l'origine est permis. */
  isAllowed(pathAndQuery: string): boolean;
};

/** Le jeton de produit d'un agent utilisateur (« NomDuRobot/1.0 (+https://…) » → « NomDuRobot »). */
export function productToken(userAgent: string): string {
  return (userAgent.split("/")[0] ?? "").trim();
}

const UNRESERVED = /[A-Za-z0-9\-._~]/;

/**
 * Un chemin ou un motif sous une seule forme : non-ASCII et espaces encodés
 * en UTF-8, « %XX » d'un caractère non réservé décodé, les autres en
 * majuscules (RFC 9309 § 2.2.2).
 */
export function normalizeRobotsPath(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (
      char === "%" &&
      /^[0-9A-Fa-f]{2}$/.test(value.slice(index + 1, index + 3))
    ) {
      const decoded = String.fromCharCode(
        Number.parseInt(value.slice(index + 1, index + 3), 16)
      );
      out += UNRESERVED.test(decoded)
        ? decoded
        : `%${value.slice(index + 1, index + 3).toUpperCase()}`;
      index += 2;
      continue;
    }
    const code = char.codePointAt(0)!;
    if (code <= 0x20 || code >= 0x7f) {
      const symbol = String.fromCodePoint(code);
      if (code > 0xffff) index += 1;
      for (const byte of Buffer.from(symbol, "utf8"))
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * Si un motif normalisé (« * » joker, « $ » final ancre) couvre le chemin.
 * Algorithme glouton avec reprise au dernier joker : O(longueur²) au pire.
 */
function patternMatches(rawPattern: string, path: string): boolean {
  const anchored = rawPattern.endsWith("$");
  const pattern = anchored ? rawPattern.slice(0, -1) : `${rawPattern}*`;
  let p = 0;
  let s = 0;
  let star = -1;
  let resume = 0;
  while (s < path.length) {
    if (p < pattern.length && pattern[p] !== "*" && pattern[p] === path[s]) {
      p++;
      s++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      resume = s;
    } else if (star !== -1) {
      p = star + 1;
      s = ++resume;
    } else return false;
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

const KEYS: Readonly<Record<string, "agent" | "allow" | "disallow" | "delay">> =
  {
    "user-agent": "agent",
    useragent: "agent",
    "user agent": "agent",
    allow: "allow",
    disallow: "disallow",
    dissallow: "disallow",
    disalow: "disallow",
    "crawl-delay": "delay",
    crawldelay: "delay",
  };

/** Les groupes d'un robots.txt (les lignes illisibles sont ignorées). */
function parseGroups(text: string): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = KEYS[line.slice(0, colon).trim().toLowerCase()];
    const value = line.slice(colon + 1).trim();
    if (!key) continue;
    if (key === "agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "delay") {
      const seconds = Number(value);
      if (
        current.crawlDelay === null &&
        Number.isFinite(seconds) &&
        seconds >= 0
      )
        current.crawlDelay = seconds;
      continue;
    }
    if (value === "") continue;
    current.rules.push({
      allow: key === "allow",
      pattern: normalizeRobotsPath(value),
    });
  }
  return groups;
}

function agentMatches(agent: string, token: string): boolean {
  const name = (agent.split("/")[0] ?? "").trim();
  return name !== "" && name === token;
}

/** Les règles d'un robots.txt lu (2xx) pour notre jeton de produit. */
export function parseRobotsTxt(
  text: string,
  userAgentToken: string
): RobotsPolicy {
  const token = userAgentToken.trim().toLowerCase();
  const groups = parseGroups(text);
  let chosen = groups.filter(group =>
    group.agents.some(agent => agentMatches(agent, token))
  );
  if (chosen.length === 0)
    chosen = groups.filter(group => group.agents.includes("*"));
  const rules = chosen.flatMap(group => group.rules);
  const delays = chosen
    .map(group => group.crawlDelay)
    .filter((delay): delay is number => delay !== null);
  return {
    basis: "parsed",
    disallowAll: false,
    crawlDelaySeconds: delays.length > 0 ? Math.max(...delays) : null,
    isAllowed(pathAndQuery) {
      const path = normalizeRobotsPath(pathAndQuery || "/");
      if (path === "/robots.txt") return true;
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!patternMatches(rule.pattern, path)) continue;
        if (
          !best ||
          rule.pattern.length > best.pattern.length ||
          (rule.pattern.length === best.pattern.length && rule.allow)
        )
          best = rule;
      }
      return best ? best.allow : true;
    },
  };
}

/** Les règles d'un échec passager : tout est interdit pour cette lecture, sans rien en conclure du site. */
export const ROBOTS_TRANSIENT: ReadonlySet<RobotsBasis> = new Set([
  "rate_limited",
  "server_error",
  "unreachable",
]);

/** Un refus de la lecture bornée qui tient à l'adresse (interne, autre site, schéma…), pas à un incident. */
export function addressRefusalCode(code: string): boolean {
  return (
    code.startsWith("address:") ||
    code.startsWith("host:") ||
    [
      "scheme",
      "userinfo",
      "port",
      "downgrade",
      "other_domain",
      "url_invalid",
      "remote_address_mismatch",
    ].includes(code)
  );
}

function constantPolicy(basis: RobotsBasis, allowed: boolean): RobotsPolicy {
  return {
    basis,
    disallowAll: !allowed,
    crawlDelaySeconds: null,
    isAllowed: path => allowed || normalizeRobotsPath(path) === "/robots.txt",
  };
}

/** La règle qu'impose une lecture de robots.txt, réponse ou échec. */
export function robotsPolicyFromResult(
  result: SafeFetchResult,
  userAgentToken: string
): RobotsPolicy {
  if (result.kind === "unreachable")
    return constantPolicy("unreachable", false);
  if (result.kind === "refused")
    return result.code === "too_large"
      ? constantPolicy("too_large", false)
      : addressRefusalCode(result.code)
        ? constantPolicy("refused", false)
        : // Trop de redirections, redirection illisible, attente du site : passager.
          constantPolicy("unreachable", false);
  const { status } = result;
  if (status >= 200 && status <= 299)
    return parseRobotsTxt(result.body.toString("utf8"), userAgentToken);
  if (status === 401 || status === 403)
    return constantPolicy("forbidden", false);
  if (status === 429) return constantPolicy("rate_limited", false);
  if (status === 404 || status === 410)
    return constantPolicy("not_found", true);
  if (status >= 400 && status <= 499)
    return constantPolicy("client_error", true);
  // 5xx, et un 3xx sans adresse de redirection : le site ne répond pas, tout est interdit.
  return constantPolicy(status >= 500 ? "server_error" : "unreachable", false);
}

/** robots.txt d'une origine, lu par la lecture bornée ; `requests` compte les requêtes envoyées. */
export async function fetchRobotsPolicy(
  fetcher: SafeFetch,
  origin: string,
  siteHost: string,
  allowHop?: (url: URL) => Promise<string | null>
): Promise<{ policy: RobotsPolicy; requests: number }> {
  const result = await fetcher.fetch(new URL("/robots.txt", origin), {
    accept: ["*"],
    maxBytes: ROBOTS_TXT_MAX_BYTES,
    maxDecodedBytes: ROBOTS_TXT_MAX_BYTES,
    timeoutMs: ROBOTS_TXT_TIMEOUT_MS,
    siteHost,
    allowHop,
  });
  return {
    policy: robotsPolicyFromResult(result, productToken(fetcher.userAgent)),
    requests: result.requests,
  };
}
