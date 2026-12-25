import { describe, expect, it } from "vitest";
import { useNoNetwork } from "../testing/noNetwork";
import { termsLinkRank, termsProhibition } from "./terms";

const network = useNoNetwork();

/**
 * La règle provisoire des conditions d'utilisation (OD-17) : une phrase qui
 * interdit et vise la collecte automatisée, en français, en anglais ou en
 * arabe, bloque le domaine (le lecteur lève tos_blocked_domain :
 * reader.pg.test.ts) ; une simple réserve de reproduction ne bloque pas.
 */

describe("interdictions", () => {
  it.each([
    [
      "Toute extraction automatisée du contenu de ce site par des robots est strictement interdite.",
      "fr",
    ],
    ["L'aspiration du site, même partielle, est prohibée.", "fr"],
    [
      "Conformément à l’article L. 122-5-3 du code de la propriété intellectuelle, l’éditeur s’oppose à la fouille de textes et de données.",
      "fr",
    ],
    [
      "Il est INTERDIT d'utiliser des logiciels automatisés (scraping, crawler) sur ce site",
      "fr",
    ],
    [
      "Vous vous engagez à ne pas collecter les données par des moyens automatisés.",
      "fr",
    ],
    [
      "You agree not to use any robot, spider, scraper or other automated means to access the Site.",
      "en",
    ],
    ["Text and data mining of this website is prohibited.", "en"],
    [
      "Crawling or harvesting content without our prior written consent is not permitted",
      "en",
    ],
    [
      "We expressly reserve this website from text and data mining under Article 4(3) of Directive (EU) 2019/790.",
      "en",
    ],
    [
      "يُمنع استخدام الروبوتات أو البرامج الآلية لاستخراج البيانات من هذا الموقع.",
      "ar",
    ],
    ["يحظر جمع البيانات بشكل آلي دون إذن مسبق", "ar"],
    ["لا يجوز استخدام برامج الزحف على هذا الموقع؛", "ar"],
  ])("« %s » : %s", (text, language) => {
    expect(termsProhibition(text)).toEqual({ language });
  });

  it.each([
    "Toute reproduction, même partielle, est interdite sans autorisation.",
    "Tous droits réservés.",
    "Notre bloc opératoire dispose d'un robot chirurgical de dernière génération.",
    "L'accès au parking est interdit aux véhicules non autorisés. Le robot de chirurgie est en salle 3.",
    "The hospital uses a surgical robot for prostate surgery.",
    "Smoking is prohibited on the premises.",
    "يمنع التدخين في المستشفى.",
    "Les données personnelles sont traitées conformément au RGPD ; vous disposez d'un droit d'opposition.",
  ])("ne bloque pas « %s »", text => {
    expect(termsProhibition(text)).toBeNull();
  });

  it("lit chaque phrase à part, sur plusieurs lignes", () => {
    expect(
      termsProhibition(
        "Article 5. Propriété intellectuelle\nLes robots sont interdits.\nArticle 6."
      )
    ).toEqual({ language: "fr" });
    expect(
      termsProhibition("Article 5 : interdit\nArticle 6 : robot")
    ).toBeNull();
  });
});

describe("liens vers les conditions", () => {
  it.each([
    ["Conditions générales d'utilisation", "/cgu"],
    ["CGU", "/page-12"],
    ["Mentions légales", "/mentions-legales"],
    ["Terms of use", "/terms"],
    ["شروط الاستخدام", "/ar/terms"],
    ["إشعار قانوني", "/ar/legal"],
    ["Plus", "/conditions-generales-utilisation"],
    ["Lire", "/fr/legal-notice"],
  ])("reconnaît « %s » (%s)", (text, href) => {
    expect(termsLinkRank(text, href)).not.toBeNull();
  });

  it("classe les conditions d'utilisation avant les mentions légales, et ignore les autres liens", () => {
    expect(termsLinkRank("CGU", "/cgu")!).toBeLessThan(
      termsLinkRank("Mentions légales", "/mentions-legales")!
    );
    expect(termsLinkRank("Nos services", "/services")).toBeNull();
    expect(termsLinkRank("Contact", "/contact")).toBeNull();
    expect(termsLinkRank("Notre équipe", "/equipe-terminale")).toBeNull();
    expect(network.refused).toEqual([]);
  });
});
