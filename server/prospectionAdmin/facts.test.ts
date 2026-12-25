import { describe, expect, it } from "vitest";
import {
  CONTACT_EVIDENCE_FIELDS,
  EVIDENCE_FIELDS,
} from "../../shared/prospection/constants";
import { ESTABLISHMENT_FIELDS, maskedFact } from "./facts";

/**
 * L'aperçu d'un fait ne montre aucune adresse électronique (I6, I8) : un
 * « @ » écrit autrement (pleine chasse « ＠ », petite forme « ﹫ »), entouré
 * de blancs ou déguisé (« (at) », « [arobase] ») ne la laisse pas passer.
 */
describe("faits montrés au validateur", () => {
  const fact = (
    value: string,
    excerpt = value,
    field = "recruitment_need"
  ) => ({
    field,
    value,
    excerpt,
  });

  it("masque une adresse, son « @ » écrit sous n'importe quelle forme", () => {
    for (const at of ["@", "\uFF20", "\uFE6B"]) {
      const shown = maskedFact(
        fact(
          `rh${at}clinique.example`,
          `Candidatures : écrire à prenom.nom${at}clinique.example.`
        )
      );
      expect(shown.value).toBe("[adresse masquée]");
      expect(shown.excerpt).toBe("Candidatures : écrire à [adresse masquée].");
    }
  });

  it.each([
    ["entourée d'espaces", "prenom.nom @ clinique.example"],
    [
      "entourée d'espaces insécables",
      "prenom.nom\u00a0@\u00a0clinique.example",
    ],
    [
      "entourée d'espaces fines insécables",
      "prenom.nom\u202f@\u202fclinique.example",
    ],
    ["déguisée « (at) »", "prenom.nom (at) clinique.example"],
    ["déguisée « [at] »", "prenom.nom[at]clinique.example"],
    ["déguisée « [arobase] »", "prenom.nom [arobase] clinique (point) example"],
    ["déguisée « arobase »", "prenom.nom arobase clinique.example"],
  ])("masque une adresse %s", (_label, address) => {
    const shown = maskedFact(
      fact("anesthésiste", `Candidatures : écrire à ${address}.`)
    );
    expect(shown.excerpt).toBe("Candidatures : écrire à [adresse masquée].");
    expect(shown.value).toBe("anesthésiste");
  });

  it("laisse intact un texte sans adresse, et masque tout fait d'adresse de contact", () => {
    expect(maskedFact(fact("anesthésiste", "Poste d'anesthésiste"))).toEqual(
      fact("anesthésiste", "Poste d'anesthésiste")
    );
    expect(
      maskedFact(fact("x", "Écrire au contact", "contact_email"))
    ).toMatchObject({
      value: "[adresse masquée]",
      excerpt: "[adresse masquée]",
    });
  });

  it("les champs d'un établissement : tous les champs de preuve, sauf ceux d'une personne", () => {
    expect(ESTABLISHMENT_FIELDS).toEqual(
      EVIDENCE_FIELDS.filter(
        field => !(CONTACT_EVIDENCE_FIELDS as readonly string[]).includes(field)
      )
    );
    expect(ESTABLISHMENT_FIELDS).not.toContain("contact_email");
    expect(ESTABLISHMENT_FIELDS).toContain("website");
  });
});
