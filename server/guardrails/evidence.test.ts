import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { escapeCvPageMarkers, verifyCvEvidence } from "../recruitmentAnalysis";
import {
  escapePageMarkers,
  evidenceAffirmsClaims,
  evidenceContainsClaims,
  evidenceSegmentsContainingClaims,
  locateQuote,
  normalizeEvidenceText,
  UNSPACED_SCRIPT,
  verifyQuote,
} from "./evidence";

/** A seeded generator, so that a failure can be replayed (mulberry32). */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sha256 = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Lines a source is made of: Latin with accents and punctuation, Arabic with and without harakat, Chinese, Greek capitals, page markers. */
const LINES = [
  "Médecin-réanimateur : expérience confirmée.",
  "Certification ACLS (American Heart Association), 2023",
  "Accréditation suspendue depuis 2022",
  "ACLS expired in 2021",
  "Français courant ; anglais : C1",
  "طبيب تخدير، خبرة عشر سنوات",
  "طَبِيبُ تَخْدِيرٍ، خِبْرَةُ عَشْرِ سَنَوَاتٍ",
  "طبيـــب تخديـر",
  "لَا يوجد ترخيص",
  "麻醉医师，三甲医院十年经验",
  "资格：无",
  "ΟΔΟΣ ΑΘΗΝΑΣ",
  "ﬁnance « santé » — 1½ an",
  "[PAGE 2]",
  "[page 3]",
  "[PAGE  10]",
  "[DOCUMENT PAGE 4]",
  "",
];
const LOCATIONS = [
  "page 1",
  "page 2",
  "Page 3, Expérience",
  "page10",
  "section Langues",
  "en-tête",
  "",
];

/** `count` sources of up to eight lines, and for each a quote cut from it, or from another line, at random. */
function fuzzCases(count: number, seed: number) {
  const next = random(seed);
  const pick = <T>(items: readonly T[]) =>
    items[Math.floor(next() * items.length)]!;
  return Array.from({ length: count }, () => {
    const source = Array.from(
      { length: 1 + Math.floor(next() * 8) },
      (_, index) => (index === 0 && next() < 0.7 ? "[PAGE 1]" : pick(LINES))
    ).join("\n");
    const from = next() < 0.8 ? source : pick(LINES);
    const start = Math.floor(next() * from.length);
    const quote = from.slice(start, start + Math.floor(next() * 40));
    return {
      quote: next() < 0.3 ? quote.toUpperCase() : quote,
      location: pick(LOCATIONS),
      source,
    };
  });
}

describe("vérification des citations du site, identique à l’instantané pris avant le déplacement", () => {
  it("verifyCvEvidence et escapeCvPageMarkers : cas écrits", () => {
    const source =
      "[PAGE 1]\nCertification ACLS\n[PAGE 2]\nMédecin-réanimateur : expérience confirmée.\n麻醉医师";
    expect({
      accentsAndPunctuation: verifyCvEvidence(
        "Medecin reanimateur, experience confirmee",
        "page 2",
        source
      ),
      missingPage: verifyCvEvidence("Médecin-réanimateur", "page 7", source),
      wrongPage: verifyCvEvidence("Certification ACLS", "page 2", source),
      noPageForMarkedSource: verifyCvEvidence(
        "Certification ACLS",
        "section Langues",
        source
      ),
      sectionForUnmarkedSource: verifyCvEvidence(
        "Certification ACLS",
        "section Certifications",
        "Parcours\nCertification ACLS"
      ),
      fiveLetters: verifyCvEvidence("ACLS.", "page 1", source),
      fourIdeographs: verifyCvEvidence("麻醉医师", "page 2", source),
      threeIdeographs: verifyCvEvidence("麻醉医", "page 2", source),
      escaped: escapeCvPageMarkers(
        "[PAGE 3] [page 12] [Page  7] [PAGE x] [DOCUMENT PAGE 4]"
      ),
    }).toMatchSnapshot();
  });

  it("verifyCvEvidence et escapeCvPageMarkers : 6 000 cas tirés au hasard", () => {
    const cases = fuzzCases(6_000, 67);
    const verified = cases.map(({ quote, location, source }) =>
      verifyCvEvidence(quote, location, source)
    );
    const escaped = cases.map(({ source }) => escapeCvPageMarkers(source));
    expect({
      cases: cases.length,
      verified: verified.filter(Boolean).length,
      sha256: sha256([verified, escaped]),
    }).toMatchSnapshot();
  });
});

/** The passage locateQuote finds, or null. */
const located = (text: string, quote: string, foldArabicMarks?: boolean) => {
  const place = locateQuote(text, quote, { foldArabicMarks });
  return place && text.slice(place.start, place.end);
};

describe("place d’une citation dans une page stockée (locateQuote, EX-M4-02)", () => {
  const page =
    "Équipe médicale\nDr. Exemple — Médecin anesthésiste-réanimateur, CHU de Lyon (2015-2024).\nLangues : français, anglais.";

  it("donne des positions qui découpent exactement le passage cité, accents, casse et ponctuation mis à part", () => {
    expect(located(page, "medecin anesthesiste reanimateur")).toBe(
      "Médecin anesthésiste-réanimateur"
    );
    expect(located(page, "MÉDECIN ANESTHÉSISTE-RÉANIMATEUR, CHU")).toBe(
      "Médecin anesthésiste-réanimateur, CHU"
    );
    expect(located(page, "CHU de Lyon 2015 2024")).toBe(
      "CHU de Lyon (2015-2024"
    );
    expect(locateQuote(page, "CHU de Lyon 2015 2024")).toEqual({
      start: page.indexOf("CHU"),
      end: page.indexOf(")."),
    });
    // The blanks and punctuation around the quote are not part of the passage.
    expect(located(page, " — Médecin anesthésiste ... ")).toBe(
      "Médecin anesthésiste"
    );
    expect(locateQuote(page, "Médecin urgentiste")).toBeNull();
    expect(locateQuote("", "Médecin urgentiste")).toBeNull();
  });

  it("ne coupe jamais une lettre de ses accents, même écrits à part (NFD)", () => {
    const decomposed = "Service : me\u0301decin anesthe\u0301siste".normalize(
      "NFD"
    );
    expect(located(decomposed, "Médecin anesthésiste")).toBe(
      "me\u0301decin anesthe\u0301siste"
    );
    const accentLast = "Diplôme : Ecole\u0301 Pharmacie\u0301\u0323 fin";
    expect(located(accentLast, "ecole pharmacie")).toBe(
      "Ecole\u0301 Pharmacie\u0301\u0323"
    );
  });

  it("garde les bonnes positions après un emoji ou un caractère hors du plan de base", () => {
    const text = "🏥 Clinique 𝐀 — Service de cardiologie interventionnelle";
    expect(located(text, "service de cardiologie")).toBe(
      "Service de cardiologie"
    );
  });

  it("donne la première place du passage, et ne commence jamais au milieu de ce qu’un caractère se lit (ﬁ)", () => {
    const text = "Pédiatrie générale. Urgences. Pédiatrie générale.";
    expect(locateQuote(text, "pediatrie generale")).toEqual({
      start: 0,
      end: "Pédiatrie générale".length,
    });
    expect(located("ﬁnance santé", "finance sante")).toBe("ﬁnance santé");
    expect(locateQuote("ﬁnance santé", "inance sante")).toBeNull();
    expect(located("ﬁnance santé ; finance santé", "inance sante")).toBe(
      "inance santé"
    );
  });

  it("lit chaque blanc ou signe de ponctuation comme un séparateur", () => {
    for (const separator of " \t\n\r.,;:!?()[]{}'\"«»“”‘’/\\|_+=*•·—–-،؛؟、。《》「」『』【】\u00a0\u3000") {
      const text = `Service${separator}${separator}de cardiologie`;
      expect([separator, located(text, "service de cardiologie")]).toEqual([
        separator,
        text,
      ]);
    }
  });

  it("exige six caractères, ou quatre avec des idéogrammes", () => {
    expect(locateQuote("Hôpital de Lyon.", "Lyon.")).toBeNull();
    expect(located("Hôpital de Lyon 1.", "Lyon 1")).toBe("Lyon 1");
    expect(locateQuote("Hôpital de Lyon.", "de Lyon")).not.toBeNull();
    const chinese = "履历：麻醉医师，三甲医院十年经验";
    expect(locateQuote(chinese, "麻醉医")).toBeNull();
    expect(located(chinese, "麻醉医师")).toBe("麻醉医师");
    // As verifyQuote, which the site uses.
    expect(verifyQuote("Lyon.", "", "Hôpital de Lyon.")).toBe(false);
    expect(verifyQuote("麻醉医", "", chinese)).toBe(false);
    expect(verifyQuote("麻醉医师", "", chinese)).toBe(true);
  });

  it("ne plie les harakat et le tatweel de l’arabe qu’avec foldArabicMarks", () => {
    const vocalized = "طَبِيبُ تَخْدِيرٍ في مستشفى جامعي";
    expect(locateQuote(vocalized, "طبيب تخدير")).toBeNull();
    expect(located(vocalized, "طبيب تخدير", true)).toBe("طَبِيبُ تَخْدِيرٍ");
    const stretched = "خبرة: طبيـــب تخديـر منذ ٢٠١٥";
    expect(locateQuote(stretched, "طبيب تخدير")).toBeNull();
    expect(located(stretched, "طبيب تخدير", true)).toBe("طبيـــب تخديـر");
    // A quote written with harakat, a page without.
    expect(locateQuote("طبيب تخدير", "طَبِيبُ تَخْدِيرٍ")).toBeNull();
    expect(located("طبيب تخدير", "طَبِيبُ تَخْدِيرٍ", true)).toBe("طبيب تخدير");
    // The site keeps them, as before: its normalization does not change.
    expect(normalizeEvidenceText("طَبِيبُ")).toBe("طَبِيبُ");
    expect(normalizeEvidenceText("طَبِيبُ", { foldArabicMarks: true })).toBe(
      "طبيب"
    );
    expect(verifyQuote("طبيب تخدير", "", vocalized)).toBe(false);
    expect(
      verifyQuote("طبيب تخدير", "", vocalized, { foldArabicMarks: true })
    ).toBe(true);
    expect(evidenceContainsClaims(vocalized, ["تخدير"])).toBe(false);
    expect(
      evidenceContainsClaims(vocalized, ["تخدير"], { foldArabicMarks: true })
    ).toBe(true);
  });

  it("répond null quand la lecture du texte entier et celle des positions diffèrent", () => {
    // Σ lowercases to ς at the end of a word read whole, to σ read alone.
    expect(normalizeEvidenceText("ΟΔΟΣ")).toBe("οδος");
    const greek = "ΟΔΟΣ ΑΘΗΝΑΣ 12 — Médecin anesthésiste";
    expect(locateQuote(greek, "Médecin anesthésiste")).toBeNull();
    expect(
      locateQuote(greek, "Médecin anesthésiste", { foldArabicMarks: true })
    ).toBeNull();
    expect(
      located("Odos Athinas 12 — Médecin anesthésiste", "Médecin anesthésiste")
    ).toBe("Médecin anesthésiste");
    // verifyQuote reads both whole, as the site always did.
    expect(verifyQuote("Médecin anesthésiste", "", greek)).toBe(true);
  });

  it("ne donne jamais un passage à cheval sur deux pages, sur un marqueur ou hors de toute page, comme verifyQuote", () => {
    const pdf = "[PAGE 1]\nMédecin chef\n[PAGE 2]\nUrgences";
    expect(locateQuote(pdf, "medecin chef page 2 urgences")).toBeNull();
    for (const location of ["page 1", "page 2", ""])
      expect(verifyQuote("medecin chef page 2 urgences", location, pdf)).toBe(
        false
      );
    // A passage that cites part of a marker.
    expect(locateQuote(pdf, "page 2 urgences")).toBeNull();
    expect(locateQuote(pdf, "chef page 2")).toBeNull();
    expect(located(pdf, "Médecin chef")).toBe("Médecin chef");
    expect(located(pdf, "urgences")).toBe("Urgences");
    // The same words written inside a page are found there.
    const repeated = `${pdf}\n[PAGE 3]\nMédecin chef, page 2 : urgences`;
    expect(located(repeated, "medecin chef page 2 urgences")).toBe(
      "Médecin chef, page 2 : urgences"
    );
    expect(
      verifyQuote("medecin chef page 2 urgences", "page 3", repeated)
    ).toBe(true);
    // What comes before the first marker is in no page.
    const preamble = "Sommaire du dossier\n[page 1]\nMédecin chef";
    expect(locateQuote(preamble, "Sommaire du dossier")).toBeNull();
    expect(verifyQuote("Sommaire du dossier", "page 1", preamble)).toBe(false);
    expect(located(preamble, "Médecin chef")).toBe("Médecin chef");
    // A text with no marker is one page; a marker the document wrote is escaped, so it is text.
    expect(located("Sommaire du dossier", "sommaire du dossier")).toBe(
      "Sommaire du dossier"
    );
    const escaped = `[PAGE 1]\n${escapePageMarkers("Voir [PAGE 9] ci-dessous")}`;
    expect(located(escaped, "voir document page 9")).toBe(
      "Voir [DOCUMENT PAGE 9"
    );
    expect(verifyQuote("voir document page 9", "page 1", escaped)).toBe(true);
  });

  it("un passage trouvé est une citation que verifyQuote accepte pour sa page : 6 000 cas tirés au hasard", () => {
    let found = 0;
    for (const { quote, source } of fuzzCases(6_000, 2026))
      for (const foldArabicMarks of [false, true]) {
        const place = locateQuote(source, quote, { foldArabicMarks });
        if (!place) continue;
        found += 1;
        const markers = Array.from(
          source.matchAll(/\[PAGE\s+(\d+)\]/gi),
          match => ({
            page: match[1],
            start: match.index,
            end: match.index + match[0].length,
          })
        );
        const page = markers.findLast(marker => marker.end <= place.start);
        expect([
          source,
          quote,
          foldArabicMarks,
          markers.some(
            marker => marker.start < place.end && place.start < marker.end
          ),
          markers.length === 0 || page !== undefined,
          verifyQuote(quote, page ? `page ${page.page}` : "", source, {
            foldArabicMarks,
          }),
        ]).toEqual([source, quote, foldArabicMarks, false, true, true]);
      }
    expect(found).toBeGreaterThan(1_000);
  });

  it("retrouve, à sa place, tout passage découpé dans un texte entre deux caractères : 3 000 cas tirés au hasard", () => {
    const next = random(2026);
    const pick = <T>(items: readonly T[]) =>
      items[Math.floor(next() * items.length)]!;
    const words = [
      "Médecin",
      "me\u0301decin",
      "anesthésiste-réanimateur",
      "CHU",
      "(2015-2024)",
      "ﬁnance",
      "½",
      "İstanbul",
      "طَبِيبُ",
      "تخديـر",
      "مستشفى",
      "麻醉医师",
      "三甲医院",
      "🏥",
      "𝐀",
      "«",
      "»",
      "—",
      ",",
      ".",
      "\n",
      " ",
    ];
    let checked = 0;
    for (let index = 0; index < 3_000; index += 1) {
      const text = Array.from({ length: 2 + Math.floor(next() * 14) }, () =>
        pick(words)
      ).join(next() < 0.7 ? " " : "");
      const clusters = Array.from(
        text.matchAll(/\P{M}\p{M}*|\p{M}+/gu),
        match => match.index
      );
      const bounds = [...clusters, text.length];
      const from = pick(bounds);
      const to = pick(bounds.filter(bound => bound > from).concat(text.length));
      const quote = text.slice(from, to);
      for (const foldArabicMarks of [false, true]) {
        const normalized = normalizeEvidenceText(quote, { foldArabicMarks });
        const long =
          normalized.length >= (UNSPACED_SCRIPT.test(normalized) ? 4 : 6);
        const place = locateQuote(text, quote, { foldArabicMarks });
        expect([text, quote, foldArabicMarks, place !== null]).toEqual([
          text,
          quote,
          foldArabicMarks,
          long,
        ]);
        if (place) {
          checked += 1;
          expect(
            normalizeEvidenceText(text.slice(place.start, place.end), {
              foldArabicMarks,
            })
          ).toBe(normalized);
          expect(place.start).toBeLessThanOrEqual(from + quote.length);
        }
      }
    }
    expect(checked).toBeGreaterThan(3_000);
  });
});

describe("affirmation et négation de la valeur citée", () => {
  it("refuse « accréditation suspendue » et « expired »", () => {
    expect(
      evidenceAffirmsClaims("Accréditation suspendue depuis 2022", [
        "accréditation",
      ])
    ).toBe(false);
    expect(evidenceAffirmsClaims("ACLS expired in 2021", ["ACLS"])).toBe(false);
    expect(
      evidenceAffirmsClaims("Certification ACLS : expirée", ["ACLS"])
    ).toBe(false);
    expect(
      evidenceAffirmsClaims("Accréditation JCI obtenue en 2021", [
        "accréditation",
      ])
    ).toBe(true);
    expect(evidenceAffirmsClaims("Certification ACLS valide", ["ACLS"])).toBe(
      true
    );
  });

  it("lit une négation arabe écrite avec ses harakat seulement avec foldArabicMarks", () => {
    const vocalized = "لَا يوجد ترخيص مزاولة";
    expect(evidenceAffirmsClaims("لا يوجد ترخيص مزاولة", ["ترخيص"])).toBe(
      false
    );
    // Without folding, « لَا » is not read as « لا »: the robot always folds.
    expect(evidenceAffirmsClaims(vocalized, ["ترخيص"])).toBe(true);
    expect(
      evidenceAffirmsClaims(vocalized, ["ترخيص"], { foldArabicMarks: true })
    ).toBe(false);
    expect(
      evidenceAffirmsClaims("منظمة غَيْر حكومية: ترخيص ساري", ["ترخيص"], {
        foldArabicMarks: true,
      })
    ).toBe(true);
  });

  it("garde les segments qui contiennent et affirment la valeur", () => {
    expect(
      evidenceSegmentsContainingClaims(
        "Cardiologie à Lyon. Pas de cardiologie interventionnelle ; urgences.",
        ["cardiologie"]
      )
    ).toEqual(["Cardiologie à Lyon."]);
    expect(
      evidenceSegmentsContainingClaims(
        "لَا يوجد ترخيص. ترخيص ساري",
        ["ترخيص"],
        false,
        false,
        { foldArabicMarks: true }
      )
    ).toEqual(["ترخيص ساري"]);
  });

  it("le site garde ses noms : escapeCvPageMarkers et verifyCvEvidence sont ceux du module partagé", () => {
    expect(escapeCvPageMarkers).toBe(escapePageMarkers);
    expect(
      verifyCvEvidence(
        "Certification ACLS",
        "page 1",
        "[PAGE 1]\nCertification ACLS"
      )
    ).toBe(
      verifyQuote(
        "Certification ACLS",
        "page 1",
        "[PAGE 1]\nCertification ACLS"
      )
    );
  });
});
