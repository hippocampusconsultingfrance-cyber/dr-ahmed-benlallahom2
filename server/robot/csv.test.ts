import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectedAtOf,
  contactKindOf,
  CONTACTS_CSV_SPEC,
  dataFileRefusal,
  establishmentTypeOf,
  ESTABLISHMENTS_CSV_SPEC,
  httpUrlOf,
  isForbiddenSourceName,
  isSocialNetworkUrl,
  OPPOSITIONS_CSV_SPEC,
  parseCsv,
  readCsv,
  sourceCellMatches,
} from "../../shared/prospection/csv";
import { IMPORT_CSV_MAX_BYTES } from "../../shared/prospection/constants";
import {
  IMPORT_REFUSAL_LABELS,
  importRefusalLabel,
} from "../../shared/prospection/labels";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * Les fichiers d'établissements et de contacts (design § 7.4) : en-têtes
 * français reconnus, colonne « source » obligatoire, refus du fichier
 * entier (source inconnue, non vérifiée, nom évoquant des candidats) et
 * lecture des cellules (type d'établissement, nature du contact, date de
 * collecte). Les libellés français couvrent chaque code de refus.
 */

const FIXTURES = path.resolve(
  import.meta.dirname,
  "../testing/fixtures/robot/csv"
);
/** Un fichier de test ; les dates de collecte y sont posées par le test (« {{recent}} », « {{old}} »). */
const fixture = (name: string) =>
  readFileSync(path.join(FIXTURES, name), "utf8")
    .replaceAll("{{recent}}", "2026-12-20")
    .replaceAll("{{old}}", "2026-10-01");
const SOURCE = {
  name: "Liste officielle de test",
  reference: "SRC-AAAAAAAAAAAA",
  termsOk: true,
};

describe("fichiers d'établissements et de contacts", () => {
  it("lit les en-têtes français et garde chaque ligne avec sa source", () => {
    const establishments = readCsv(
      fixture("establishments.csv"),
      ESTABLISHMENTS_CSV_SPEC
    );
    expect(establishments.ok).toBe(true);
    if (!establishments.ok) return;
    expect(establishments.rows[0]?.cells).toMatchObject({
      source: "Liste officielle de test",
      name: "Clinique des Tests",
      type: "clinique",
      jurisdiction: "FR",
      city: "Lyon",
      domain: "clinique-tests.fr",
    });
    const contacts = readCsv(fixture("contacts.csv"), CONTACTS_CSV_SPEC);
    expect(contacts.ok).toBe(true);
    if (!contacts.ok) return;
    expect(contacts.rows[0]?.cells).toMatchObject({
      establishment: "clinique-tests.fr",
      kind: "personne",
      email: "direction@clinique-tests.fr",
      firstName: "Alex",
      collectedAt: "2026-12-20",
    });
    // Une cellule vide est une valeur absente : la date de collecte manquante se voit.
    expect(contacts.rows[3]?.cells.collectedAt).toBeUndefined();
  });

  it("refuse un fichier sans colonne source, d'une source inconnue, non vérifiée ou évoquant des candidats", () => {
    expect(
      dataFileRefusal(fixture("no-source-column.csv"), "contacts", SOURCE)
    ).toBe("csv_header_missing:source");
    expect(
      dataFileRefusal(fixture("establishments.csv"), "establishments", null)
    ).toBe("source_unknown");
    expect(
      dataFileRefusal(fixture("establishments.csv"), "establishments", {
        ...SOURCE,
        termsOk: false,
      })
    ).toBe("source_terms_not_ok");
    for (const name of [
      "Fichier CV",
      "candidats 2026",
      "Export LinkedIn",
      "Recrutement",
    ])
      expect(
        dataFileRefusal(fixture("establishments.csv"), "establishments", {
          ...SOURCE,
          name,
        })
      ).toBe("source_name_forbidden");
    // Un nom interdit dans une cellule source refuse le fichier entier, même d'une source vérifiée.
    expect(
      dataFileRefusal(
        fixture("forbidden-source-cell.csv"),
        "establishments",
        SOURCE
      )
    ).toBe("source_name_forbidden");
    expect(
      dataFileRefusal(fixture("establishments.csv"), "establishments", SOURCE)
    ).toBeNull();
    expect(
      dataFileRefusal(fixture("contacts.csv"), "contacts", SOURCE)
    ).toBeNull();
  });

  it("reconnaît un nom de source interdit sans refuser un mot qui le contient", () => {
    expect(isForbiddenSourceName("CV-thèque")).toBe(true);
    expect(isForbiddenSourceName("Candidates list")).toBe(true);
    expect(isForbiddenSourceName("Liste CVS des pharmacies")).toBe(true);
    expect(isForbiddenSourceName("Annuaire des cliniques")).toBe(false);
    expect(isForbiddenSourceName("Liste officielle de test")).toBe(false);
  });

  it("refuse aussi les variantes d'un nom interdit (radical, accents, pleine chasse, LinkedIn en deux mots)", () => {
    for (const name of [
      "CVthèque",
      "CVtheque santé",
      "Candidatures spontanées",
      "candidats_2026",
      "Recruteurs du Golfe",
      "Recrutement santé",
      "Linked In export",
      "Linked-In",
      "ＣＶ médecins",
      "Ｌｉｎｋｅｄｉｎ",
      "Profils Viadeo",
    ])
      expect(isForbiddenSourceName(name), name).toBe(true);
    for (const name of [
      "Annuaire des cliniques",
      "Liste officielle de test",
      "Arcvision",
      "Ordre des médecins",
    ])
      expect(isForbiddenSourceName(name), name).toBe(false);
  });

  it("refuse un nom interdit coupé par un caractère invisible, collé à un autre mot ou écrit avec des points", () => {
    for (const name of [
      "C\u200BV santé",
      "C\u00ADV santé",
      "Cand\u200Bidats",
      "Recru\u200Btement",
      "Linked\u2060In",
      "BaseCV",
      "MonCVthèque",
      "Export CV2026",
      "C.V. thèque",
      "c v médecins",
    ])
      expect(isForbiddenSourceName(name), name).toBe(true);
    for (const name of ["Arcvision", "Clinique Victor", "Centre de Vichy"])
      expect(isForbiddenSourceName(name), name).toBe(false);
  });

  it("refuse un fichier dont la source a un libellé public interdit", () => {
    expect(
      dataFileRefusal(fixture("establishments.csv"), "establishments", {
        ...SOURCE,
        publicLabel: "Base de CV",
      })
    ).toBe("source_name_forbidden");
    expect(
      dataFileRefusal(fixture("establishments.csv"), "establishments", {
        ...SOURCE,
        publicLabel: "Annuaire public",
      })
    ).toBeNull();
  });

  it("reconnaît un lien vers un réseau social ou un site de profils", () => {
    expect(isSocialNetworkUrl("https://www.linkedin.com/in/x")).toBe(true);
    expect(isSocialNetworkUrl("https://fr.linkedin.com/company/y")).toBe(true);
    expect(isSocialNetworkUrl("https://LINKEDIN.COM./in/x")).toBe(true);
    expect(isSocialNetworkUrl("https://lnkd.in/abc")).toBe(true);
    expect(isSocialNetworkUrl("https://www.viadeo.com/p/z")).toBe(true);
    expect(isSocialNetworkUrl("https://notlinkedin.com/x")).toBe(false);
    expect(isSocialNetworkUrl("https://clinique-tests.fr/equipe")).toBe(false);
    expect(isSocialNetworkUrl("pas une adresse")).toBe(false);
    expect(isSocialNetworkUrl(undefined)).toBe(false);
  });

  it("lit un lien écrit sans protocole, comme un tableur l'écrit souvent", () => {
    for (const value of [
      "www.linkedin.com/in/jean",
      "linkedin.com/in/jean",
      "//fr.linkedin.com/in/x",
      " lnkd.in/abc ",
    ])
      expect(isSocialNetworkUrl(value), value).toBe(true);
    expect(httpUrlOf("www.clinique-tests.fr/equipe")?.href).toBe(
      "https://www.clinique-tests.fr/equipe"
    );
    expect(httpUrlOf("http://clinique-tests.fr")?.href).toBe(
      "http://clinique-tests.fr/"
    );
    // Ni une page web ni rien : la ligne sera refusée, jamais gardée sans son lien.
    for (const value of [
      "N/A",
      "voir le site",
      "mailto:contact@clinique-tests.fr",
      "ftp://clinique-tests.fr",
      `https://clinique-tests.fr/${"é".repeat(700)}`,
    ])
      expect(httpUrlOf(value), value).toBeNull();
    expect(httpUrlOf(undefined)).toBeNull();
  });

  it("refuse un fichier de plus de 600 000 octets, même en moins de 600 000 caractères", () => {
    const header = "source;nom;type;pays;ville;domaine\n";
    const line = "Liste officielle de test;Clinique;clinique;FR;Lyon;c.fr\n";
    const pad = (target: number) => {
      let text = header;
      while (text.length + line.length <= target) text += line;
      return text + "x".repeat(target - text.length);
    };
    const exact = pad(IMPORT_CSV_MAX_BYTES);
    expect(new TextEncoder().encode(exact).length).toBe(IMPORT_CSV_MAX_BYTES);
    expect(readCsv(exact, ESTABLISHMENTS_CSV_SPEC).ok).toBe(true);
    const over = pad(IMPORT_CSV_MAX_BYTES + 1);
    for (const spec of [ESTABLISHMENTS_CSV_SPEC, CONTACTS_CSV_SPEC])
      expect(readCsv(over, spec)).toEqual({ ok: false, code: "csv_too_large" });
    expect(dataFileRefusal(over, "establishments", SOURCE)).toBe(
      "csv_too_large"
    );
    expect(dataFileRefusal(over, "contacts", SOURCE)).toBe("csv_too_large");
    // Des lettres accentuées comptent deux octets : 300 001 « é » font 600 002 octets.
    const accented = header + "é".repeat(300_001);
    expect(accented.length).toBeLessThan(IMPORT_CSV_MAX_BYTES);
    expect(readCsv(accented, CONTACTS_CSV_SPEC)).toEqual({
      ok: false,
      code: "csv_too_large",
    });
    expect(dataFileRefusal(accented, "contacts", SOURCE)).toBe("csv_too_large");
  });

  it("refuse en entier un fichier en Windows-1252 (« CSV » d'Excel sous Windows), lu comme le navigateur le lit ; accepte l'UTF-8 accentué, avec ou sans BOM", () => {
    // Les lettres accentuées de ces textes sont toutes dans Latin-1 : un octet chacune en Windows-1252.
    const windows1252 = (text: string) =>
      Uint8Array.from([...text].map(character => character.charCodeAt(0)));
    // Blob.text() et un TextDecoder non strict remplacent chaque octet invalide par U+FFFD.
    const asBrowserReadsIt = (text: string) =>
      new TextDecoder().decode(windows1252(text));
    const files = [
      [
        ESTABLISHMENTS_CSV_SPEC,
        "source;nom;type;pays;ville\nListe officielle de test;Hôpital privé Saint-André;clinique;FR;Orléans\n",
      ],
      [
        CONTACTS_CSV_SPEC,
        "source;établissement;email;prénom;nom\nListe officielle de test;c.fr;direction@c.fr;Françoise;Lefèvre\n",
      ],
      [
        OPPOSITIONS_CSV_SPEC,
        "adresse;motif\nhélène.dupont@clinique.fr;opposition\n",
      ],
    ] as const;
    for (const [spec, text] of files) {
      const read = asBrowserReadsIt(text);
      expect(read).toContain("\uFFFD");
      expect(readCsv(read, spec)).toEqual({ ok: false, code: "csv_not_utf8" });
      // Le même fichier enregistré en « CSV UTF-8 » (Excel ajoute un BOM) est lu.
      expect(readCsv(text, spec).ok).toBe(true);
      expect(readCsv(`\uFEFF${text}`, spec).ok).toBe(true);
    }
    expect(parseCsv("nom\nH\uFFFDpital")).toEqual({
      ok: false,
      code: "csv_not_utf8",
    });
    expect(
      dataFileRefusal(asBrowserReadsIt(files[0][1]), "establishments", SOURCE)
    ).toBe("csv_not_utf8");
    expect(importRefusalLabel("csv_not_utf8")).toBe(
      "Fichier qui n'est pas en UTF-8 (lettres accentuées illisibles) : enregistrez-le au format « CSV UTF-8 », puis déposez-le de nouveau"
    );
  });

  it("rapproche la cellule source du nom ou de la référence de la source du fichier", () => {
    expect(sourceCellMatches("Liste officielle de test", SOURCE)).toBe(true);
    expect(sourceCellMatches("  liste OFFICIELLE de test ", SOURCE)).toBe(true);
    expect(sourceCellMatches("SRC-AAAAAAAAAAAA", SOURCE)).toBe(true);
    expect(sourceCellMatches("Autre liste", SOURCE)).toBe(false);
    expect(sourceCellMatches(undefined, SOURCE)).toBe(false);
  });

  it("lit le type d'un établissement et refuse une personne physique", () => {
    expect(establishmentTypeOf("clinique")).toBe("clinic");
    expect(establishmentTypeOf("Centre de dialyse")).toBe("dialysis_center");
    expect(establishmentTypeOf("centre d'imagerie")).toBe("imaging_center");
    expect(establishmentTypeOf("university_hospital")).toBe(
      "university_hospital"
    );
    expect(establishmentTypeOf("médecin")).toBe("type_not_legal_entity");
    expect(establishmentTypeOf("Personne physique")).toBe(
      "type_not_legal_entity"
    );
    expect(establishmentTypeOf("boulangerie")).toBe("type_invalid");
    expect(establishmentTypeOf(undefined)).toBe("type_invalid");
  });

  it("lit la nature d'un contact (personne par défaut) et sa date de collecte", () => {
    expect(contactKindOf(undefined)).toBe("person");
    expect(contactKindOf("Personne")).toBe("person");
    expect(contactKindOf("générique")).toBe("generic_mailbox");
    expect(contactKindOf("Adresse générique")).toBe("generic_mailbox");
    expect(contactKindOf("robot")).toBeNull();
    expect(collectedAtOf("2026-12-20")?.toISOString()).toBe(
      "2026-12-20T00:00:00.000Z"
    );
    expect(collectedAtOf("20/12/2026")?.toISOString()).toBe(
      "2026-12-20T00:00:00.000Z"
    );
    expect(collectedAtOf("2026-02-30")).toBeNull();
    expect(collectedAtOf("hier")).toBeNull();
    expect(collectedAtOf(undefined)).toBeNull();
  });

  it("donne un libellé français à chaque code de refus d'un import de données", () => {
    const codes = [
      "source_mismatch",
      "name_missing",
      "type_not_legal_entity",
      "type_invalid",
      "jurisdiction_invalid",
      "domain_invalid",
      "domain_webmail",
      "domain_excluded",
      "duplicate_domain",
      "duplicate_establishment",
      "establishment_unknown",
      "email_missing",
      "email_invalid",
      "email_webmail",
      "kind_invalid",
      "generic_with_names",
      "collected_at_missing",
      "collected_at_invalid",
      "collected_at_future",
      "country_rule_missing",
      "country_not_active",
      "country_rule_not_current",
      "names_not_allowed",
      "contact_excluded",
      "too_many_contacts",
      "too_old_to_inform",
      "duplicate_contact",
      "source_unknown",
      "source_terms_not_ok",
      "source_name_forbidden",
      "source_url_forbidden",
      "source_url_invalid",
      "website_invalid",
      "import_quarantined",
      "import_cancelled",
      "csv_too_large",
      "csv_not_utf8",
      "csv_header_missing:source",
    ];
    for (const code of codes) {
      expect(Object.hasOwn(IMPORT_REFUSAL_LABELS, code), code).toBe(true);
      expect(importRefusalLabel(code)).not.toMatch(/@|Refus «/);
    }
    expect(importRefusalLabel("csv_header_missing:email")).toBe(
      "Colonne « email » manquante"
    );
  });
});
