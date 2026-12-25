import { describe, expect, it } from "vitest";
import {
  FAKE_PUBLIC_IPV4,
  FAKE_USER_AGENT,
  createFakeWeb,
} from "../testing/fakeWeb";
import { useNoNetwork } from "../testing/noNetwork";
import {
  ROBOTS_TXT_MAX_BYTES,
  fetchRobotsPolicy,
  normalizeRobotsPath,
  parseRobotsTxt,
  productToken,
  robotsPolicyFromResult,
} from "./robotsTxt";

const network = useNoNetwork();

/**
 * robots.txt (RFC 9309) : les exemples de la RFC, la règle la plus longue,
 * Allow à égalité, le groupe de notre jeton, les statuts (404 permet ; 401,
 * 403, 5xx et une absence de réponse interdisent), Crawl-delay, la borne de
 * 500 Kio.
 */

// RFC 9309 § 5.1.
const RFC_EXAMPLE = `User-Agent: *
Disallow: *.gif$
Disallow: /example/
Allow: /publications/

User-Agent: foobot
Disallow:/
Allow:/example/page.html
Allow:/example/allowed.gif

User-Agent: barbot
User-Agent: bazbot
Disallow: /example/page.html

User-Agent: quxbot

EOF`;

describe("exemples de la RFC 9309", () => {
  it("§ 5.1 : chaque agent suit son groupe, les autres celui de *", () => {
    const foobot = parseRobotsTxt(RFC_EXAMPLE, "foobot");
    expect(foobot.isAllowed("/example/page.html")).toBe(true);
    expect(foobot.isAllowed("/example/allowed.gif")).toBe(true);
    expect(foobot.isAllowed("/example/other.html")).toBe(false);
    expect(foobot.isAllowed("/")).toBe(false);

    for (const agent of ["barbot", "bazbot"]) {
      const policy = parseRobotsTxt(RFC_EXAMPLE, agent);
      expect(policy.isAllowed("/example/page.html")).toBe(false);
      expect(policy.isAllowed("/example/other.html")).toBe(true);
      expect(policy.isAllowed("/image.gif")).toBe(true);
    }

    const quxbot = parseRobotsTxt(RFC_EXAMPLE, "quxbot");
    expect(quxbot.isAllowed("/example/page.html")).toBe(true);
    expect(quxbot.isAllowed("/image.gif")).toBe(true);

    const other = parseRobotsTxt(RFC_EXAMPLE, "RobotProspection");
    expect(other.isAllowed("/image.gif")).toBe(false);
    expect(other.isAllowed("/image.gif?x=1")).toBe(true);
    expect(other.isAllowed("/example/")).toBe(false);
    expect(other.isAllowed("/example/sub/page.html")).toBe(false);
    expect(other.isAllowed("/publications/")).toBe(true);
    expect(other.isAllowed("/")).toBe(true);
  });

  it("§ 5.2 : la règle la plus longue l'emporte", () => {
    const policy = parseRobotsTxt(
      "User-Agent: foobot\nAllow: /example/page/\nDisallow: /example/page/disallowed.gif",
      "foobot"
    );
    expect(policy.isAllowed("/example/page/")).toBe(true);
    expect(policy.isAllowed("/example/page/index.html")).toBe(true);
    expect(policy.isAllowed("/example/page/disallowed.gif")).toBe(false);
  });

  it("§ 2.2.2 : encodages « %XX » et caractères non ASCII comparés sous une seule forme", () => {
    const policy = parseRobotsTxt(
      "User-agent: *\nDisallow: /foo/bar/ツ\nDisallow: /accès\nDisallow: /a%3cd\nDisallow: /%7Ejoe",
      "x"
    );
    expect(policy.isAllowed("/foo/bar/%E3%83%84")).toBe(false);
    expect(policy.isAllowed("/acc%C3%A8s/plan")).toBe(false);
    expect(policy.isAllowed("/a%3Cd")).toBe(false);
    expect(policy.isAllowed("/~joe/page")).toBe(false);
    expect(normalizeRobotsPath("/foo/bar/%62%61%7A")).toBe("/foo/bar/baz");
    expect(normalizeRobotsPath("/a b")).toBe("/a%20b");
  });
});

describe("motifs, égalités et groupes", () => {
  it("lit « * » et « $ » final ; Allow l'emporte à longueur égale", () => {
    const policy = parseRobotsTxt(
      [
        "User-agent: *",
        "Disallow: /*.pdf$",
        "Disallow: /prive",
        "Allow: /prive",
        "Disallow: /docs/",
        "Allow: /docs/*/public",
        "Disallow: /fin$",
      ].join("\n"),
      "RobotProspection"
    );
    expect(policy.isAllowed("/rapport.pdf")).toBe(false);
    expect(policy.isAllowed("/rapport.pdf.html")).toBe(true);
    expect(policy.isAllowed("/prive/page")).toBe(true);
    expect(policy.isAllowed("/docs/2024/public/a.html")).toBe(true);
    expect(policy.isAllowed("/docs/2024/interne")).toBe(false);
    expect(policy.isAllowed("/fin")).toBe(false);
    expect(policy.isAllowed("/fin/suite")).toBe(true);
    expect(policy.isAllowed("/robots.txt")).toBe(true);
  });

  it("suit le groupe de notre jeton (sans casse, version ignorée), groupes fondus, sinon *", () => {
    const text = [
      "User-agent: *",
      "Disallow: /",
      "",
      "user-agent: robotprospection",
      "Disallow: /prive",
      "Crawl-delay: 5",
      "",
      "User-agent: AutreRobot",
      "Disallow: /tout",
      "",
      "User-agent: RobotProspection/1.0",
      "Disallow: /archives",
    ].join("\n");
    const ours = parseRobotsTxt(text, productToken(FAKE_USER_AGENT));
    expect(productToken(FAKE_USER_AGENT)).toBe("RobotProspection");
    expect(ours.isAllowed("/")).toBe(true);
    expect(ours.isAllowed("/prive/x")).toBe(false);
    expect(ours.isAllowed("/archives/2020")).toBe(false);
    expect(ours.isAllowed("/tout")).toBe(true);
    expect(ours.crawlDelaySeconds).toBe(5);
    const others = parseRobotsTxt(text, "InconnuBot");
    expect(others.isAllowed("/")).toBe(false);
    expect(others.crawlDelaySeconds).toBeNull();
  });

  it("ignore les règles avant tout User-agent, les commentaires, les lignes illisibles ; Disallow vide ne bloque rien", () => {
    const policy = parseRobotsTxt(
      "\uFEFFDisallow: /\n# commentaire\nUser-agent: * # tous\nDisallow:\nligne sans deux-points\nDisallow: /cache # tmp\r\nSitemap: https://clinique.fr/sitemap.xml\nAllow:",
      "x"
    );
    expect(policy.isAllowed("/")).toBe(true);
    expect(policy.isAllowed("/cache/x")).toBe(false);
  });

  it("lit un délai décimal, ignore un délai illisible", () => {
    expect(
      parseRobotsTxt("User-agent: *\nCrawl-delay: 2.5", "x").crawlDelaySeconds
    ).toBe(2.5);
    expect(
      parseRobotsTxt("User-agent: *\nCrawl-delay: lent", "x").crawlDelaySeconds
    ).toBeNull();
    expect(
      parseRobotsTxt("User-agent: *\nCrawl-delay: -3", "x").crawlDelaySeconds
    ).toBeNull();
  });

  it("compare un motif hostile sans s'emballer", () => {
    const policy = parseRobotsTxt(
      `User-agent: *\nDisallow: /${"*a".repeat(40)}b`,
      "x"
    );
    const started = performance.now();
    expect(policy.isAllowed(`/${"a".repeat(1_900)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("statuts et absence de réponse", () => {
  const base = { url: "https://clinique.fr/robots.txt", requests: 1 } as const;
  const response = (status: number, body = "") => ({
    ...base,
    kind: "response" as const,
    status,
    contentType: "text/plain",
    headers: {},
    body: Buffer.from(body),
  });

  it.each([
    [404, true, "not_found"],
    [410, true, "not_found"],
    [400, true, "client_error"],
    [451, true, "client_error"],
    [401, false, "forbidden"],
    [403, false, "forbidden"],
    [429, false, "rate_limited"],
    [500, false, "server_error"],
    [503, false, "server_error"],
    [302, false, "unreachable"],
  ])("HTTP %i : %s (%s)", (status, allowed, basis) => {
    const policy = robotsPolicyFromResult(response(status), "x");
    expect(policy.basis).toBe(basis);
    expect(policy.isAllowed("/page")).toBe(allowed);
    expect(policy.isAllowed("/robots.txt")).toBe(true);
  });

  it("interdit tout sur une absence de réponse, une durée dépassée, une redirection refusée, un fichier trop grand", () => {
    for (const result of [
      { ...base, kind: "unreachable" as const, code: "timeout" },
      { ...base, kind: "unreachable" as const, code: "dns" },
      { ...base, kind: "refused" as const, code: "other_domain" },
      { ...base, kind: "refused" as const, code: "address:ipv4_private" },
      { ...base, kind: "refused" as const, code: "too_many_redirects" },
    ])
      expect(robotsPolicyFromResult(result, "x")).toMatchObject({
        disallowAll: true,
      });
    // Passager (réessayé plus tard) ou refus d'adresse (définitif).
    const basisOf = (code: string, kind: "refused" | "unreachable") =>
      robotsPolicyFromResult({ ...base, kind, code }, "x").basis;
    expect(basisOf("timeout", "unreachable")).toBe("unreachable");
    expect(basisOf("too_many_redirects", "refused")).toBe("unreachable");
    expect(basisOf("redirect_invalid", "refused")).toBe("unreachable");
    expect(basisOf("other_domain", "refused")).toBe("refused");
    expect(basisOf("address:ipv4_private", "refused")).toBe("refused");
    expect(basisOf("host:internal", "refused")).toBe("refused");
    expect(
      robotsPolicyFromResult(
        { ...base, kind: "refused", code: "too_large" },
        "x"
      )
    ).toMatchObject({
      basis: "too_large",
      disallowAll: true,
    });
  });

  it("lit robots.txt par le faux web : 404 permet, 500 Kio au plus, redirection vers un autre site refusée", async () => {
    const web = createFakeWeb()
      .dns("clinique.fr", FAKE_PUBLIC_IPV4)
      .dns("grand.fr", FAKE_PUBLIC_IPV4)
      .dns("juste.fr", FAKE_PUBLIC_IPV4)
      .dns("ailleurs.fr", FAKE_PUBLIC_IPV4)
      .route("https://grand.fr/robots.txt", {
        body: `User-agent: *\n${"# remplissage\n".repeat(40_000)}`,
        headers: { "content-type": "text/plain" },
      })
      .route("https://juste.fr/robots.txt", {
        body: `User-agent: *\n${"#".repeat(ROBOTS_TXT_MAX_BYTES - 100)}\nDisallow: /fin`,
        headers: { "content-type": "text/plain" },
      })
      .route("https://ailleurs.fr/robots.txt", {
        status: 301,
        headers: { location: "https://cdn.autre.fr/robots.txt" },
      });
    const fetcher = web.fetcher();
    expect(
      (await fetchRobotsPolicy(fetcher, "https://clinique.fr", "clinique.fr"))
        .policy
    ).toMatchObject({
      basis: "not_found",
      disallowAll: false,
    });
    expect(
      (await fetchRobotsPolicy(fetcher, "https://grand.fr", "grand.fr")).policy
    ).toMatchObject({
      basis: "too_large",
      disallowAll: true,
    });
    const juste = (
      await fetchRobotsPolicy(fetcher, "https://juste.fr", "juste.fr")
    ).policy;
    expect(juste.basis).toBe("parsed");
    expect(juste.isAllowed("/fin")).toBe(false);
    expect(juste.isAllowed("/debut")).toBe(true);
    expect(
      (await fetchRobotsPolicy(fetcher, "https://ailleurs.fr", "ailleurs.fr"))
        .policy
    ).toMatchObject({
      basis: "refused",
      disallowAll: true,
    });
    expect(web.requests.map(request => request.path)).toEqual(
      Array(4).fill("/robots.txt")
    );
    expect(network.refused).toEqual([]);
  });
});
