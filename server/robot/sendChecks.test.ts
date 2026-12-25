import { describe, expect, it } from "vitest";
import {
  hasForbiddenLink,
  isRefusedFooterText,
  isRefusedRightsContactEmail,
  MESSAGE_MAX_WORDS,
  SEND_CHECK_CODES,
  SEND_CHECK_LABELS,
  sendChecks,
  type SendCheckCode,
  type SendCheckInput,
} from "../../shared/prospection/sendChecks";
import { SEQUENCER_UNSUBSCRIBE_PLACEHOLDER } from "../../shared/prospection/outgoingMessage";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * Les contrôles du contenu d'un message (design § 6.2, § 7.7 ; EX-M9-03,
 * EX-M9-04, ENF-12) : chaque code de refus, un à un, sur un message
 * correct par ailleurs ; le jeton de désinscription du séquenceur, ajouté
 * par le pied, est le seul lien permis.
 */

const FOOTER = {
  senderSignature: "L'équipe de recrutement\nHippocampus Consulting",
  rightsContactEmail: "droits@agence-exemple.fr",
  sourceLabel: "Annuaire officiel des établissements",
};

function input(overrides: Partial<SendCheckInput> = {}): SendCheckInput {
  return {
    subject: "Renfort médical pour votre service",
    body: "Bonjour,\n\nVotre établissement recherche un néphrologue. Nous accompagnons des médecins qualifiés.\n\nBien cordialement,",
    language: "fr",
    evidence: [],
    footer: FOOTER,
    ...overrides,
  };
}

const codesOf = (overrides: Partial<SendCheckInput>) =>
  sendChecks(input(overrides)).codes;

describe("contrôles du contenu d'un message (sendChecks)", () => {
  it("accepte un message correct et rend le texte qui part, pied compris", () => {
    const result = sendChecks(input());
    expect(result).toMatchObject({ ok: true, codes: [] });
    expect(result.outgoing?.text).toContain(SEQUENCER_UNSUBSCRIBE_PLACEHOLDER);
    expect(result.outgoing?.text.startsWith(input().body)).toBe(true);
  });

  const cases: Array<[SendCheckCode, Partial<SendCheckInput>]> = [
    ["language_invalid", { language: "de" }],
    ["subject_missing", { subject: "   " }],
    ["subject_too_long", { subject: "Objet ".repeat(30) }],
    ["subject_line_break", { subject: "Objet\nBcc: autre" }],
    ["subject_line_break", { subject: "Objet\u2028Bcc: autre" }],
    ["subject_line_break", { subject: "Objet\u0085Bcc: autre" }],
    ["body_missing", { body: " \n " }],
    ["body_too_long", { body: "a".repeat(4001) }],
    [
      "too_many_words",
      {
        body: Array.from({ length: MESSAGE_MAX_WORDS + 1 }, () => "mot").join(
          " "
        ),
      },
    ],
    ["control_character", { body: "Bonjour\u202Etexte caché" }],
    ["control_character", { subject: "Objet\u200B" }],
    // Étiquettes, séparateur mongol, remplissage hangûl, ancre d'annotation,
    // marque de lettre arabe, séparateur de paragraphe : invisibles aussi.
    ["control_character", { body: "Bonjour pat\u{E0020}ients" }],
    ["control_character", { body: "Bonjour pat\u180Eients" }],
    ["control_character", { body: "Bonjour pat\u3164ients" }],
    ["control_character", { body: "Bonjour pat\u115Fients" }],
    ["control_character", { body: "Bonjour pat\uFFF9ients" }],
    ["control_character", { body: "Bonjour \u061C texte" }],
    ["control_character", { body: "Bonjour\u2029texte" }],
    ["html_markup", { body: 'Bonjour <img src="pixel">' }],
    ["html_markup", { body: "Bonjour <b>vous</b>" }],
    ["template_marker", { body: "Bonjour {{prenom}}" }],
    ["template_marker", { body: "Bonjour *|FNAME|*" }],
    [
      "template_marker",
      { body: `Désinscription : ${SEQUENCER_UNSUBSCRIBE_PLACEHOLDER}` },
    ],
    ["link_forbidden", { body: "Voir https://exemple.fr/page" }],
    // Une adresse e-mail du texte est cliquable comme un lien mailto:.
    ["link_forbidden", { body: "Écrivez à rdv@cabinet-exemple.fr" }],
    ["forbidden_term", { body: "Résultat garanti pour vos services." }],
    ["forbidden_term", { body: "Nos PATIENTS sont satisfaits." }],
    ["forbidden_term", { body: "Un cadeau vous attend." }],
    ["forbidden_term", { body: "Tarif préférentiel : 900 €." }],
    [
      "forbidden_term",
      { body: "A guaranteed result, free of charge.", language: "en" },
    ],
    ["forbidden_term", { subject: "Invitation à notre soirée" }],
    // Un р et un а cyrilliques, un ο grec : lus comme les lettres latines.
    ["forbidden_term", { body: "Bonjour \u0440\u0430tients" }],
    ["forbidden_term", { body: "Un pr\u03bfmotion." }],
    // Un е cyrillique dans un mot latin : alphabets mêlés.
    ["mixed_script", { body: "Bonjour m\u0435decin" }],
    // Un caractère invisible au milieu du mot ne le cache pas.
    ["forbidden_term", { body: "Bonjour pat\u{E0020}ients" }],
    ["number_without_evidence", { body: "Vos 120 lits méritent du renfort." }],
    // Chiffres pleine chasse, arabes-indiens, en exposant : des nombres aussi.
    ["number_without_evidence", { body: "Nous avons \uFF13\uFF10 ans." }],
    ["number_without_evidence", { body: "Nous avons \u0663\u0660 ans." }],
    ["number_without_evidence", { body: "Un service de 2\u00B2 lits." }],
    [
      "evidence_not_confirmed",
      { evidence: [{ status: "extracted", value: "Néphrologie" }] },
    ],
    [
      "evidence_not_confirmed",
      { evidence: [{ status: "outdated", value: "x" }] },
    ],
    ["signature_missing", { footer: { ...FOOTER, senderSignature: " " } }],
    [
      "rights_contact_missing",
      { footer: { ...FOOTER, rightsContactEmail: null } },
    ],
    ["source_missing", { footer: { ...FOOTER, sourceLabel: null } }],
    // Les parties réglées du pied partent avec le texte : mêmes contrôles.
    [
      "footer_content",
      { footer: { ...FOOTER, senderSignature: "{{firstName}}" } },
    ],
    [
      "footer_content",
      {
        footer: {
          ...FOOTER,
          senderSignature: "{% if x %}Équipe{% endif %}",
        },
      },
    ],
    [
      "footer_content",
      {
        footer: {
          ...FOOTER,
          senderSignature: "Consultation gratuite, patients garantis",
        },
      },
    ],
    [
      "footer_content",
      { footer: { ...FOOTER, senderSignature: "<b>Équipe</b>" } },
    ],
    [
      "footer_content",
      { footer: { ...FOOTER, senderSignature: "Équipe\u202Egratuit" } },
    ],
    ["footer_content", { footer: { ...FOOTER, sourceLabel: "{{lastName}}" } }],
    [
      "footer_content",
      {
        footer: {
          ...FOOTER,
          rightsContactEmail: "droits{{firstname}}@agence-exemple.fr",
        },
      },
    ],
    [
      "footer_content",
      { footer: { ...FOOTER, sourceLabel: "annuaire des patients" } },
    ],
  ];

  it.each(cases)("refuse : %s", (code, overrides) => {
    const result = sendChecks(input(overrides));
    expect(result.ok).toBe(false);
    expect(result.codes).toContain(code);
  });

  it("couvre chaque code, et chaque code a son libellé français", () => {
    expect([...new Set(cases.map(([code]) => code))].sort()).toEqual(
      [...SEND_CHECK_CODES].sort()
    );
    expect(Object.keys(SEND_CHECK_LABELS).sort()).toEqual(
      [...SEND_CHECK_CODES].sort()
    );
    for (const label of Object.values(SEND_CHECK_LABELS)) {
      expect(label).toMatch(/^[A-ZÀ-Ý]/);
      expect(label).not.toContain("@");
    }
  });

  it("rend tous les écarts à la fois, dans l'ordre des codes", () => {
    expect(
      codesOf({
        subject: "",
        body: "Visitez www.exemple.fr, c'est gratuit",
        footer: { ...FOOTER, sourceLabel: "" },
      })
    ).toEqual([
      "subject_missing",
      "link_forbidden",
      "forbidden_term",
      "source_missing",
    ]);
  });

  it("le jeton de désinscription du séquenceur est le seul lien permis", () => {
    // Le texte qui part : le pied porte le jeton et l'adresse des droits, sans lien.
    const { outgoing } = sendChecks(input());
    const sent = `${outgoing!.subject}\n${outgoing!.text}`;
    expect(hasForbiddenLink(sent, [FOOTER.rightsContactEmail])).toBe(false);
    // Sans l'adresse des droits permise, celle du pied serait un lien.
    expect(hasForbiddenLink(sent)).toBe(true);
    expect(
      hasForbiddenLink(`Se désinscrire : ${SEQUENCER_UNSUBSCRIBE_PLACEHOLDER}`)
    ).toBe(false);
    // Une adresse e-mail est un lien (mailto:), sauf l'adresse des droits que le pied écrit.
    expect(hasForbiddenLink("Écrivez à contact@clinique-exemple.fr.")).toBe(
      true
    );
    expect(
      hasForbiddenLink("Écrivez à contact@clinique-exemple.fr.", [
        "contact@clinique-exemple.fr",
      ])
    ).toBe(false);
    for (const text of [
      "https://exemple.fr",
      "http://exemple.fr/page?x=1",
      "Rendez-vous sur www.exemple.fr",
      "Notre site : clinique-exemple.fr",
      "Voir exemple.co.uk/page",
      "mailto:contact@exemple.fr",
      "tel:+33100000000",
      "ftp://serveur.exemple.fr",
      `${SEQUENCER_UNSUBSCRIBE_PLACEHOLDER} puis https://ailleurs.fr`,
      "{{unsubscribe_url}}.exemple.fr",
      // Un domaine collé à une adresse reste un lien : l'adresse s'arrête au
      // premier caractère qu'un domaine ne porte pas.
      "Écrivez à a@b.fr,evil.com aujourd'hui",
      "a@b.fr:evil.com",
      'a@b.fr"evil.com',
      "a@b.fr]evil.com",
      "a@b.fr|evil.com",
      "a@b.fr;evil.com",
      "a@b.fr\u2026evil.com",
      // Une adresse sur un autre domaine que celle permise.
      "Écrivez à a@b.fr.evil.com aujourd'hui",
      "Écrivez à a@b.frevil.com/x",
      "a@b.fr_evil.com",
      // Un domaine collé à un tiret, un point ou un souligné.
      "Retrouvez-nous -clinique-exemple.fr cette semaine.",
      "Voir notre page .clinique-exemple.fr",
      "Voir notre page _clinique-exemple.fr",
      "Bonjour clinique-exemple.fr_ et la suite",
      // Des points d'apparence (NFKC, point idéographique).
      "Équipe exemple\u2024fr",
      "Visitez exemple\u3002fr",
      "Visitez exemple\uFF0Efr",
      "Visitez exemple\uFF61fr",
    ])
      expect(
        hasForbiddenLink(text, ["a@b.fr", "contact@clinique-exemple.fr"]),
        text
      ).toBe(true);
    // « Hôtel: » n'est pas un lien tel: ; un mot accentué suivi de deux-points non plus.
    for (const text of [
      "Votre Hôtel:Dieu recrute-t-il ?",
      "Hôtel: recrutement",
      "Château:ok",
    ])
      expect(hasForbiddenLink(text), text).toBe(false);
    expect(codesOf({ subject: "Hôtel: recrutement" })).toEqual([]);
    expect(isRefusedFooterText("Annuaire Hôtel:santé")).toBe(false);
    // Les mentions légales du pied (R.C.S., siège) ne sont pas des liens.
    expect(hasForbiddenLink("999 R.C.S. Paris, 6 rue de Paris, France.")).toBe(
      false
    );
    // Une signature réglée avec un site est refusée comme un lien du texte.
    expect(
      codesOf({
        footer: { ...FOOTER, senderSignature: "L'équipe — www.agence.fr" },
      })
    ).toEqual(["link_forbidden"]);
  });

  it("un nombre cité doit figurer, à la même valeur, dans un fait confirmé du message", () => {
    const fact = (value: string) => [{ status: "confirmed", value }];
    // Les chiffres ne suffisent pas : la valeur compte (partie entière et décimales).
    expect(
      codesOf({
        body: "Un bilan à 19,90 pour votre équipe.",
        evidence: fact("Fondé en 1990"),
      })
    ).toEqual(["number_without_evidence"]);
    expect(
      codesOf({ body: "Note 3,5 sur 5.", evidence: fact("35 et 5") })
    ).toEqual(["number_without_evidence"]);
    expect(
      codesOf({ body: "Vos 120,0 lits.", evidence: fact("1 200 lits") })
    ).toEqual(["number_without_evidence"]);
    expect(
      codesOf({ body: "Note 3,5 sur 5.", evidence: fact("Note de 3.50 sur 5") })
    ).toEqual([]);
    expect(
      codesOf({ body: "Fondé en 1990.", evidence: fact("Fondé en 1 990") })
    ).toEqual([]);
  });

  it("un nombre cité doit figurer dans un fait confirmé du message", () => {
    expect(
      codesOf({
        body: "Vos 1 200 lits et votre accréditation de 2024 méritent du renfort.",
        evidence: [
          { status: "confirmed", value: "1200 lits" },
          {
            status: "confirmed",
            value: "Accréditée",
            excerpt: "certification obtenue en 2024",
          },
        ],
      })
    ).toEqual([]);
    expect(
      codesOf({
        body: "Vos 1 200 lits méritent du renfort.",
        evidence: [{ status: "rejected", value: "1200 lits" }],
      })
    ).toEqual(["number_without_evidence", "evidence_not_confirmed"]);
  });

  it("refuse, à la saisie, une signature ou un libellé de source qui ne peut pas partir", () => {
    for (const text of [
      "{{firstName}}",
      "Consultation gratuite",
      "<b>Équipe</b>",
      "Équipe\u200B",
      "L'équipe — www.agence.fr",
      "annuaire.sante.fr",
    ])
      expect(isRefusedFooterText(text), text).toBe(true);
    for (const text of [
      "L'équipe de recrutement médical",
      "L'équipe de recrutement\nHippocampus Consulting",
      "Annuaire officiel des établissements",
    ])
      expect(isRefusedFooterText(text), text).toBe(false);
  });

  it("lit les termes interdits sans accents ni casse, en mots entiers ou en début de mot", () => {
    expect(codesOf({ body: "Une RÉDUCTION exceptionnelle." })).toEqual([
      "forbidden_term",
    ]);
    // Les formes courantes : flexions, pluriels, synonymes, codes de devise.
    for (const word of [
      "garantit",
      "garantissent",
      "patientèle",
      "réductions",
      "remises",
      "promotions",
      "promo",
      "tarifaire",
      "tarification",
      "rabais",
      "invités",
      "inviter",
      "guaranteeing",
      "discounts",
      "free",
      "complimentary",
      "EUR",
      "USD",
      "CHF",
      "GBP",
    ])
      expect(
        codesOf({ body: `Notre offre ${word} pour votre équipe.` }),
        word
      ).toEqual(["forbidden_term"]);
    for (const body of [
      "We offer a free assessment.",
      "A complimentary review.",
    ])
      expect(codesOf({ body, language: "en" }), body).toEqual([
        "forbidden_term",
      ]);
    // Des mots voisins qui ne sont pas interdits.
    for (const body of [
      "Merci de votre patience.",
      "Notre offre pour votre équipe.",
      "Des médecins de toute l'Europe.",
      "Un indice prixmétrique.",
    ])
      expect(codesOf({ body }), body).toEqual([]);
  });

  it("lit les lettres d'autres alphabets qui imitent une lettre latine, et refuse les mots qui mêlent les alphabets", () => {
    for (const body of [
      // Petites capitales latines, ɴ compris.
      "Nos \u1d18\u1d00\u1d1b\u026a\u1d07\u0274\u1d1b\ua731.",
      // ɡ latin.
      "Un r\u00e9sultat \u0261aranti.",
      // Un signe de multiplication pour le x.
      "Notre pri\u00d7 d'ami.",
    ])
      expect(codesOf({ body }), body).toEqual(["forbidden_term"]);
    for (const body of [
      // օ et ո arméniens, Ꮲ cherokee, ꓑ lisu.
      "Une prom\u0585tion.",
      "Nos pati\u0435\u0578ts.",
      "Nos \u13e2atients.",
      "Nos \ua4d1atients.",
      // ϲ grec, que la forme NFKD change en ς.
      "Un \u03f2adeau.",
    ])
      expect(codesOf({ body }), body).toEqual([
        "forbidden_term",
        "mixed_script",
      ]);
    // Un mot entier dans un autre alphabet n'est pas « mêlé ».
    expect(
      codesOf({
        body: "Bonjour, \u0417\u0434\u0440\u0430\u0432\u0441\u0442\u0432\u0443\u0439\u0442\u0435.",
      })
    ).toEqual([]);
  });

  it("l'adresse des droits ne porte qu'une partie locale simple", () => {
    for (const email of [
      "droits{{firstname}}@cabinet-exemple.fr",
      "{%if%}@cabinet-exemple.fr",
      "droits${x}@cabinet-exemple.fr",
      "droits*|fname|*@cabinet-exemple.fr",
    ]) {
      expect(isRefusedRightsContactEmail(email), email).toBe(true);
      expect(
        codesOf({ footer: { ...FOOTER, rightsContactEmail: email } }),
        email
      ).toContain("footer_content");
    }
    expect(
      isRefusedRightsContactEmail("droits.rh+prospection@cabinet-exemple.fr")
    ).toBe(false);
    expect(
      codesOf({
        footer: {
          ...FOOTER,
          rightsContactEmail: "droits.rh+prospection@cabinet-exemple.fr",
        },
      })
    ).toEqual([]);
  });
});
