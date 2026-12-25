import { promises as dnsPromises, type LookupAddress } from "node:dns";
import http, { type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import {
  brotliDecompressSync,
  gunzipSync,
  inflateRawSync,
  inflateSync,
} from "node:zlib";
import { addressRefusal, hostRefusal, sameSite } from "./address";

/**
 * La seule façon dont le lecteur de pages joint un site (ENF-05) :
 *  - http ou https seulement, sans identifiants dans l'adresse ni port
 *    explicite, jamais de https vers http ;
 *  - chaque saut (l'adresse de départ, puis chaque redirection, 5 au plus)
 *    est jugé à nouveau : hôte (address.ts), même site que le départ (au
 *    « www. » près), règle de l'appelant (robots.txt du lecteur) ;
 *  - une seule résolution DNS par saut ; toutes les adresses rendues doivent
 *    être publiques, et la connexion part vers l'adresse retenue (épinglée),
 *    dont l'adresse distante de la socket doit être la même : un nom qui
 *    change de réponse entre deux sauts (« DNS rebinding ») est jugé de
 *    nouveau, et ne peut rien changer pendant un saut ;
 *  - octets reçus, octets décompressés et durée bornés ; types de contenu
 *    limités à ceux que l'appelant accepte (le corps d'un autre type n'est
 *    pas lu) ; aucun cookie, aucun cache, aucun proxy.
 * La fabrique de production (createSafeFetch) ne prend que l'agent
 * utilisateur : la résolution et le transport de Node, jamais un autre.
 * Les tests passent par createSafeFetchWith avec le faux web
 * (server/robot/testing/fakeWeb.ts).
 */

export type ResolvedAddress = { address: string; family: 4 | 6 };
/** Une résolution de nom : toutes les adresses rendues. */
export type Resolver = (
  hostname: string
) => Promise<readonly ResolvedAddress[]>;

export type TransportRequest = {
  url: URL;
  /** L'adresse épinglée : la connexion va là, sans nouvelle résolution. */
  address: ResolvedAddress;
  headers: Readonly<Record<string, string>>;
  signal: AbortSignal;
};

export type TransportResponse = {
  status: number;
  /** Noms en minuscules. */
  headers: Readonly<Record<string, string>>;
  /** L'adresse distante de la socket, telle que la voit le transport. */
  remoteAddress: string | null;
  body: AsyncIterable<Uint8Array>;
  /** Ferme la connexion sans lire (ou sans finir de lire) le corps. */
  cancel(): void;
};

export type Transport = (
  request: TransportRequest
) => Promise<TransportResponse>;

export type SafeFetchOptions = {
  /** Types de contenu acceptés (`text/html`…), `*` pour tous ; un autre type n'est pas lu. */
  accept: readonly string[];
  /** Octets reçus, compressés ou non. */
  maxBytes: number;
  /** Octets après décompression. */
  maxDecodedBytes: number;
  /** Durée de toute la lecture, redirections comprises. */
  timeoutMs?: number;
  maxRedirects?: number;
  /** Le site de chaque saut (le départ par défaut). */
  siteHost?: string;
  /**
   * La règle de l'appelant pour chaque redirection (robots.txt, rythme du
   * site) : un code de refus, ou null. Son attente ne compte pas dans
   * timeoutMs.
   */
  allowHop?: (url: URL) => Promise<string | null>;
};

type Common = {
  /** La dernière adresse jugée (le départ, ou la redirection refusée). */
  url: string;
  /** Requêtes envoyées au site (tentatives comprises). */
  requests: number;
};

export type SafeFetchResult =
  | (Common & {
      kind: "response";
      status: number;
      contentType: string | null;
      headers: Readonly<Record<string, string>>;
      /** Le corps décompressé ; vide hors réponse 2xx. */
      body: Buffer;
    })
  | (Common & {
      kind: "refused";
      code: string;
      status?: number;
      contentType?: string | null;
      headers?: Readonly<Record<string, string>>;
    })
  | (Common & { kind: "unreachable"; code: string });

export type SafeFetch = {
  readonly userAgent: string;
  fetch(url: string | URL, options: SafeFetchOptions): Promise<SafeFetchResult>;
};

export const SAFE_FETCH_DEFAULT_TIMEOUT_MS = 10_000;
export const SAFE_FETCH_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_CONTENT_ENCODINGS = 2;

/** Le type de contenu sans ses paramètres, en minuscules (null sans en-tête). */
export function mediaType(
  contentType: string | null | undefined
): string | null {
  const type = contentType?.split(";")[0]?.trim().toLowerCase();
  return type ? type : null;
}

/** L'adresse IPv4 qu'une socket double pile rend sous la forme ::ffff:a.b.c.d. */
function comparableAddress(address: string): string {
  return address
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, "$1");
}

/** Le refus d'un saut avant toute résolution, ou null. */
function hopRefusal(
  url: URL,
  previous: URL | null,
  siteHost: string
): string | null {
  if (url.protocol !== "https:" && url.protocol !== "http:") return "scheme";
  if (url.username !== "" || url.password !== "") return "userinfo";
  if (url.port !== "") return "port";
  const host = hostRefusal(url.hostname);
  if (host) return `host:${host}`;
  if (previous?.protocol === "https:" && url.protocol === "http:")
    return "downgrade";
  if (!sameSite(url.hostname, siteHost)) return "other_domain";
  return null;
}

class Aborted extends Error {}

/** La promesse, ou un rejet dès que le signal est levé. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function isTooLarge(error: unknown): boolean {
  return (
    error instanceof RangeError ||
    (error instanceof Error &&
      (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
  );
}

/** Le corps décompressé selon Content-Encoding, ou un code de refus. */
function decoded(
  raw: Buffer,
  contentEncoding: string | undefined,
  maxDecodedBytes: number
): Buffer | string {
  const encodings = (contentEncoding ?? "")
    .split(",")
    .map(encoding => encoding.trim().toLowerCase())
    .filter(encoding => encoding !== "" && encoding !== "identity");
  if (encodings.length > MAX_CONTENT_ENCODINGS) return "content_encoding";
  let body = raw;
  const options = { maxOutputLength: maxDecodedBytes };
  try {
    for (const encoding of encodings.reverse()) {
      if (encoding === "gzip" || encoding === "x-gzip")
        body = gunzipSync(body, options);
      else if (encoding === "br") body = brotliDecompressSync(body, options);
      else if (encoding === "deflate") {
        try {
          body = inflateSync(body, options);
        } catch (error) {
          if (isTooLarge(error)) throw error;
          body = inflateRawSync(body, options);
        }
      } else return "content_encoding";
    }
  } catch (error) {
    return isTooLarge(error) ? "too_large" : "decoding";
  }
  return body.length > maxDecodedBytes ? "too_large" : body;
}

function accepted(type: string | null, accept: readonly string[]): boolean {
  if (accept.includes("*")) return true;
  return type !== null && accept.includes(type);
}

/** La lecture bornée, avec la résolution et le transport donnés (tests : le faux web). */
export function createSafeFetchWith(deps: {
  userAgent: string;
  resolver: Resolver;
  transport: Transport;
}): SafeFetch {
  const { userAgent, resolver, transport } = deps;
  return {
    userAgent,
    async fetch(start, options) {
      const timeoutMs = options.timeoutMs ?? SAFE_FETCH_DEFAULT_TIMEOUT_MS;
      const maxRedirects = options.maxRedirects ?? SAFE_FETCH_MAX_REDIRECTS;
      const controller = new AbortController();
      // Le temps de lecture restant : l'attente de la règle de l'appelant (allowHop) n'en est pas.
      let timeLeft = timeoutMs;
      let armedAt = Date.now();
      let timer = setTimeout(() => controller.abort(), timeLeft);
      const { signal } = controller;
      let requests = 0;
      let url: URL;
      try {
        url = new URL(start);
      } catch {
        clearTimeout(timer);
        return {
          kind: "refused",
          code: "url_invalid",
          url: String(start),
          requests,
        };
      }
      const siteHost = options.siteHost ?? url.hostname;
      let previous: URL | null = null;
      try {
        for (let hop = 0; ; hop++) {
          const refusal = hopRefusal(url, previous, siteHost);
          if (refusal)
            return { kind: "refused", code: refusal, url: url.href, requests };
          if (previous && options.allowHop) {
            clearTimeout(timer);
            timeLeft -= Date.now() - armedAt;
            const rule = await options.allowHop(url);
            if (rule)
              return { kind: "refused", code: rule, url: url.href, requests };
            armedAt = Date.now();
            timer = setTimeout(() => controller.abort(), Math.max(0, timeLeft));
          }
          // Une seule résolution par saut ; toutes les adresses doivent être publiques.
          let addresses: readonly ResolvedAddress[];
          try {
            addresses = await untilAborted(resolver(url.hostname), signal);
          } catch (error) {
            if (error instanceof Aborted) throw error;
            return {
              kind: "unreachable",
              code: "dns",
              url: url.href,
              requests,
            };
          }
          if (addresses.length === 0)
            return {
              kind: "unreachable",
              code: "dns_empty",
              url: url.href,
              requests,
            };
          for (const { address } of addresses) {
            const refused = addressRefusal(address);
            if (refused)
              return {
                kind: "refused",
                code: `address:${refused}`,
                url: url.href,
                requests,
              };
          }
          const pinned = addresses[0]!;
          requests += 1;
          let response: TransportResponse;
          try {
            response = await untilAborted(
              transport({
                url,
                address: pinned,
                headers: {
                  "user-agent": userAgent,
                  accept: options.accept.includes("*")
                    ? "*/*"
                    : options.accept.join(", "),
                  "accept-encoding": "gzip, deflate, br",
                  "accept-language": "fr, en;q=0.8",
                },
                signal,
              }),
              signal
            );
          } catch (error) {
            if (error instanceof Aborted) throw error;
            return {
              kind: "unreachable",
              code: "connect",
              url: url.href,
              requests,
            };
          }
          // La socket doit aller là où la résolution a été jugée.
          if (
            response.remoteAddress === null ||
            comparableAddress(response.remoteAddress) !==
              comparableAddress(pinned.address)
          ) {
            response.cancel();
            return {
              kind: "refused",
              code: "remote_address_mismatch",
              url: url.href,
              requests,
            };
          }
          const location = response.headers.location;
          if (REDIRECT_STATUSES.has(response.status) && location) {
            response.cancel();
            if (hop >= maxRedirects)
              return {
                kind: "refused",
                code: "too_many_redirects",
                url: url.href,
                requests,
              };
            let next: URL;
            try {
              next = new URL(location, url);
            } catch {
              return {
                kind: "refused",
                code: "redirect_invalid",
                url: url.href,
                requests,
              };
            }
            previous = url;
            url = next;
            continue;
          }
          const contentType = response.headers["content-type"] ?? null;
          if (response.status < 200 || response.status > 299) {
            response.cancel();
            return {
              kind: "response",
              status: response.status,
              url: url.href,
              requests,
              contentType,
              headers: response.headers,
              body: Buffer.alloc(0),
            };
          }
          if (!accepted(mediaType(contentType), options.accept)) {
            response.cancel();
            return {
              kind: "refused",
              code: "content_type",
              status: response.status,
              url: url.href,
              requests,
              contentType,
              headers: response.headers,
            };
          }
          const declared = Number(response.headers["content-length"]);
          if (Number.isFinite(declared) && declared > options.maxBytes) {
            response.cancel();
            return {
              kind: "refused",
              code: "too_large",
              status: response.status,
              url: url.href,
              requests,
            };
          }
          const chunks: Buffer[] = [];
          let received = 0;
          const iterator = response.body[Symbol.asyncIterator]();
          for (;;) {
            const next = await untilAborted(iterator.next(), signal);
            if (next.done) break;
            received += next.value.length;
            if (received > options.maxBytes) {
              response.cancel();
              return {
                kind: "refused",
                code: "too_large",
                status: response.status,
                url: url.href,
                requests,
              };
            }
            chunks.push(Buffer.from(next.value));
          }
          const body = decoded(
            Buffer.concat(chunks),
            response.headers["content-encoding"],
            options.maxDecodedBytes
          );
          if (typeof body === "string")
            return {
              kind: "refused",
              code: body,
              status: response.status,
              url: url.href,
              requests,
            };
          return {
            kind: "response",
            status: response.status,
            url: url.href,
            requests,
            contentType,
            headers: response.headers,
            body,
          };
        }
      } catch (error) {
        if (error instanceof Aborted || signal.aborted)
          return {
            kind: "unreachable",
            code: "timeout",
            url: url.href,
            requests,
          };
        return {
          kind: "unreachable",
          code: "transport",
          url: url.href,
          requests,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** La résolution du système : une seule demande, toutes les adresses, dans l'ordre rendu. */
export const systemResolver: Resolver = async hostname =>
  (await dnsPromises.lookup(hostname, { all: true, verbatim: true })).map(
    ({ address, family }: LookupAddress) => ({
      address,
      family: family === 6 ? 6 : 4,
    })
  );

/** En-têtes lus un par un : leurs répétitions restent séparées par un saut de ligne (jamais dans une valeur). */
const DISTINCT_HEADERS = ["x-robots-tag", "tdm-reservation"];

export function flatHeaders(
  headers: IncomingHttpHeaders,
  distinct: NodeJS.Dict<string[]> = {}
): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers))
    if (value !== undefined)
      flat[name.toLowerCase()] = Array.isArray(value)
        ? value.join(", ")
        : value;
  for (const name of DISTINCT_HEADERS) {
    const values = distinct[name];
    if (values && values.length > 0) flat[name] = values.join("\n");
  }
  return flat;
}

/**
 * Le transport de Node : une connexion neuve par requête (aucun agent
 * partagé), vers l'adresse épinglée (la résolution de Node est remplacée
 * par cette adresse ; TLS vérifie le certificat du nom de l'URL), en-têtes
 * de 32 Kio au plus.
 */
export const nodeTransport: Transport = ({ url, address, headers, signal }) =>
  new Promise((resolve, reject) => {
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all)
        callback(null, [{ address: address.address, family: address.family }]);
      else callback(null, address.address, address.family);
    };
    const client = url.protocol === "https:" ? https : http;
    const request = client.request(
      url,
      {
        method: "GET",
        headers,
        signal,
        agent: false,
        lookup,
        maxHeaderSize: 32 * 1024,
        ...(url.protocol === "https:" ? { servername: url.hostname } : {}),
      },
      response =>
        resolve({
          status: response.statusCode ?? 0,
          headers: flatHeaders(response.headers, response.headersDistinct),
          remoteAddress: response.socket.remoteAddress ?? null,
          body: response,
          cancel: () => response.destroy(),
        })
    );
    request.on("error", reject);
    request.end();
  });

/**
 * La fabrique de production : l'agent utilisateur seul (ROBOT_USER_AGENT),
 * la résolution du système et le transport de Node. Toute autre option est
 * refusée : rien ne remplace la résolution ni le transport hors des tests.
 */
export function createSafeFetch(options: { userAgent: string }): SafeFetch {
  const extra = Object.keys(options).filter(key => key !== "userAgent");
  if (extra.length > 0)
    throw new Error(`safe_fetch_option_refused:${extra.join(",")}`);
  return createSafeFetchWith({
    userAgent: options.userAgent,
    resolver: systemResolver,
    transport: nodeTransport,
  });
}
