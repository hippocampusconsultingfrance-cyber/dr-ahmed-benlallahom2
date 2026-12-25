import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HIPPOCAMPUS_LEGAL } from "../../shared/legalIdentity";
import {
  buildOutgoingMessage,
  FOOTER_LEGAL_FIELDS,
  footerProblems,
  PROSPECTION_FOOTER_VERSION,
  prospectionFooter,
  SEQUENCER_UNSUBSCRIBE_PLACEHOLDER,
} from "../../shared/prospection/outgoingMessage";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * Le pied ajouté par le code à chaque message (CONF-05, EX-M8-05, design
 * § 7.7) : émetteur et mentions légales, caractère commercial, source de
 * l'adresse, droit d'opposition, adresse des droits. Il ne lit que cinq
 * champs publics de l'identité légale, jamais le dirigeant ni l'adresse de
 * contact du site ; l'empreinte de ces cinq champs est épinglée par
 * version : les changer impose une nouvelle PROSPECTION_FOOTER_VERSION.
 */

const SETTINGS = {
  senderSignature: "L'équipe de recrutement médical",
  rightsContactEmail: "droits@agence-exemple.fr",
  sourceLabel: "Annuaire public des établissements de santé",
};

/** L'empreinte des cinq champs lus, par version du pied. */
const PINNED_LEGAL_FIELDS_SHA256: Record<string, string> = {
  "pied-v1": "5b1d4ba2c2cff7ee709d200abb008f61265a337b49a5aa240be1098a1ad3d217",
};

describe("pied des messages de prospection", () => {
  it.each(["fr", "en"] as const)("porte chaque mention (%s)", language => {
    const footer = prospectionFooter(language, SETTINGS)!;
    for (const value of [
      HIPPOCAMPUS_LEGAL.name,
      HIPPOCAMPUS_LEGAL.legalForm,
      HIPPOCAMPUS_LEGAL.capital,
      HIPPOCAMPUS_LEGAL.rcs,
      HIPPOCAMPUS_LEGAL.registeredOffice,
      SETTINGS.senderSignature,
      SETTINGS.sourceLabel,
      SETTINGS.rightsContactEmail,
      SEQUENCER_UNSUBSCRIBE_PLACEHOLDER,
    ])
      expect(footer, value).toContain(value);
    if (language === "fr") {
      expect(footer).toMatch(/prospection commerciale/);
      expect(footer).toMatch(/Source de votre adresse professionnelle/);
      expect(footer).toMatch(/Droit d'opposition/);
      expect(footer).toMatch(/répondez simplement à celui-ci/);
      expect(footer).toMatch(/au capital de/);
      expect(footer).toMatch(/siège social/);
    } else {
      expect(footer).toMatch(/Commercial prospecting/);
      expect(footer).toMatch(/Source of your professional address/);
      expect(footer).toMatch(/Right to object/);
      expect(footer).toMatch(/reply to this one/);
    }
  });

  it("ne contient jamais le dirigeant ni l'adresse de contact du site", () => {
    for (const language of ["fr", "en"] as const) {
      const footer = prospectionFooter(language, SETTINGS)!;
      expect(footer).not.toContain(HIPPOCAMPUS_LEGAL.director);
      expect(footer).not.toContain(HIPPOCAMPUS_LEGAL.contactEmail);
    }
    expect(Object.keys(FOOTER_LEGAL_FIELDS).sort()).toEqual(
      ["capital", "legalForm", "name", "rcs", "registeredOffice"].sort()
    );
    // Le module ne lit ces deux champs nulle part, même pas par leur nom.
    const source = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../shared/prospection/outgoingMessage.ts"
      ),
      "utf8"
    );
    expect(source).not.toMatch(/\bdirector\b|\bcontactEmail\b/);
  });

  it("épingle les cinq champs lus : les changer impose une nouvelle version du pied", () => {
    const digest = createHash("sha256")
      .update(JSON.stringify(FOOTER_LEGAL_FIELDS))
      .digest("hex");
    expect(
      PINNED_LEGAL_FIELDS_SHA256[PROSPECTION_FOOTER_VERSION],
      `Mentions légales changées : passer PROSPECTION_FOOTER_VERSION à une nouvelle valeur et épingler ${digest}`
    ).toBe(digest);
    expect(PROSPECTION_FOOTER_VERSION).toMatch(/^[a-z0-9-]{1,20}$/);
  });

  it("refuse d'écrire un pied incomplet", () => {
    expect(
      footerProblems({
        senderSignature: " ",
        rightsContactEmail: null,
        sourceLabel: "",
      })
    ).toEqual([
      "signature_missing",
      "rights_contact_missing",
      "source_missing",
    ]);
    expect(
      buildOutgoingMessage({
        subject: "Objet",
        body: "Texte",
        language: "fr",
        ...SETTINGS,
        sourceLabel: null,
      })
    ).toBeNull();
  });

  it("assemble le message : objet, texte approuvé, ligne vide, pied et version", () => {
    const message = buildOutgoingMessage({
      subject: "  Renfort médical  ",
      body: "Bonjour,\n\nTexte approuvé.\n\n",
      language: "fr",
      ...SETTINGS,
    })!;
    expect(message.subject).toBe("Renfort médical");
    expect(message.footerVersion).toBe(PROSPECTION_FOOTER_VERSION);
    expect(message.text).toBe(
      `Bonjour,\n\nTexte approuvé.\n\n${prospectionFooter("fr", SETTINGS)}`
    );
    expect(message.text).toMatch(/\n-- \n/);
    // Texte brut : aucune balise.
    expect(message.text).not.toMatch(/<[a-z]/i);
  });
});
