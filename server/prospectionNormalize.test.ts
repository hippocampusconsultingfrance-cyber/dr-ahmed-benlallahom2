import { describe, expect, it } from "vitest";
import {
  normalizeDomain,
  normalizeEmail,
  ProspectionNormalizeError,
} from "../shared/prospection/normalize";
import {
  isPublicWebmailDomain,
  PUBLIC_WEBMAIL_DOMAINS,
} from "../shared/prospection/webmailDomains";

/** shared/prospection/normalize.ts: one written form per address, so that one fingerprint covers every spelling (design § 7.5.1). */

function refusal(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProspectionNormalizeError);
    return (error as ProspectionNormalizeError).code;
  }
  return undefined;
}

describe("forme normalisée d’une adresse (shared/prospection/normalize.ts)", () => {
  it("donne une seule forme aux écritures NFC et NFD d’un même accent", () => {
    const composed = "\u00e9quipe@cliniqu\u00e9.fr";
    const decomposed = "e\u0301quipe@cliniqu" + "e\u0301.fr";
    expect(composed).not.toBe(decomposed);
    expect(normalizeEmail(decomposed)).toBe(normalizeEmail(composed));
    expect(normalizeEmail(composed)).toBe("\u00e9quipe@xn--cliniqu-hya.fr");
  });

  it("met en minuscules la partie locale comme le domaine, et ôte les blancs autour", () => {
    expect(normalizeEmail("  Prenom.NOM@Clinique-Exemple.FR ")).toBe(
      "prenom.nom@clinique-exemple.fr"
    );
    expect(normalizeEmail("ÉQUIPE@exemple.fr")).toBe("équipe@exemple.fr");
  });

  it("écrit un domaine internationalisé en punycode, qu’il soit donné en Unicode ou déjà en punycode", () => {
    const forms = [
      "contact@bücher.de",
      "contact@BÜCHER.DE",
      "contact@bu\u0308cher.de",
      "contact@xn--bcher-kva.de",
      "contact@XN--BCHER-KVA.DE",
    ];
    expect(new Set(forms.map(normalizeEmail))).toEqual(
      new Set(["contact@xn--bcher-kva.de"])
    );
    expect(normalizeDomain("bücher.de")).toBe("xn--bcher-kva.de");
    expect(normalizeDomain("xn--bcher-kva.de")).toBe("xn--bcher-kva.de");
    expect(normalizeDomain("مستشفى.example")).toMatch(
      /^xn--[a-z0-9-]+\.example$/
    );
  });

  it("ramène les formes pleine chasse (claviers d’Asie de l’Est) à la même adresse", () => {
    expect(normalizeEmail("ａｃｃｕｅｉｌ＠ｅｘａｍｐｌｅ．ｃｏｍ")).toBe(
      "accueil@example.com"
    );
    expect(normalizeEmail("accueil@ＥＸＡＭＰＬＥ．ＣＯＭ")).toBe(
      "accueil@example.com"
    );
    expect(normalizeEmail("accueil@example。com")).toBe("accueil@example.com");
    expect(normalizeDomain("ＥＸＡＭＰＬＥ．ＣＯＭ")).toBe("example.com");
    expect(normalizeDomain("exemple.fr.")).toBe("exemple.fr");
  });

  it("refuse ce qui n’est pas une adresse, avec un code et jamais la valeur", () => {
    for (const value of [
      "",
      "   ",
      "accueil",
      "@exemple.fr",
      "accueil@",
      "accueil@exemple",
      "accueil@@exemple.fr",
      "accueil@direction@exemple.fr",
      '"accueil"@exemple.fr',
      "accueil direction@exemple.fr",
      "accueil\u200b@exemple.fr",
      ".accueil@exemple.fr",
      "accueil.@exemple.fr",
      "je..an@exemple.fr",
      "accueil@exemple.fr:25",
      "accueil@exemple.fr/chemin",
      "accueil@192.168.1.1",
      "accueil@[::1]",
      "accueil@exemple.123",
      "accueil@-exemple.fr",
      "accueil@exemple-.fr",
      "accueil@exe_mple.fr",
      "accueil@exe%41mple.fr",
      `${"a".repeat(65)}@exemple.fr`,
      `accueil@${"a".repeat(250)}.fr`,
      "accueil\n@exemple.fr",
    ]) {
      expect(
        refusal(() => normalizeEmail(value)),
        JSON.stringify(value)
      ).toBe("email_invalid");
      try {
        normalizeEmail(value);
      } catch (error) {
        if (value.trim())
          expect((error as Error).message).not.toContain(value.trim());
      }
    }
    for (const value of [
      "",
      "exemple",
      "exemple.fr:443",
      "https://exemple.fr",
      "accueil@exemple.fr",
      "10.0.0.1",
      "[2001:db8::1]",
      "exemple..fr",
      "ex ample.fr",
    ])
      expect(
        refusal(() => normalizeDomain(value)),
        JSON.stringify(value)
      ).toBe("domain_invalid");
    expect(refusal(() => normalizeEmail(42 as unknown as string))).toBe(
      "email_invalid"
    );
    expect(refusal(() => normalizeDomain(null as unknown as string))).toBe(
      "domain_invalid"
    );
  });
});

describe("messageries publiques (shared/prospection/webmailDomains.ts)", () => {
  it("reconnaît une messagerie publique sous chacune de ses écritures", () => {
    expect(isPublicWebmailDomain("gmail.com")).toBe(true);
    expect(isPublicWebmailDomain("GMAIL.COM")).toBe(true);
    expect(isPublicWebmailDomain("ｏｒａｎｇｅ．ｆｒ")).toBe(true);
    expect(isPublicWebmailDomain("wanadoo.fr.")).toBe(true);
  });

  it("ne confond pas le domaine d’un établissement avec une messagerie, et répond non pour ce qui n’est pas un domaine", () => {
    expect(isPublicWebmailDomain("clinique-exemple.fr")).toBe(false);
    expect(isPublicWebmailDomain("gmail.com.exemple.fr")).toBe(false);
    expect(isPublicWebmailDomain("pas un domaine")).toBe(false);
  });

  it("écrit chaque domaine de la liste sous sa forme normalisée", () => {
    for (const domain of PUBLIC_WEBMAIL_DOMAINS)
      expect(normalizeDomain(domain)).toBe(domain);
  });
});
