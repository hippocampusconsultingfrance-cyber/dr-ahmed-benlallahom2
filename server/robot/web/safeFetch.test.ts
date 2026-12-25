import { brotliCompressSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  FAKE_PUBLIC_IPV4,
  FAKE_PUBLIC_IPV4_OTHER,
  FAKE_PUBLIC_IPV6,
  createFakeWeb,
} from "../testing/fakeWeb";
import { useNoNetwork } from "../testing/noNetwork";
import {
  createSafeFetch,
  flatHeaders,
  type SafeFetchOptions,
} from "./safeFetch";

const network = useNoNetwork();

/**
 * La lecture bornée (ENF-05) avec une résolution et un transport injectés
 * (le faux web) : chaque saut est jugé à nouveau, une seule résolution par
 * saut, la connexion va à l'adresse épinglée, et rien ne dépasse les bornes
 * d'octets, de décompression, de durée ni de type. La fabrique de
 * production ne prend aucune autre option que l'agent.
 */

const HTML: SafeFetchOptions = {
  accept: ["text/html"],
  maxBytes: 100_000,
  maxDecodedBytes: 200_000,
  timeoutMs: 1_000,
};

function site() {
  return createFakeWeb()
    .dns("clinique.fr", FAKE_PUBLIC_IPV4)
    .dns("www.clinique.fr", FAKE_PUBLIC_IPV4);
}

const redirect = (location: string) => ({
  status: 302,
  headers: { location },
});

describe("redirections", () => {
  it.each([
    ["http://127.0.0.1:8080/admin", "port"],
    ["http://127.0.0.1/", "host:ip_literal"],
    ["http://169.254.169.254/latest/meta-data/", "host:ip_literal"],
    ["http://[::ffff:10.0.0.1]/", "host:ip_literal"],
    ["http://0x7f000001/", "host:ip_literal"],
    ["http://localhost/", "host:single_label"],
    ["http://metadata.google.internal/", "host:reserved_name:internal"],
    ["https://autre-site.fr/", "other_domain"],
    ["https://www.linkedin.com/company/clinique", "host:social_network"],
    ["ftp://clinique.fr/fichier", "scheme"],
  ])(
    "refuse une redirection vers %s (%s), sans la demander",
    async (location, code) => {
      const web = site().route("https://clinique.fr/", redirect(location));
      const result = await web.fetcher().fetch("https://clinique.fr/", HTML);
      expect(result).toMatchObject({ kind: "refused", code, requests: 1 });
      expect(web.requests.map(request => request.url)).toEqual([
        "https://clinique.fr/",
      ]);
    }
  );

  it("refuse une redirection vers un nom qui se résout en adresse interne", async () => {
    const web = site()
      .dns("intranet.clinique.fr", "10.0.0.5")
      .route("https://clinique.fr/", redirect("https://www.clinique.fr/"))
      .route(
        "https://www.clinique.fr/",
        redirect("https://www.clinique.fr/suite")
      )
      .dns("www.clinique.fr", FAKE_PUBLIC_IPV4, "10.0.0.5");
    const result = await web.fetcher().fetch("https://clinique.fr/", HTML);
    // Le second saut vers www.clinique.fr se résout cette fois en 10.0.0.5 (« DNS rebinding ») : refusé.
    expect(result).toMatchObject({
      kind: "refused",
      code: "address:ipv4_private",
    });
    expect(web.requests).toHaveLength(2);
  });

  it("refuse le passage de https à http", async () => {
    const web = site().route(
      "https://clinique.fr/",
      redirect("http://clinique.fr/")
    );
    expect(
      await web.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({
      kind: "refused",
      code: "downgrade",
    });
  });

  it("suit au plus cinq redirections du même site, chacune jugée par la règle de l'appelant", async () => {
    const web = site();
    for (let hop = 0; hop < 7; hop++)
      web.route(`https://clinique.fr/${hop}`, redirect(`/${hop + 1}`));
    expect(
      await web.fetcher().fetch("https://clinique.fr/0", HTML)
    ).toMatchObject({
      kind: "refused",
      code: "too_many_redirects",
      requests: 6,
    });
    const judged: string[] = [];
    const ruled = await web.fetcher().fetch("https://clinique.fr/0", {
      ...HTML,
      allowHop: async url => {
        judged.push(url.pathname);
        return url.pathname === "/2" ? "robots_disallowed" : null;
      },
    });
    expect(ruled).toMatchObject({
      kind: "refused",
      code: "robots_disallowed",
      url: "https://clinique.fr/2",
    });
    expect(judged).toEqual(["/1", "/2"]);
  });

  it("ne compte pas l'attente de la règle d'une redirection (rythme du site) dans la durée permise", async () => {
    const web = site()
      .route("https://clinique.fr/", redirect("/accueil"))
      .route("https://clinique.fr/accueil", {
        body: "<p>Accueil</p>",
        headers: { "content-type": "text/html" },
      });
    const result = await web.fetcher().fetch("https://clinique.fr/", {
      ...HTML,
      timeoutMs: 200,
      allowHop: async () => {
        await new Promise(resolve => setTimeout(resolve, 300));
        return null;
      },
    });
    expect(result).toMatchObject({ kind: "response", status: 200 });
  });
});

describe("résolution et adresse épinglée", () => {
  it("résout une seule fois par saut, et se connecte à l'adresse résolue", async () => {
    const web = site()
      .route("https://clinique.fr/", redirect("https://www.clinique.fr/"))
      .route("https://www.clinique.fr/", redirect("/accueil"))
      .page("https://www.clinique.fr/accueil", "<p>Bonjour</p>");
    const result = await web.fetcher().fetch("https://clinique.fr/", HTML);
    expect(result).toMatchObject({
      kind: "response",
      status: 200,
      url: "https://www.clinique.fr/accueil",
      requests: 3,
    });
    expect(web.lookups.map(lookup => lookup.host)).toEqual([
      "clinique.fr",
      "www.clinique.fr",
      "www.clinique.fr",
    ]);
    expect(web.requests.map(request => request.address)).toEqual([
      FAKE_PUBLIC_IPV4,
      FAKE_PUBLIC_IPV4,
      FAKE_PUBLIC_IPV4,
    ]);
  });

  it("épingle la première adresse d'une réponse publique (IPv4 ou IPv6)", async () => {
    const web = createFakeWeb()
      .dns("clinique.fr", [FAKE_PUBLIC_IPV6, FAKE_PUBLIC_IPV4_OTHER])
      .page("https://clinique.fr/", "<p>Bonjour</p>");
    expect(
      await web.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({ kind: "response" });
    expect(web.requests[0]?.address).toBe(FAKE_PUBLIC_IPV6);
  });

  it("refuse une réponse DNS dont une seule adresse est interne", async () => {
    const web = createFakeWeb()
      .dns("clinique.fr", [FAKE_PUBLIC_IPV4, "127.0.0.1"])
      .page("https://clinique.fr/", "<p>Bonjour</p>");
    expect(
      await web.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({
      kind: "refused",
      code: "address:ipv4_loopback",
      requests: 0,
    });
    expect(web.requests).toEqual([]);
  });

  it.each([
    ["::ffff:10.0.0.1", "address:mapped_ipv4_private"],
    ["64:ff9b::a9fe:a9fe", "address:nat64_ipv4_link_local"],
    ["::1", "address:ipv6_loopback"],
    ["fd00::1", "address:ipv6_unique_local"],
  ])("refuse la réponse DNS %s (%s)", async (address, code) => {
    const web = createFakeWeb()
      .dns("clinique.fr", address)
      .page("https://clinique.fr/", "<p>Bonjour</p>");
    expect(
      await web.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({ kind: "refused", code });
  });

  it("refuse une connexion arrivée ailleurs que l'adresse épinglée (rebinding pendant le saut)", async () => {
    const web = site().route("https://clinique.fr/", {
      status: 200,
      body: "<p>x</p>",
      remoteAddress: "10.0.0.9",
    });
    expect(
      await web.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({
      kind: "refused",
      code: "remote_address_mismatch",
    });
    const unknown = site().route("https://clinique.fr/", {
      status: 200,
      body: "<p>x</p>",
      remoteAddress: null,
    });
    expect(
      await unknown.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({
      code: "remote_address_mismatch",
    });
    // Une socket double pile rend l'IPv4 sous la forme ::ffff:a.b.c.d : c'est la même adresse.
    const mapped = site().route("https://clinique.fr/", {
      status: 200,
      body: "<p>x</p>",
      remoteAddress: `::ffff:${FAKE_PUBLIC_IPV4}`,
    });
    expect(
      await mapped.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({ kind: "response" });
  });

  it("dit injoignable un nom qui ne se résout pas", async () => {
    const web = createFakeWeb();
    expect(
      await web.fetcher().fetch("https://inconnu.fr/", HTML)
    ).toMatchObject({
      kind: "unreachable",
      code: "dns",
      requests: 0,
    });
  });
});

describe("adresse de départ", () => {
  it.each([
    ["https://user:secret@clinique.fr/", "userinfo"],
    ["https://clinique.fr@10.0.0.1/", "userinfo"],
    ["https://clinique.fr:8443/", "port"],
    ["https://clinique.fr:443/", null],
    ["http://clinique.fr:80/", null],
    ["file:///etc/passwd", "scheme"],
    ["pas une adresse", "url_invalid"],
  ])("juge %s (%s) avant toute résolution", async (url, code) => {
    const web = site()
      .page("https://clinique.fr/", "<p>ok</p>")
      .page("http://clinique.fr/", "<p>ok</p>");
    const result = await web.fetcher().fetch(url, HTML);
    if (code === null) expect(result.kind).toBe("response");
    else {
      expect(result).toMatchObject({ kind: "refused", code, requests: 0 });
      expect(web.lookups).toEqual([]);
    }
  });
});

describe("bornes", () => {
  it("arrête un corps plus long que la borne d'octets, déclaré ou non", async () => {
    const big = "x".repeat(5_000);
    const declared = site().route("https://clinique.fr/", {
      body: big,
      headers: { "content-length": "5000" },
    });
    expect(
      await declared
        .fetcher()
        .fetch("https://clinique.fr/", { ...HTML, maxBytes: 1_000 })
    ).toMatchObject({ kind: "refused", code: "too_large" });
    expect(declared.cancelled).toEqual(["https://clinique.fr/"]);
    const streamed = site().route("https://clinique.fr/", {
      chunks: [big.slice(0, 900), big.slice(900)],
    });
    expect(
      await streamed
        .fetcher()
        .fetch("https://clinique.fr/", { ...HTML, maxBytes: 1_000 })
    ).toMatchObject({ kind: "refused", code: "too_large" });
  });

  it("arrête une décompression au-delà de sa borne (gzip, brotli), refuse un codage inconnu", async () => {
    const zeros = Buffer.alloc(1_000_000);
    for (const [encoding, body] of [
      ["gzip", gzipSync(zeros)],
      ["br", brotliCompressSync(zeros)],
    ] as const) {
      const web = site().route("https://clinique.fr/", {
        body,
        headers: { "content-type": "text/html", "content-encoding": encoding },
      });
      expect(body.length).toBeLessThan(HTML.maxBytes);
      expect(
        await web.fetcher().fetch("https://clinique.fr/", HTML)
      ).toMatchObject({
        kind: "refused",
        code: "too_large",
      });
    }
    const small = site().route("https://clinique.fr/", {
      body: gzipSync(Buffer.from("<p>Bonjour</p>")),
      headers: { "content-type": "text/html", "content-encoding": "gzip" },
    });
    const read = await small.fetcher().fetch("https://clinique.fr/", HTML);
    expect(read.kind === "response" && read.body.toString()).toBe(
      "<p>Bonjour</p>"
    );
    const unknown = site().route("https://clinique.fr/", {
      body: "x",
      headers: { "content-type": "text/html", "content-encoding": "zstd" },
    });
    expect(
      await unknown.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({
      code: "content_encoding",
    });
  });

  it("abandonne après la durée permise, avant ou pendant le corps", async () => {
    const silent = site().route("https://clinique.fr/", { hang: true });
    expect(
      await silent
        .fetcher()
        .fetch("https://clinique.fr/", { ...HTML, timeoutMs: 30 })
    ).toMatchObject({ kind: "unreachable", code: "timeout" });
    const slow = site().route("https://clinique.fr/", {
      chunks: ["<p>début"],
      hangAfterChunks: true,
    });
    expect(
      await slow
        .fetcher()
        .fetch("https://clinique.fr/", { ...HTML, timeoutMs: 30 })
    ).toMatchObject({ kind: "unreachable", code: "timeout" });
  });

  it("ne lit pas un corps d'un type que l'appelant n'accepte pas", async () => {
    const web = site().route("https://clinique.fr/photo", {
      body: Buffer.alloc(10),
      headers: { "content-type": "image/png" },
    });
    expect(
      await web.fetcher().fetch("https://clinique.fr/photo", HTML)
    ).toMatchObject({
      kind: "refused",
      code: "content_type",
      contentType: "image/png",
    });
    expect(web.cancelled).toEqual(["https://clinique.fr/photo"]);
    const none = site().route("https://clinique.fr/", {
      body: "x",
      headers: { "content-type": "" },
    });
    expect(
      await none.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({ code: "content_type" });
    const json = site().route("https://clinique.fr/a.json", {
      body: "[]",
      headers: { "content-type": "application/json" },
    });
    expect(
      await json.fetcher().fetch("https://clinique.fr/a.json", {
        ...HTML,
        accept: ["application/json"],
      })
    ).toMatchObject({ kind: "response", status: 200 });
  });

  it("rend le statut d'une erreur HTTP sans en lire le corps", async () => {
    const web = site().route("https://clinique.fr/", {
      status: 503,
      body: "indisponible",
    });
    expect(
      await web.fetcher().fetch("https://clinique.fr/", HTML)
    ).toMatchObject({
      kind: "response",
      status: 503,
      body: Buffer.alloc(0),
    });
  });

  it("envoie l'agent de l'exploitant, sans cookie", async () => {
    const web = site().page("https://clinique.fr/", "<p>ok</p>");
    await web
      .fetcher("Agent/2.0 (+https://exploitant.fr/contact)")
      .fetch("https://clinique.fr/", HTML);
    expect(web.requests[0]?.headers["user-agent"]).toBe(
      "Agent/2.0 (+https://exploitant.fr/contact)"
    );
    expect(Object.keys(web.requests[0]?.headers ?? {})).not.toContain("cookie");
  });
});

describe("en-têtes du transport de Node", () => {
  it("garde séparés (saut de ligne) les en-têtes X-Robots-Tag et tdm-reservation répétés", () => {
    expect(
      flatHeaders(
        {
          "content-type": "text/html",
          "x-robots-tag": "googlebot: nofollow, noindex",
          "set-cookie": ["a=1", "b=2"],
        },
        { "x-robots-tag": ["googlebot: nofollow", "noindex"] }
      )
    ).toEqual({
      "content-type": "text/html",
      "x-robots-tag": "googlebot: nofollow\nnoindex",
      "set-cookie": "a=1, b=2",
    });
  });
});

describe("fabrique de production", () => {
  it("ne prend que l'agent : ni résolution, ni transport, ni autre option", () => {
    expect(() =>
      createSafeFetch({
        userAgent: "Agent/1.0 (+https://a.fr)",
        resolver: async () => [],
      } as never)
    ).toThrow("safe_fetch_option_refused:resolver");
    expect(() =>
      createSafeFetch({
        userAgent: "Agent/1.0 (+https://a.fr)",
        transport: () => null,
      } as never)
    ).toThrow("safe_fetch_option_refused:transport");
    const fetcher = createSafeFetch({ userAgent: "Agent/1.0 (+https://a.fr)" });
    expect(Object.keys(fetcher).sort()).toEqual(["fetch", "userAgent"]);
  });

  it("refuse une adresse interne avant toute résolution ou connexion", async () => {
    const fetcher = createSafeFetch({ userAgent: "Agent/1.0 (+https://a.fr)" });
    for (const url of [
      "http://127.0.0.1/",
      "http://169.254.169.254/",
      "https://intranet/",
      "https://clinique.fr:8080/",
    ])
      expect(await fetcher.fetch(url, HTML)).toMatchObject({
        kind: "refused",
        requests: 0,
      });
    expect(network.refused).toEqual([]);
  });
});
