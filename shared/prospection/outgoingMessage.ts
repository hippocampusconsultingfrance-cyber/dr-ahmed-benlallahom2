import { HIPPOCAMPUS_LEGAL } from "../legalIdentity";
import type { MessageLanguage } from "./constants";

/**
 * Le message tel qu'il part chez le séquenceur (design § 7.7, CONF-05,
 * EX-M8-05, EX-M7-07) : l'objet et le texte approuvés, puis un pied ajouté
 * par le code, jamais par la personne qui rédige. Le pied donne l'émetteur
 * et ses mentions légales, le caractère commercial du message, la source de
 * l'adresse, le droit d'opposition présenté à part (réponse au message ou
 * lien de désinscription du séquenceur) et l'adresse professionnelle pour
 * exercer ses droits (prosp_settings.rights_contact_email).
 *
 * Des mentions légales, il ne lit que cinq champs publics de
 * shared/legalIdentity.ts : la raison sociale, la forme, le capital, le RCS
 * et le siège. Le nom du dirigeant et l'adresse de contact du site (une
 * messagerie publique, défaut D9) n'en font jamais partie.
 *
 * Toute retouche du pied ou de ces cinq champs change sa version
 * (PROSPECTION_FOOTER_VERSION, gardée avec chaque message) :
 * server/robot/outgoingMessage.test.ts épingle l'empreinte des cinq champs.
 */
export const PROSPECTION_FOOTER_VERSION = "pied-v1";

/**
 * La seule adresse de lien permise dans un message : le jeton que
 * l'adaptateur du séquenceur remplace par son propre lien de désinscription
 * en un clic. Aucun autre lien, ni vers le site ni ailleurs (décision 13).
 */
export const SEQUENCER_UNSUBSCRIBE_PLACEHOLDER = "{{unsubscribe_url}}";

/** Les cinq champs publics de l'identité légale que le pied lit, et eux seuls. */
const { name, legalForm, capital, rcs, registeredOffice } = HIPPOCAMPUS_LEGAL;
export const FOOTER_LEGAL_FIELDS = Object.freeze({
  name,
  legalForm,
  capital,
  rcs,
  registeredOffice,
});

/**
 * Les termes qu'un message ne contient jamais (EX-M9-03, CONF-20) :
 * promesse de résultat, référence à des patients, prix ou avantage,
 * cadeau ou invitation. Lus sans accents ni casse ; les deux listes valent
 * pour tout message. FORBIDDEN_TERMS se lit en mots entiers,
 * FORBIDDEN_STEMS en début de mot (« garanti » couvre garantit,
 * garantissent, garantie…), pour les familles de mots dont aucune forme
 * n'est permise.
 */
export const FORBIDDEN_TERMS: Readonly<
  Record<MessageLanguage, readonly string[]>
> = {
  fr: [
    "patient",
    "patiente",
    "patients",
    "patientes",
    "patientèle",
    "patientèles",
    "cadeau",
    "cadeaux",
    "offert",
    "offerte",
    "offerts",
    "offertes",
    "remise",
    "remises",
    "réduction",
    "réductions",
    "rabais",
    "promo",
    "promos",
    "promotion",
    "promotions",
    "promotionnel",
    "promotionnelle",
    "promotionnels",
    "promotionnelles",
    "prix",
    "euro",
    "euros",
    "eur",
    "chf",
    "€",
  ],
  en: [
    "patient",
    "patients",
    "gift",
    "gifts",
    "free",
    "complimentary",
    "promotion",
    "promotions",
    "promotional",
    "price",
    "prices",
    "priced",
    "pricing",
    "fee",
    "fees",
    "dollar",
    "dollars",
    "usd",
    "gbp",
    "$",
    "£",
  ],
};

/** Les débuts de mot qu'un message ne contient jamais, sous aucune forme (lus comme FORBIDDEN_TERMS). */
export const FORBIDDEN_STEMS: Readonly<
  Record<MessageLanguage, readonly string[]>
> = {
  fr: ["garanti", "gratuit", "invit", "tarif"],
  en: ["guarant", "discount", "invit"],
};

/** Ce que le pied lit des réglages du robot et de la source du contact. */
export type FooterSettings = {
  /** prosp_settings.sender_signature */
  senderSignature: string | null;
  /** prosp_settings.rights_contact_email, jamais une messagerie publique (control.setSettings). */
  rightsContactEmail: string | null;
  /** prosp_sources.public_label de la source du contact. */
  sourceLabel: string | null;
};

export type FooterProblem =
  | "signature_missing"
  | "rights_contact_missing"
  | "source_missing";

/** Ce qui manque pour écrire le pied. */
export function footerProblems(settings: FooterSettings): FooterProblem[] {
  const problems: FooterProblem[] = [];
  if (!settings.senderSignature?.trim()) problems.push("signature_missing");
  if (!settings.rightsContactEmail?.trim())
    problems.push("rights_contact_missing");
  if (!settings.sourceLabel?.trim()) problems.push("source_missing");
  return problems;
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** Le pied d'un message, dans sa langue ; null quand un réglage manque. */
export function prospectionFooter(
  language: MessageLanguage,
  settings: FooterSettings
): string | null {
  if (footerProblems(settings).length > 0) return null;
  const signature = settings
    .senderSignature!.split(/\r?\n/)
    .map(line => line.trimEnd())
    .join("\n")
    .trim();
  const rights = oneLine(settings.rightsContactEmail!);
  const source = oneLine(settings.sourceLabel!);
  const legal = FOOTER_LEGAL_FIELDS;
  const lines =
    language === "en"
      ? [
          `${legal.name}, ${legal.legalForm}, share capital ${legal.capital}, ${legal.rcs}, registered office: ${legal.registeredOffice}.`,
          "Commercial prospecting message sent to a professional.",
          `Source of your professional address: ${source}.`,
          `Right to object: to stop receiving messages, simply reply to this one or use this unsubscribe link: ${SEQUENCER_UNSUBSCRIBE_PLACEHOLDER}`,
          `Access, rectification, erasure and objection: write to ${rights}.`,
        ]
      : [
          `${legal.name}, ${legal.legalForm}, au capital de ${legal.capital}, ${legal.rcs}, siège social : ${legal.registeredOffice}.`,
          "Message de prospection commerciale adressé à un professionnel.",
          `Source de votre adresse professionnelle : ${source}.`,
          `Droit d'opposition : pour ne plus recevoir de message, répondez simplement à celui-ci ou utilisez ce lien de désinscription : ${SEQUENCER_UNSUBSCRIBE_PLACEHOLDER}`,
          `Accès, rectification, effacement et opposition : écrivez à ${rights}.`,
        ];
  return ["-- ", signature, "", ...lines].join("\n");
}

export type OutgoingMessage = {
  subject: string;
  /** Le texte approuvé, une ligne vide, puis le pied. */
  text: string;
  footerVersion: string;
};

/** Le message qui part : objet, texte suivi du pied ; null quand le pied ne peut pas s'écrire. */
export function buildOutgoingMessage(
  input: {
    subject: string;
    body: string;
    language: MessageLanguage;
  } & FooterSettings
): OutgoingMessage | null {
  const footer = prospectionFooter(input.language, input);
  if (footer === null) return null;
  return {
    subject: input.subject.trim(),
    text: `${input.body.trimEnd()}\n\n${footer}`,
    footerVersion: PROSPECTION_FOOTER_VERSION,
  };
}
