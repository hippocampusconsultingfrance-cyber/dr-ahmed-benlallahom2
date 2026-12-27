import {
  createSafeFetchWith,
  type ResolvedAddress,
  type Resolver,
  type SafeFetch,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from "../web/safeFetch";

/**
 * Le faux web des tests du lecteur (aucun réseau : useNoNetwork) : une
 * résolution DNS dont chaque nom suit une suite de réponses (la dernière se
 * répète : de quoi simuler un « DNS rebinding »), et un transport qui sert
 * des routes par hôte et chemin, en notant chaque résolution et chaque
 * requête (avec l'heure de l'horloge donnée). Les adresses publiques de
 * test sont publiques (jamais une plage de documentation, que le lecteur
 * refuse) et ne sont jamais jointes.
 */

export const FAKE_PUBLIC_IPV4 = "93.184.216.34";
export const FAKE_PUBLIC_IPV4_OTHER = "51.15.0.10";
export const FAKE_PUBLIC_IPV6 = "2a00:1450:4007:80e::200e";
/** Un agent au format de ROBOT_USER_AGENT (docs/robot/EXPLOITATION.md). */
export const FAKE_USER_AGENT =
  "RobotProspection/1.0 (+https://robot-prospection.fr/contact)";

export type FakeRoute = {
  status?: number;
  /** Noms en minuscules ; content-type text/html par défaut quand un corps est donné. */
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Le corps en morceaux (lecture bornée). */
  chunks?: Array<string | Buffer>;
  /** Ne répond jamais (durée dépassée). */
  hang?: boolean;
  /** Envoie les morceaux, puis ne finit jamais le corps. */
  hangAfterChunks?: boolean;
  /** L'adresse distante que rapporte la socket (par défaut : l'adresse épinglée). */
  remoteAddress?: string | null;
};

export type RecordedLookup = { host: string; at: number };
export type RecordedRequest = {
  url: string;
  host: string;
  path: string;
  address: string;
  headers: Readonly<Record<string, string>>;
  at: number;
};

type RouteHandler =
  FakeRoute | ((request: RecordedRequest) => FakeRoute | Promise<FakeRoute>);

export type FakeWeb = {
  /** Les réponses DNS successives d'un nom (une adresse, une liste, ou une erreur). */
  dns(host: string, ...answers: Array<string | string[] | Error>): FakeWeb;
  /** La route d'une URL (hôte et chemin avec sa requête). */
  route(url: string, handler: RouteHandler): FakeWeb;
  /** Une page HTML en 200. */
  page(url: string, html: string, headers?: Record<string, string>): FakeWeb;
  readonly resolver: Resolver;
  readonly transport: Transport;
  readonly lookups: RecordedLookup[];
  readonly requests: RecordedRequest[];
  /** Les chemins demandés à un hôte, dans l'ordre. */
  pathsOf(host: string): string[];
  /** Les réponses dont le corps a été abandonné (cancel). */
  readonly cancelled: string[];
  fetcher(userAgent?: string): SafeFetch;
};

const family = (address: string): 4 | 6 => (address.includes(":") ? 6 : 4);

export function createFakeWeb(options: { now?: () => number } = {}): FakeWeb {
  const now = options.now ?? Date.now;
  const answers = new Map<string, Array<string[] | Error>>();
  const routes = new Map<string, RouteHandler>();
  const lookups: RecordedLookup[] = [];
  const requests: RecordedRequest[] = [];
  const cancelled: string[] = [];

  const resolver: Resolver = async host => {
    const name = host.toLowerCase();
    lookups.push({ host: name, at: now() });
    const queue = answers.get(name);
    if (!queue || queue.length === 0)
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), {
        code: "ENOTFOUND",
      });
    const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (answer instanceof Error) throw answer;
    return answer.map((address): ResolvedAddress => ({
      address,
      family: family(address),
    }));
  };

  const transport: Transport = async (
    request: TransportRequest
  ): Promise<TransportResponse> => {
    const recorded: RecordedRequest = {
      url: request.url.href,
      host: request.url.hostname,
      path: `${request.url.pathname}${request.url.search}`,
      address: request.address.address,
      headers: request.headers,
      at: now(),
    };
    requests.push(recorded);
    const handler =
      routes.get(
        `${request.url.protocol}//${request.url.host}${recorded.path}`
      ) ?? routes.get(`${request.url.host}${recorded.path}`);
    const route: FakeRoute = handler
      ? typeof handler === "function"
        ? await handler(recorded)
        : handler
      : { status: 404, body: "" };
    if (route.hang)
      return new Promise((_, reject) =>
        request.signal.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true }
        )
      );
    const chunks = (
      route.chunks ?? (route.body !== undefined ? [route.body] : [])
    ).map(chunk =>
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")
    );
    const headers: Record<string, string> = {
      ...(chunks.length > 0
        ? { "content-type": "text/html; charset=utf-8" }
        : {}),
      ...route.headers,
    };
    let stopped = false;
    const signal = request.signal;
    async function* body() {
      for (const chunk of chunks) {
        if (stopped) return;
        yield new Uint8Array(chunk);
      }
      if (route.hangAfterChunks)
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          })
        );
    }
    return {
      status: route.status ?? 200,
      headers,
      remoteAddress:
        route.remoteAddress === undefined
          ? request.address.address
          : route.remoteAddress,
      body: body(),
      cancel() {
        stopped = true;
        cancelled.push(recorded.url);
      },
    };
  };

  const web: FakeWeb = {
    dns(host, ...list) {
      answers.set(
        host.toLowerCase(),
        list.map(answer =>
          answer instanceof Error
            ? answer
            : Array.isArray(answer)
              ? answer
              : [answer]
        )
      );
      return web;
    },
    route(url, handler) {
      const parsed = new URL(url.includes("://") ? url : `https://${url}`);
      const key = `${parsed.host}${parsed.pathname}${parsed.search}`;
      routes.set(
        url.includes("://") ? `${parsed.protocol}//${key}` : key,
        handler
      );
      return web;
    },
    page(url, html, headers = {}) {
      return web.route(url, { status: 200, body: html, headers });
    },
    resolver,
    transport,
    lookups,
    requests,
    cancelled,
    pathsOf: host =>
      requests
        .filter(request => request.host === host)
        .map(request => request.path),
    fetcher: (userAgent = FAKE_USER_AGENT) =>
      createSafeFetchWith({ userAgent, resolver, transport }),
  };
  return web;
}

/** Une horloge de test : `sleep` avance le temps sans attendre. */
export function createFakeClock(start = Date.UTC(2026, 11, 1, 9, 0, 0)) {
  let current = start;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
    advance(ms: number) {
      current += ms;
    },
    sleeps,
  };
}
