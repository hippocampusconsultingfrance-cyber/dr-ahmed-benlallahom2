import { describe, expect, it } from "vitest";
import { FAKE_PUBLIC_IPV4, createFakeWeb } from "../testing/fakeWeb";
import { useNoNetwork } from "../testing/noNetwork";
import { htmlVisibleText } from "./htmlVisibleText";
import {
  TDMREP_PATH,
  fetchTdmPolicy,
  headerReservation,
  metaNofollow,
  metaReservation,
  parseTdmrep,
  tdmPolicyFromResult,
} from "./tdmrep";

const network = useNoNetwork();

/**
 * Les réserves de fouille (EX-M3-01) : le fichier TDMRep, l'en-tête
 * tdm-reservation, X-Robots-Tag et les balises meta (noindex, none, noai,
 * noimageai, tdm-reservation). Chaque réserve est vue : le lecteur n'extrait
 * alors rien (reader.pg.test.ts le vérifie de bout en bout).
 */

const TOKEN = "RobotProspection";

type File = {
  status?: number;
  body?: string;
  /** null : aucun type déclaré. */
  type?: string | null;
  headers?: Record<string, string>;
};

function web(file: File) {
  const type = file.type === undefined ? "application/json" : file.type;
  return createFakeWeb()
    .dns("clinique.fr", FAKE_PUBLIC_IPV4)
    .route(`https://clinique.fr${TDMREP_PATH}`, {
      status: file.status ?? 200,
      body: file.body ?? "",
      headers: {
        ...(type === null ? {} : { "content-type": type }),
        ...file.headers,
      },
    });
}

async function policyOf(file: File) {
  const fake = web(file);
  const { policy } = await fetchTdmPolicy(
    fake.fetcher(),
    "https://clinique.fr",
    "clinique.fr"
  );
  return policy;
}

describe("fichier TDMRep", () => {
  it("réserve le site entier, ou seulement les chemins qu'une règle couvre", async () => {
    const all = await policyOf({
      body: JSON.stringify([{ location: "/", "tdm-reservation": 1 }]),
    });
    expect(all.reserves("/")).toBe(true);
    expect(all.reserves("/equipe")).toBe(true);
    const part = await policyOf({
      body: JSON.stringify([
        {
          location: "/actualites/*",
          "tdm-reservation": 1,
          "tdm-policy": "https://clinique.fr/policy.json",
        },
        { location: "/", "tdm-reservation": 0 },
        { location: "/*.pdf$", "tdm-reservation": 1 },
      ]),
    });
    expect(part.basis).toBe("rules");
    expect(part.reserves("/")).toBe(false);
    expect(part.reserves("/equipe")).toBe(false);
    expect(part.reserves("/actualites/2026/nouveau-service")).toBe(true);
    expect(part.reserves("/docs/rapport.pdf")).toBe(true);
    expect(part.reserves("/docs/rapport.pdf.html")).toBe(false);
  });

  it("vaut « réservé » pour une valeur inconnue, un JSON illisible, 401, 403, 5xx ou une absence de réponse", async () => {
    expect(
      (
        await policyOf({
          body: JSON.stringify([{ location: "/", "tdm-reservation": "oui" }]),
        })
      ).reserves("/")
    ).toBe(true);
    expect((await policyOf({ body: "[{ pas du json" })).basis).toBe(
      "unreadable"
    );
    expect((await policyOf({ body: "[{ pas du json" })).reserves("/")).toBe(
      true
    );
    expect((await policyOf({ body: '{"location": "/"}' })).reserves("/")).toBe(
      true
    );
    for (const status of [401, 403, 408, 429, 500, 503])
      expect((await policyOf({ status })).reserves("/")).toBe(true);
    // Passager (le site est réessayé, sans être marqué réservé) ou refus durable.
    for (const status of [408, 429, 500, 503, 302])
      expect((await policyOf({ status })).basis).toBe("transient");
    for (const status of [401, 403])
      expect((await policyOf({ status })).basis).toBe("unavailable");
    // Une redirection que le lecteur n'a pas suivie (sans Location) : le fichier n'a pas été lu.
    expect((await policyOf({ status: 302 })).reserves("/")).toBe(true);
    expect(
      tdmPolicyFromResult({
        kind: "refused",
        code: "content_type",
        status: 200,
        url: "https://clinique.fr/",
        requests: 1,
        contentType: "application/octet-stream",
        headers: {},
      }).reserves("/")
    ).toBe(true);
    expect(
      tdmPolicyFromResult({
        kind: "unreachable",
        code: "timeout",
        url: "https://clinique.fr/",
        requests: 1,
      }).reserves("/")
    ).toBe(true);
    expect(
      tdmPolicyFromResult({
        kind: "refused",
        code: "other_domain",
        url: "https://clinique.fr/",
        requests: 1,
      }).reserves("/")
    ).toBe(true);
  });

  it("ne réserve rien sans fichier : 404, 410, page HTML à la place", async () => {
    for (const status of [404, 410])
      expect((await policyOf({ status })).reserves("/")).toBe(false);
    expect(
      (
        await policyOf({
          body: "<html><body>Page introuvable</body></html>",
          type: "text/html",
        })
      ).reserves("/")
    ).toBe(false);
    expect(
      (
        await policyOf({ body: "Page introuvable", type: "text/plain" })
      ).reserves("/")
    ).toBe(false);
    expect(parseTdmrep("[]")).toEqual([]);
  });

  it("lit le fichier quel que soit son type déclaré (octet-stream, texte, aucun)", async () => {
    const body = JSON.stringify([{ location: "/", "tdm-reservation": 1 }]);
    for (const type of [
      "application/octet-stream",
      "text/plain",
      "application/tdmrep+json",
      null,
    ])
      expect((await policyOf({ body, type })).reserves("/equipe")).toBe(true);
    expect((await policyOf({ body: "[{ pas du json", type: null })).basis).toBe(
      "unreadable"
    );
  });
});

describe("en-têtes", () => {
  it.each([
    [{ "tdm-reservation": "1" }, "tdm_header"],
    [{ "x-robots-tag": "noindex" }, "x_robots_tag"],
    [{ "x-robots-tag": "noindex, nofollow" }, "x_robots_tag"],
    [{ "x-robots-tag": "none" }, "x_robots_tag"],
    [{ "x-robots-tag": "noai, noimageai" }, "x_robots_tag"],
    [{ "x-robots-tag": "robotprospection: noindex" }, "x_robots_tag"],
    [{ "x-robots-tag": "googlebot: noindex" }, null],
    [{ "x-robots-tag": "nofollow" }, null],
    [{ "x-robots-tag": "unavailable_after: 25 Jun 2030 15:00:00 PST" }, null],
    // Une directive à valeur n'est pas un nom de robot : ce qui la suit vaut pour tous.
    [{ "x-robots-tag": "max-snippet: -1, noindex" }, "x_robots_tag"],
    [{ "x-robots-tag": "max-image-preview:large, noai" }, "x_robots_tag"],
    [{ "x-robots-tag": "googlebot: noindex, max-snippet: 20, noai" }, null],
    // Deux en-têtes (séparés par le transport) : le second ne nomme aucun robot.
    [{ "x-robots-tag": "googlebot: nofollow\nnoindex" }, "x_robots_tag"],
    [{ "tdm-reservation": "0\n1" }, "tdm_header"],
    [{ "tdm-reservation": "0" }, null],
    [{}, null],
  ])("%j : %s", (headers, code) => {
    expect(headerReservation(headers, TOKEN)).toBe(code);
  });
});

describe("balises meta", () => {
  const metas = (head: string) =>
    htmlVisibleText(
      `<html><head>${head}</head><body><p>Texte</p></body></html>`
    ).metas;

  it.each([
    ['<meta name="robots" content="noindex">', "meta_robots"],
    ['<meta name="ROBOTS" content="noindex, nofollow">', "meta_robots"],
    ['<meta name="robots" content="none">', "meta_robots"],
    ['<meta name="robots" content="noai">', "meta_robots"],
    ['<meta name="robots" content="noimageai">', "meta_robots"],
    ['<meta name="RobotProspection" content="noindex">', "meta_robots"],
    ['<meta name="tdm-reservation" content="1">', "tdm_meta"],
    ['<meta name="googlebot" content="noindex">', null],
    ['<meta name="robots" content="index, follow">', null],
    ['<meta name="tdm-reservation" content="0">', null],
    ['<meta name="description" content="noindex">', null],
  ])("%s : %s", (head, code) => {
    expect(metaReservation(metas(head), TOKEN)).toBe(code);
  });

  it("lit nofollow pour ne pas suivre les liens", () => {
    expect(
      metaNofollow(metas('<meta name="robots" content="nofollow">'), TOKEN)
    ).toBe(true);
    expect(
      metaNofollow(metas('<meta name="robots" content="index">'), TOKEN)
    ).toBe(false);
    expect(network.refused).toEqual([]);
  });
});
