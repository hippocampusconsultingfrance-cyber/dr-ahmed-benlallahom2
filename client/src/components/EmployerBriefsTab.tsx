import { useEffect, useMemo, useState } from "react";
import {
  BriefcaseBusiness,
  CheckCircle2,
  ChevronRight,
  ClipboardList,
  Download,
  Loader2,
  Pencil,
  Plus,
  UsersRound,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import { RECRUITMENT_EXPORT_MAX_CANDIDATES } from "@shared/recruitmentExportLimits";
import {
  certificationExpiryDate,
  recruitmentFactLabelWith,
  type CertificationExpiryDate,
  type RecruitmentFact,
} from "@shared/recruitmentFactOrigins";
import {
  isMissionAssociationRefusalReason,
  isMissionConsentRefusalReason,
  isMissionEditRefusalReason,
  type MissionEditRefusalReason,
} from "@shared/recruitmentMissionRefusalReasons";
import { isDatabaseRefusalReason } from "@shared/databaseRefusalReasons";
import { PARIS_TIME_ZONE } from "@shared/parisTime";
import Candidate360Dialog from "./Candidate360Dialog";
import MissionFormDialog, {
  type MissionFormBrief,
  type MissionFormCopy,
} from "./MissionFormDialog";
import { getPositiveMatchBreakdown } from "./matchBreakdown";
import PublicContentSkeleton from "./PublicContentSkeleton";
import { AdminErrorState } from "./AdminStatePanel";
import { downloadRecruitmentCsv } from "./recruitmentCsvDownload";
import { useCvDownload } from "./useCvDownload";
import { useLanguage } from "@/contexts/LanguageContext";
import { localeDay, parisDay, todayInParis } from "@/lib/parisDay";

/** The earliest agreement date the server accepts (RGPD-03): the application or the mission, whichever came last. */
const earliestConsentDay = (
  ...dates: Array<Date | string | null | undefined>
) =>
  dates
    .filter(date => date)
    .map(date => parisDay(date!))
    .sort()
    .at(-1);

const briefCopy = {
  fr: {
    title: "Briefs Employeurs",
    missionNeeds: "besoin(s) de mission reçu(s)",
    statuses: {
      new: "Nouveau brief",
      reviewing: "Qualification en cours",
      shortlist_sent: "Shortlist envoyée",
      contract_signed: "Mission confirmée",
      closed: "Clôturée",
    },
    statusUpdated: "Statut du brief mis à jour",
    candidateAdded: "Candidat ajouté à la shortlist",
    exportDone: "profil(s) de shortlist exporté(s). L’export est journalisé.",
    loading: "Chargement des briefs employeurs",
    loadError: "Erreur de chargement",
    retry: "Réessayer",
    timelineUnknown: "Calendrier à préciser",
    viewProfiles: "Voir les profils",
    qualify: "Qualifier",
    noBrief: "Aucun brief Employeur à traiter.",
    shortlistAssisted: "Shortlist assistée",
    selectBrief:
      "Sélectionnez un brief pour consulter les correspondances basées sur la spécialité, la mobilité, les langues, l’expérience, la disponibilité et les certifications ; une certification ne compte qu’une fois confirmée par l’admin.",
    calculating: "Calcul des correspondances candidats",
    humanReview:
      "Les scores sont une aide à la revue humaine, pas une décision automatisée.",
    export: "Exporter la shortlist",
    exportLimit: `${RECRUITMENT_EXPORT_MAX_CANDIDATES} candidats au maximum par export : retirez des candidats de la shortlist pour l’exporter.`,
    availabilityUnknown: "Disponibilité à confirmer",
    noMatch: "Aucune correspondance professionnelle explicite détectée.",
    scoreDetail: "Détail du score de compatibilité",
    shortlisted: "Shortlisté",
    shortlist: "Shortlister",
    noCandidate: "Aucun candidat disponible pour le moment.",
    page: "Page",
    of: "sur",
    profiles: "profil(s) à examiner",
    previous: "Précédent",
    next: "Suivant",
    details: "Détails du brief",
    contact: "Contact",
    email: "Email",
    phone: "Téléphone",
    environment: "Environnement",
    requirements: "Certifications / exigences",
    languagesRequired: "Langues requises",
    minimumExperience: "Expérience minimale",
    availabilityNeeded: "Disponibilité souhaitée",
    description: "Description du poste",
    employerNotes: "Notes de l’employeur",
    receivedOn: "Reçu le",
    acknowledgedOn: "Qualifié le",
    shortlistSentOn: "Shortlist envoyée le",
    notProvided: "non précisé",
    years: "an(s)",
    confirmMission: "Mission confirmée",
    closeMission: "Clôturer",
    closeConfirm:
      "Clôturer cette mission ? Elle ne sera plus comptée parmi les missions actives.",
    reopen: "Rouvrir",
    removeFromShortlist: "Retirer de la shortlist",
    removed: "Retiré",
    candidateRemoved: "Candidat retiré de la shortlist",
    shareReminder:
      "Avant de transmettre la shortlist à l’établissement, informez chaque candidat et obtenez son accord pour ce destinataire et ce pays. L’export ne contient pas le score IA.",
    minimumMatch: "Compatibilité minimale",
    anyMatch: "Toutes",
    matchAtLeast: (score: number) => `${score} et plus`,
    shortlistFilter: "Présélection",
    shortlistAll: "Tous les candidats",
    shortlistOnly: "Déjà présélectionnés",
    shortlistNot: "Pas encore présélectionnés",
    ranking: (ranked: number, eligible: number) =>
      `Classement calculé sur ${ranked} des ${eligible} dossiers ouverts : les plus récents et ceux déjà associés à cette mission.`,
    noCandidateForFilters: "Aucun candidat ne correspond à ces filtres.",
    cv: "CV",
    cvOf: (name: string) => `CV de ${name}`,
    profile360: "Fiche 360°",
    profile360Of: (name: string) => `Fiche 360° de ${name}`,
    consentReceived: (date: string) =>
      `Accord du candidat reçu le ${date} pour cette mission.`,
    consentMissing:
      "Accord du candidat pour cette mission non noté : son profil ne sera pas exporté.",
    consentDate: "Date de l’accord",
    recordConsent: "Accord du candidat reçu",
    withdrawConsent: "Retirer l’accord",
    consentSaved: "Accord du candidat noté",
    consentWithdrawn: "Accord du candidat retiré",
    consented: (consented: number, shortlisted: number) =>
      `${consented} sur ${shortlisted} avec l’accord du candidat : seuls ceux-là sont exportés.`,
    noConsent:
      "Aucun accord de candidat noté : notez l’accord de chaque candidat présélectionné avant d’exporter.",
    excluded: (count: number) =>
      `${count} candidat(s) exclu(s) faute d’accord.`,
    consentRefusals: {
      consent_date_invalid: () => "Date de l’accord invalide.",
      consent_date_future: () =>
        "La date de l’accord du candidat ne peut pas être dans le futur.",
      consent_before_application: (day: string) =>
        `La date de l’accord du candidat ne peut pas précéder sa candidature, reçue le ${day}.`,
      consent_before_mission: (day: string) =>
        `La date de l’accord du candidat ne peut pas précéder la création de la mission, le ${day}.`,
      consent_not_associated: () =>
        "Ce candidat n’est pas associé à cette mission : présélectionnez-le d’abord.",
    },
    missionGone:
      "Cette mission n’existe plus : elle a été supprimée entre-temps.",
    missionForm: {
      newMission: "Nouvelle mission",
      edit: "Modifier",
      createTitle: "Nouvelle mission",
      editTitle: "Modifier la mission",
      createHelp:
        "Mission saisie par l’administration, par exemple pour un partenaire : aucun email n’est envoyé au contact. Sa création est journalisée.",
      editHelp:
        "Seuls les noms des champs modifiés sont journalisés, jamais leurs valeurs.",
      organization: "Établissement",
      specialty: "Spécialité recherchée",
      country: "Pays de la mission",
      timeline: "Calendrier souhaité",
      languagesHelp: "Séparées par des virgules, par exemple : Anglais, Arabe",
      consentWarning:
        "Des candidats ont donné leur accord pour cette mission telle qu’elle était décrite : si le pays ou la spécialité change, vérifiez que leur accord vaut toujours avant d’exporter la shortlist.",
      emailChangeWarning:
        "L’adresse du contact change : la recherche RGPD ne trouve une mission que par l’adresse email actuelle de son contact. Si le nom, le téléphone ou les notes sont ceux de l’ancien contact, mettez-les à jour ou videz-les.",
      requiredLegend: "Les champs marqués * sont obligatoires.",
      cancel: "Annuler",
      save: "Enregistrer",
      created: "Mission créée",
      updated: "Mission mise à jour",
      unchanged: "Aucune modification à enregistrer",
      missionChanged:
        "Cette mission a été modifiée entre-temps, par exemple anonymisée après une demande d’effacement : rien n’a été enregistré. Rouvrez-la pour voir son état actuel, puis refaites vos modifications.",
      checkFields:
        "Un champ obligatoire est vide ou une valeur n’est pas acceptée : vérifiez les champs du formulaire.",
      refusals: {
        invalid_characters:
          "Un champ contient un saut de ligne ou un caractère invisible qui n’y est pas accepté, souvent laissé par un copier-coller : retapez ce texte au clavier.",
        invalid_email:
          "L’adresse email du contact n’est pas valide : vérifiez-la.",
        too_long: "Un champ est trop long : raccourcissez-le.",
      },
    },
    associationRefusals: {
      association_brief_not_found: "Cette mission n’existe plus.",
      association_application_not_found:
        "Cette candidature n’existe plus : elle a peut-être été effacée.",
    },
    databaseRefusals: {
      duplicate_record:
        "Cet enregistrement existe déjà : rechargez la page pour voir son état actuel.",
      related_record_invalid:
        "Cette opération vise un élément qui n’existe plus, ou qui est encore utilisé ailleurs : rechargez la page, puis réessayez.",
      value_not_allowed:
        "Cette valeur n’est pas acceptée pour cet enregistrement : rien n’a été modifié. Rechargez la page, puis réessayez.",
    },
    origins: {
      declared: "déclarée par le candidat",
      extracted: "extraite du CV par l’IA",
      confirmed: "confirmée par l’admin",
      transcribed:
        "extraite par l’IA de la transcription automatique du scan, à contrôler sur le scan",
    },
    matchingCertifications: (list: string) =>
      `certifications correspondantes : ${list}`,
    certificationsToConfirm: (list: string, count: number) =>
      count === 1
        ? `certification à confirmer : ${list} — aucun point tant que l’admin ne l’a pas confirmée`
        : `certifications à confirmer : ${list} — aucun point tant que l’admin ne les a pas confirmées`,
    expiredCertifications: (list: string, count: number) =>
      count === 1
        ? `certification hors validité : ${list} — aucun point tant que l’admin n’a pas confirmé son renouvellement`
        : `certifications hors validité : ${list} — aucun point tant que l’admin n’a pas confirmé leur renouvellement`,
    expiredOn: (expiry: CertificationExpiryDate) =>
      `expirée ${expiry.precision === "day" ? "le" : "en"} ${expiry.date}`,
    expiryPerCv: (expiry: string) => `${expiry} selon le CV, à vérifier`,
    matchingLanguages: (list: string) => `langues correspondantes : ${list}`,
    reasons: {
      specialty: "spécialité compatible",
      mobility: "mobilité vers le pays de mission déclarée",
      experience: (years: number, minimum: number) =>
        `expérience déclarée : ${years} an(s) pour un minimum de ${minimum}`,
      availability: "disponibilité compatible avec le besoin exprimé",
    },
    breakdown: {
      specialty: "Spécialité",
      mobility: "Mobilité",
      certifications: "Certifications",
      languages: "Langues",
      experience: "Expérience",
      availability: "Disponibilité",
    },
  },
  en: {
    title: "Employer briefs",
    missionNeeds: "mission request(s) received",
    statuses: {
      new: "New brief",
      reviewing: "Qualification in progress",
      shortlist_sent: "Shortlist sent",
      contract_signed: "Mission confirmed",
      closed: "Closed",
    },
    statusUpdated: "Brief status updated",
    candidateAdded: "Candidate added to the shortlist",
    exportDone: "shortlist profile(s) exported. The export is logged.",
    loading: "Loading employer briefs",
    loadError: "Loading error",
    retry: "Try again",
    timelineUnknown: "Timeline to be confirmed",
    viewProfiles: "View profiles",
    qualify: "Qualify",
    noBrief: "No employer brief to process.",
    shortlistAssisted: "Assisted shortlist",
    selectBrief:
      "Select a brief to consult matches based on specialty, mobility, languages, experience, availability and certifications; a certification only counts once confirmed by the admin.",
    calculating: "Calculating candidate matches",
    humanReview:
      "Scores support human review; they are not an automated decision.",
    export: "Export shortlist",
    exportLimit: `${RECRUITMENT_EXPORT_MAX_CANDIDATES} candidates at most per export: remove candidates from the shortlist to export it.`,
    availabilityUnknown: "Availability to be confirmed",
    noMatch: "No explicit professional match detected.",
    scoreDetail: "Compatibility score details",
    shortlisted: "Shortlisted",
    shortlist: "Shortlist",
    noCandidate: "No candidate is currently available.",
    page: "Page",
    of: "of",
    profiles: "profile(s) to review",
    previous: "Previous",
    next: "Next",
    details: "Brief details",
    contact: "Contact",
    email: "Email",
    phone: "Phone",
    environment: "Environment",
    requirements: "Certifications / requirements",
    languagesRequired: "Required languages",
    minimumExperience: "Minimum experience",
    availabilityNeeded: "Desired availability",
    description: "Job description",
    employerNotes: "Employer notes",
    receivedOn: "Received on",
    acknowledgedOn: "Qualified on",
    shortlistSentOn: "Shortlist sent on",
    notProvided: "not provided",
    years: "year(s)",
    confirmMission: "Mission confirmed",
    closeMission: "Close",
    closeConfirm:
      "Close this mission? It will no longer count as an active mission.",
    reopen: "Reopen",
    removeFromShortlist: "Remove from shortlist",
    removed: "Removed",
    candidateRemoved: "Candidate removed from the shortlist",
    shareReminder:
      "Before sending the shortlist to the institution, inform each candidate and obtain their agreement for this recipient and this country. The export does not include the AI score.",
    minimumMatch: "Minimum compatibility",
    anyMatch: "Any",
    matchAtLeast: (score: number) => `${score} or more`,
    shortlistFilter: "Shortlist",
    shortlistAll: "All candidates",
    shortlistOnly: "Already shortlisted",
    shortlistNot: "Not yet shortlisted",
    ranking: (ranked: number, eligible: number) =>
      `Ranking computed on ${ranked} of ${eligible} open applications: the most recent ones and those already linked to this mission.`,
    noCandidateForFilters: "No candidate matches these filters.",
    cv: "CV",
    cvOf: (name: string) => `CV of ${name}`,
    profile360: "360° profile",
    profile360Of: (name: string) => `360° profile of ${name}`,
    consentReceived: (date: string) =>
      `Candidate’s agreement received on ${date} for this mission.`,
    consentMissing:
      "Candidate’s agreement for this mission not recorded: their profile will not be exported.",
    consentDate: "Date of agreement",
    recordConsent: "Candidate’s agreement received",
    withdrawConsent: "Withdraw agreement",
    consentSaved: "Candidate’s agreement recorded",
    consentWithdrawn: "Candidate’s agreement withdrawn",
    consented: (consented: number, shortlisted: number) =>
      `${consented} of ${shortlisted} with the candidate’s agreement: only those are exported.`,
    noConsent:
      "No candidate agreement recorded: record each shortlisted candidate’s agreement before exporting.",
    excluded: (count: number) =>
      `${count} candidate(s) left out for lack of agreement.`,
    consentRefusals: {
      consent_date_invalid: () => "Invalid date of agreement.",
      consent_date_future: () =>
        "The candidate’s agreement cannot be dated in the future.",
      consent_before_application: (day: string) =>
        `The candidate’s agreement cannot be dated before their application, received on ${day}.`,
      consent_before_mission: (day: string) =>
        `The candidate’s agreement cannot be dated before the mission was created, on ${day}.`,
      consent_not_associated: () =>
        "This candidate is not linked to this mission: shortlist them first.",
    },
    missionGone:
      "This mission no longer exists: it was deleted in the meantime.",
    missionForm: {
      newMission: "New mission",
      edit: "Edit",
      createTitle: "New mission",
      editTitle: "Edit mission",
      createHelp:
        "Mission entered by the administration, for instance for a partner: no email is sent to the contact. Its creation is logged.",
      editHelp:
        "Only the names of the fields changed are logged, never their values.",
      organization: "Institution",
      specialty: "Specialty needed",
      country: "Mission country",
      timeline: "Desired timeline",
      languagesHelp: "Separated by commas, for example: English, Arabic",
      consentWarning:
        "Candidates agreed to be presented for this mission as it was described: if the country or the specialty changes, check that their agreement still holds before exporting the shortlist.",
      emailChangeWarning:
        "The contact’s address is changing: the GDPR search finds a mission only by its contact’s current email address. If the name, phone or notes are the former contact’s, update or clear them.",
      requiredLegend: "Fields marked * are required.",
      cancel: "Cancel",
      save: "Save",
      created: "Mission created",
      updated: "Mission updated",
      unchanged: "No change to save",
      missionChanged:
        "This mission was changed in the meantime, for instance anonymised after an erasure request: nothing was saved. Open it again to see its current state, then make your changes again.",
      checkFields:
        "A required field is empty or a value is not accepted: check the fields of the form.",
      refusals: {
        invalid_characters:
          "A field contains a line break or an invisible character that is not accepted there, often left by a copy-paste: type this text again on the keyboard.",
        invalid_email: "The contact’s email address is not valid: check it.",
        too_long: "A field is too long: shorten it.",
      },
    },
    associationRefusals: {
      association_brief_not_found: "This mission no longer exists.",
      association_application_not_found:
        "This application no longer exists: it may have been erased.",
    },
    databaseRefusals: {
      duplicate_record:
        "This record already exists: reload the page to see its current state.",
      related_record_invalid:
        "This operation concerns an item that no longer exists, or that is still used elsewhere: reload the page, then try again.",
      value_not_allowed:
        "This value is not accepted for this record: nothing was changed. Reload the page, then try again.",
    },
    origins: {
      declared: "declared by the candidate",
      extracted: "read from the CV by the AI",
      confirmed: "confirmed by the admin",
      transcribed:
        "read by the AI from the automatic transcription of the scan, to be checked on the scan",
    },
    matchingCertifications: (list: string) =>
      `matching certifications: ${list}`,
    certificationsToConfirm: (list: string, count: number) =>
      count === 1
        ? `certification to confirm: ${list} — no points until the admin confirms it`
        : `certifications to confirm: ${list} — no points until the admin confirms them`,
    expiredCertifications: (list: string, count: number) =>
      count === 1
        ? `certification no longer valid: ${list} — no points until the admin confirms its renewal`
        : `certifications no longer valid: ${list} — no points until the admin confirms their renewal`,
    expiredOn: (expiry: CertificationExpiryDate) =>
      `expired ${expiry.precision === "day" ? "on" : "in"} ${expiry.date}`,
    expiryPerCv: (expiry: string) =>
      `${expiry} according to the CV, to be checked`,
    matchingLanguages: (list: string) => `matching languages: ${list}`,
    reasons: {
      specialty: "compatible specialty",
      mobility: "declared mobility to the mission country",
      experience: (years: number, minimum: number) =>
        `declared experience: ${years} year(s) for a minimum of ${minimum}`,
      availability: "availability compatible with the stated need",
    },
    breakdown: {
      specialty: "Specialty",
      mobility: "Mobility",
      certifications: "Certifications",
      languages: "Languages",
      experience: "Experience",
      availability: "Availability",
    },
  },
  de: {
    title: "Arbeitgeber-Briefs",
    missionNeeds: "Missionsanfrage(n) eingegangen",
    statuses: {
      new: "Neuer Brief",
      reviewing: "Qualifizierung läuft",
      shortlist_sent: "Shortlist gesendet",
      contract_signed: "Mission bestätigt",
      closed: "Abgeschlossen",
    },
    statusUpdated: "Brief-Status aktualisiert",
    candidateAdded: "Kandidat zur Shortlist hinzugefügt",
    exportDone:
      "Shortlist-Profil(e) exportiert. Der Export wird protokolliert.",
    loading: "Arbeitgeber-Briefs werden geladen",
    loadError: "Ladefehler",
    retry: "Erneut versuchen",
    timelineUnknown: "Zeitplan noch festzulegen",
    viewProfiles: "Profile anzeigen",
    qualify: "Qualifizieren",
    noBrief: "Kein Arbeitgeber-Brief zu bearbeiten.",
    shortlistAssisted: "Unterstützte Shortlist",
    selectBrief:
      "Wählen Sie einen Brief, um Übereinstimmungen anhand von Fachgebiet, Mobilität, Sprachen, Erfahrung, Verfügbarkeit und Zertifikaten zu prüfen; ein Zertifikat zählt erst, wenn der Admin es bestätigt hat.",
    calculating: "Kandidatenübereinstimmungen werden berechnet",
    humanReview:
      "Scores unterstützen die menschliche Prüfung und sind keine automatisierte Entscheidung.",
    export: "Shortlist exportieren",
    exportLimit: `Höchstens ${RECRUITMENT_EXPORT_MAX_CANDIDATES} Kandidaten pro Export: Entfernen Sie Kandidaten von der Shortlist, um sie zu exportieren.`,
    availabilityUnknown: "Verfügbarkeit zu bestätigen",
    noMatch: "Keine ausdrückliche berufliche Übereinstimmung erkannt.",
    scoreDetail: "Details des Kompatibilitätsscores",
    shortlisted: "Auf Shortlist",
    shortlist: "Auf Shortlist setzen",
    noCandidate: "Derzeit ist kein Kandidat verfügbar.",
    page: "Seite",
    of: "von",
    profiles: "Profil(e) zur Prüfung",
    previous: "Zurück",
    next: "Weiter",
    details: "Brief-Details",
    contact: "Kontakt",
    email: "E-Mail",
    phone: "Telefon",
    environment: "Umfeld",
    requirements: "Zertifikate / Anforderungen",
    languagesRequired: "Erforderliche Sprachen",
    minimumExperience: "Mindesterfahrung",
    availabilityNeeded: "Gewünschte Verfügbarkeit",
    description: "Stellenbeschreibung",
    employerNotes: "Notizen des Arbeitgebers",
    receivedOn: "Eingegangen am",
    acknowledgedOn: "Qualifiziert am",
    shortlistSentOn: "Shortlist gesendet am",
    notProvided: "nicht angegeben",
    years: "Jahr(e)",
    confirmMission: "Mission bestätigt",
    closeMission: "Abschließen",
    closeConfirm:
      "Diese Mission abschließen? Sie zählt dann nicht mehr zu den aktiven Missionen.",
    reopen: "Wieder öffnen",
    removeFromShortlist: "Von der Shortlist entfernen",
    removed: "Entfernt",
    candidateRemoved: "Kandidat von der Shortlist entfernt",
    shareReminder:
      "Informieren Sie vor dem Versand der Shortlist an die Einrichtung jeden Kandidaten und holen Sie seine Zustimmung für diesen Empfänger und dieses Land ein. Der Export enthält keinen KI-Score.",
    minimumMatch: "Mindestkompatibilität",
    anyMatch: "Alle",
    matchAtLeast: (score: number) => `${score} und mehr`,
    shortlistFilter: "Vorauswahl",
    shortlistAll: "Alle Kandidaten",
    shortlistOnly: "Bereits auf der Shortlist",
    shortlistNot: "Noch nicht auf der Shortlist",
    ranking: (ranked: number, eligible: number) =>
      `Rangfolge berechnet für ${ranked} von ${eligible} offenen Bewerbungen: die neuesten und die bereits mit dieser Mission verknüpften.`,
    noCandidateForFilters: "Kein Kandidat entspricht diesen Filtern.",
    cv: "Lebenslauf",
    cvOf: (name: string) => `Lebenslauf von ${name}`,
    profile360: "360°-Profil",
    profile360Of: (name: string) => `360°-Profil von ${name}`,
    consentReceived: (date: string) =>
      `Zustimmung des Kandidaten für diese Mission am ${date} erhalten.`,
    consentMissing:
      "Zustimmung des Kandidaten für diese Mission nicht erfasst: Sein Profil wird nicht exportiert.",
    consentDate: "Datum der Zustimmung",
    recordConsent: "Zustimmung des Kandidaten erhalten",
    withdrawConsent: "Zustimmung zurücknehmen",
    consentSaved: "Zustimmung des Kandidaten erfasst",
    consentWithdrawn: "Zustimmung des Kandidaten zurückgenommen",
    consented: (consented: number, shortlisted: number) =>
      `${consented} von ${shortlisted} mit Zustimmung des Kandidaten: Nur diese werden exportiert.`,
    noConsent:
      "Keine Zustimmung erfasst: Erfassen Sie vor dem Export die Zustimmung jedes Kandidaten auf der Shortlist.",
    excluded: (count: number) =>
      `${count} Kandidat(en) mangels Zustimmung ausgeschlossen.`,
    consentRefusals: {
      consent_date_invalid: () => "Ungültiges Datum der Zustimmung.",
      consent_date_future: () =>
        "Die Zustimmung des Kandidaten kann nicht in der Zukunft datiert sein.",
      consent_before_application: (day: string) =>
        `Die Zustimmung des Kandidaten kann nicht vor dem Eingang seiner Bewerbung am ${day} datiert sein.`,
      consent_before_mission: (day: string) =>
        `Die Zustimmung des Kandidaten kann nicht vor der Erstellung der Mission am ${day} datiert sein.`,
      consent_not_associated: () =>
        "Dieser Kandidat ist nicht mit dieser Mission verknüpft: Setzen Sie ihn zuerst auf die Shortlist.",
    },
    missionGone:
      "Diese Mission existiert nicht mehr: Sie wurde inzwischen gelöscht.",
    missionForm: {
      newMission: "Neue Mission",
      edit: "Bearbeiten",
      createTitle: "Neue Mission",
      editTitle: "Mission bearbeiten",
      createHelp:
        "Von der Verwaltung erfasste Mission, zum Beispiel für einen Partner: Es wird keine E-Mail an den Kontakt gesendet. Ihre Erstellung wird protokolliert.",
      editHelp:
        "Protokolliert werden nur die Namen der geänderten Felder, nie ihre Werte.",
      organization: "Einrichtung",
      specialty: "Gesuchtes Fachgebiet",
      country: "Land der Mission",
      timeline: "Gewünschter Zeitplan",
      languagesHelp: "Durch Kommas getrennt, zum Beispiel: Englisch, Arabisch",
      consentWarning:
        "Kandidaten haben der Vorstellung für diese Mission in ihrer bisherigen Beschreibung zugestimmt: Wenn sich das Land oder das Fachgebiet ändert, prüfen Sie vor dem Export der Shortlist, ob ihre Zustimmung weiterhin gilt.",
      emailChangeWarning:
        "Die Adresse des Kontakts ändert sich: Die DSGVO-Suche findet eine Mission nur über die aktuelle E-Mail-Adresse ihres Kontakts. Wenn Name, Telefon oder Notizen zum früheren Kontakt gehören, aktualisieren oder leeren Sie sie.",
      requiredLegend: "Mit * gekennzeichnete Felder sind Pflichtfelder.",
      cancel: "Abbrechen",
      save: "Speichern",
      created: "Mission erstellt",
      updated: "Mission aktualisiert",
      unchanged: "Keine Änderung zu speichern",
      missionChanged:
        "Diese Mission wurde inzwischen geändert, zum Beispiel nach einem Löschantrag anonymisiert: Es wurde nichts gespeichert. Öffnen Sie sie erneut, um ihren aktuellen Stand zu sehen, und nehmen Sie Ihre Änderungen dann noch einmal vor.",
      checkFields:
        "Ein Pflichtfeld ist leer oder ein Wert wird nicht akzeptiert: Überprüfen Sie die Felder des Formulars.",
      refusals: {
        invalid_characters:
          "Ein Feld enthält einen Zeilenumbruch oder ein unsichtbares Zeichen, das dort nicht zulässig ist, oft durch Kopieren und Einfügen: Geben Sie diesen Text erneut über die Tastatur ein.",
        invalid_email:
          "Die E-Mail-Adresse des Kontakts ist ungültig: Bitte prüfen Sie sie.",
        too_long: "Ein Feld ist zu lang: Bitte kürzen Sie es.",
      },
    },
    associationRefusals: {
      association_brief_not_found: "Diese Mission existiert nicht mehr.",
      association_application_not_found:
        "Diese Bewerbung existiert nicht mehr: Sie wurde möglicherweise gelöscht.",
    },
    databaseRefusals: {
      duplicate_record:
        "Dieser Eintrag existiert bereits: Laden Sie die Seite neu, um seinen aktuellen Stand zu sehen.",
      related_record_invalid:
        "Dieser Vorgang betrifft ein Element, das nicht mehr existiert oder noch anderweitig verwendet wird: Laden Sie die Seite neu und versuchen Sie es erneut.",
      value_not_allowed:
        "Dieser Wert ist für diesen Eintrag nicht zulässig: Es wurde nichts geändert. Laden Sie die Seite neu und versuchen Sie es erneut.",
    },
    origins: {
      declared: "vom Kandidaten angegeben",
      extracted: "von der KI aus dem Lebenslauf gelesen",
      confirmed: "vom Admin bestätigt",
      transcribed:
        "von der KI aus der automatischen Transkription des Scans gelesen, am Scan zu prüfen",
    },
    matchingCertifications: (list: string) => `passende Zertifikate: ${list}`,
    certificationsToConfirm: (list: string, count: number) =>
      count === 1
        ? `zu bestätigendes Zertifikat: ${list} — keine Punkte, solange der Admin es nicht bestätigt hat`
        : `zu bestätigende Zertifikate: ${list} — keine Punkte, solange der Admin sie nicht bestätigt hat`,
    expiredCertifications: (list: string, count: number) =>
      count === 1
        ? `nicht mehr gültiges Zertifikat: ${list} — keine Punkte, bis der Admin seine Erneuerung bestätigt`
        : `nicht mehr gültige Zertifikate: ${list} — keine Punkte, bis der Admin ihre Erneuerung bestätigt`,
    expiredOn: (expiry: CertificationExpiryDate) =>
      `abgelaufen ${expiry.precision === "day" ? "am" : expiry.precision === "month" ? "im" : "im Jahr"} ${expiry.date}`,
    expiryPerCv: (expiry: string) => `${expiry} laut Lebenslauf, zu prüfen`,
    matchingLanguages: (list: string) => `passende Sprachen: ${list}`,
    reasons: {
      specialty: "passendes Fachgebiet",
      mobility: "angegebene Mobilität ins Einsatzland",
      experience: (years: number, minimum: number) =>
        `angegebene Erfahrung: ${years} Jahr(e) bei mindestens ${minimum}`,
      availability: "Verfügbarkeit passt zum angegebenen Bedarf",
    },
    breakdown: {
      specialty: "Fachgebiet",
      mobility: "Mobilität",
      certifications: "Zertifikate",
      languages: "Sprachen",
      experience: "Erfahrung",
      availability: "Verfügbarkeit",
    },
  },
  zh: {
    title: "雇主需求",
    missionNeeds: "已收到任务需求",
    statuses: {
      new: "新需求",
      reviewing: "资格确认中",
      shortlist_sent: "已发送候选名单",
      contract_signed: "任务已确认",
      closed: "已关闭",
    },
    statusUpdated: "需求状态已更新",
    candidateAdded: "候选人已加入候选名单",
    exportDone: "个候选名单已导出。导出操作已记录。",
    loading: "正在加载雇主需求",
    loadError: "加载错误",
    retry: "重试",
    timelineUnknown: "待确认时间表",
    viewProfiles: "查看候选人",
    qualify: "资格确认",
    noBrief: "没有待处理的雇主需求。",
    shortlistAssisted: "辅助候选名单",
    selectBrief:
      "请选择一项需求，以查看根据专业、流动性、语言、经验、可入职时间和证书得出的匹配结果；证书须经管理员确认后才计入。",
    calculating: "正在计算候选人匹配",
    humanReview: "分数仅用于辅助人工审核，并非自动决策。",
    export: "导出候选名单",
    exportLimit: `每次导出最多 ${RECRUITMENT_EXPORT_MAX_CANDIDATES} 名候选人：请先从候选名单中移除部分候选人再导出。`,
    availabilityUnknown: "待确认可用性",
    noMatch: "未检测到明确的职业匹配。",
    scoreDetail: "匹配分数详情",
    shortlisted: "已列入名单",
    shortlist: "加入名单",
    noCandidate: "目前没有可用候选人。",
    page: "第",
    of: "页，共",
    profiles: "个待审查候选人",
    previous: "上一页",
    next: "下一页",
    details: "需求详情",
    contact: "联系人",
    email: "邮箱",
    phone: "电话",
    environment: "工作环境",
    requirements: "证书 / 要求",
    languagesRequired: "所需语言",
    minimumExperience: "最低经验",
    availabilityNeeded: "期望到岗时间",
    description: "职位描述",
    employerNotes: "雇主备注",
    receivedOn: "收到日期",
    acknowledgedOn: "资格确认日期",
    shortlistSentOn: "候选名单发送日期",
    notProvided: "未提供",
    years: "年",
    confirmMission: "任务已确认",
    closeMission: "关闭",
    closeConfirm: "关闭此任务？它将不再计入进行中的任务。",
    reopen: "重新打开",
    removeFromShortlist: "从候选名单移除",
    removed: "已移除",
    candidateRemoved: "候选人已从候选名单移除",
    shareReminder:
      "在将候选名单发送给机构之前，请告知每位候选人并取得其对该接收方和该国家的同意。导出文件不包含 AI 分数。",
    minimumMatch: "最低匹配度",
    anyMatch: "全部",
    matchAtLeast: (score: number) => `${score} 及以上`,
    shortlistFilter: "候选名单",
    shortlistAll: "所有候选人",
    shortlistOnly: "已列入名单",
    shortlistNot: "尚未列入名单",
    ranking: (ranked: number, eligible: number) =>
      `排名基于 ${eligible} 份未结申请中的 ${ranked} 份：最新的申请以及已与此任务关联的申请。`,
    noCandidateForFilters: "没有符合这些筛选条件的候选人。",
    cv: "简历",
    cvOf: (name: string) => `${name} 的简历`,
    profile360: "360° 档案",
    profile360Of: (name: string) => `${name} 的 360° 档案`,
    consentReceived: (date: string) =>
      `已于 ${date} 收到候选人对此任务的同意。`,
    consentMissing: "尚未记录候选人对此任务的同意：其档案不会被导出。",
    consentDate: "同意日期",
    recordConsent: "已收到候选人同意",
    withdrawConsent: "撤销同意",
    consentSaved: "已记录候选人同意",
    consentWithdrawn: "已撤销候选人同意",
    consented: (consented: number, shortlisted: number) =>
      `${shortlisted} 人中有 ${consented} 人已同意：仅导出这些候选人。`,
    noConsent: "尚未记录任何候选人同意：导出前请记录每位入选候选人的同意。",
    excluded: (count: number) => `${count} 名候选人因未同意而被排除。`,
    consentRefusals: {
      consent_date_invalid: () => "同意日期无效。",
      consent_date_future: () => "候选人同意日期不能晚于今天。",
      consent_before_application: (day: string) =>
        `候选人同意日期不能早于其申请收到日期（${day}）。`,
      consent_before_mission: (day: string) =>
        `候选人同意日期不能早于任务创建日期（${day}）。`,
      consent_not_associated: () =>
        "该候选人未与此任务关联：请先将其加入候选名单。",
    },
    missionGone: "该任务已不存在：已在此期间被删除。",
    missionForm: {
      newMission: "新建任务",
      edit: "编辑",
      createTitle: "新建任务",
      editTitle: "编辑任务",
      createHelp:
        "由管理员录入的任务，例如来自合作伙伴：不会向联系人发送任何邮件。其创建会记入日志。",
      editHelp: "日志仅记录被修改字段的名称，从不记录其值。",
      organization: "机构",
      specialty: "所需专业",
      country: "任务所在国家",
      timeline: "期望时间表",
      languagesHelp: "用逗号分隔，例如：英语, 阿拉伯语",
      consentWarning:
        "已有候选人按此前的描述同意被推荐至此任务：如国家或专业发生变化，请在导出候选名单前确认其同意仍然有效。",
      emailChangeWarning:
        "联系人的邮箱地址将被更改：GDPR 搜索只能通过联系人当前的邮箱地址找到任务。如果姓名、电话或备注属于原联系人，请更新或清空它们。",
      requiredLegend: "标有 * 的字段为必填项。",
      cancel: "取消",
      save: "保存",
      created: "任务已创建",
      updated: "任务已更新",
      unchanged: "没有需要保存的修改",
      missionChanged:
        "该任务已在此期间被修改，例如在删除请求后被匿名化：未保存任何内容。请重新打开以查看其当前状态，然后重新进行修改。",
      checkFields: "某个必填字段为空或某个值不被接受：请检查表单字段。",
      refusals: {
        invalid_characters:
          "某个字段包含不被接受的换行符或不可见字符，通常由复制粘贴留下：请用键盘重新输入该文本。",
        invalid_email: "联系人的邮箱地址无效：请检查。",
        too_long: "某个字段过长：请缩短。",
      },
    },
    associationRefusals: {
      association_brief_not_found: "该任务已不存在。",
      association_application_not_found: "该申请已不存在：可能已被删除。",
    },
    databaseRefusals: {
      duplicate_record: "该记录已存在：请刷新页面查看其当前状态。",
      related_record_invalid:
        "此操作涉及的项目已不存在，或仍在其他地方使用：请刷新页面后重试。",
      value_not_allowed: "此记录不接受该值：未作任何更改。请刷新页面后重试。",
    },
    origins: {
      declared: "候选人自行申报",
      extracted: "AI 从简历中提取",
      confirmed: "管理员已确认",
      transcribed: "AI 从扫描件的自动转录中提取，需对照扫描件核实",
    },
    matchingCertifications: (list: string) => `匹配的证书：${list}`,
    certificationsToConfirm: (list: string) =>
      `待确认的证书：${list}——管理员确认前不计分`,
    expiredCertifications: (list: string) =>
      `已失效的证书：${list}——管理员确认续期前不计分`,
    expiredOn: (expiry: CertificationExpiryDate) => `已于 ${expiry.date} 过期`,
    expiryPerCv: (expiry: string) => `${expiry}（据简历，待核实）`,
    matchingLanguages: (list: string) => `匹配的语言：${list}`,
    reasons: {
      specialty: "专业匹配",
      mobility: "已申报可前往任务所在国家",
      experience: (years: number, minimum: number) =>
        `申报经验：${years} 年（最低要求 ${minimum} 年）`,
      availability: "可入职时间符合所述需求",
    },
    breakdown: {
      specialty: "专业",
      mobility: "流动性",
      certifications: "证书",
      languages: "语言",
      experience: "经验",
      availability: "可入职时间",
    },
  },
} as const;

type MissionMatchReason =
  | { criterion: "specialty" | "mobility" | "availability" }
  | { criterion: "experience"; years: number; minimum: number };
type MissionMatch = {
  reasons: MissionMatchReason[];
  certifications: Array<
    RecruitmentFact & {
      status: "matched" | "to_confirm" | "expired";
      expiresAt: string | null;
      expiryUnverified?: boolean;
    }
  >;
  languages: RecruitmentFact[];
};

/**
 * Why a candidate matches the mission: the other criteria met, then the
 * certifications and languages retained, all worded in the admin's language
 * from the codes the server returns (IA-02): where each one comes from, and
 * why a certification scores or not yet, its expiry said to check when only
 * a CV whose analysis retained no facts gives it.
 */
function matchReasons(
  match: MissionMatch,
  copy: (typeof briefCopy)[keyof typeof briefCopy],
  locale: string
) {
  const label = (fact: RecruitmentFact) =>
    recruitmentFactLabelWith(fact, copy.origins);
  const withStatus = (
    status: MissionMatch["certifications"][number]["status"]
  ) =>
    match.certifications.filter(
      certification => certification.status === status
    );
  const [matched, toConfirm, expired] = [
    withStatus("matched"),
    withStatus("to_confirm"),
    withStatus("expired"),
  ];
  const expiredOn = (certification: MissionMatch["certifications"][number]) => {
    const expiry = copy.expiredOn(
      certificationExpiryDate(certification.expiresAt ?? "", locale)
    );
    return certification.expiryUnverified ? copy.expiryPerCv(expiry) : expiry;
  };
  return [
    ...match.reasons.map(reason =>
      reason.criterion === "experience"
        ? copy.reasons.experience(reason.years, reason.minimum)
        : copy.reasons[reason.criterion]
    ),
    ...(matched.length
      ? [copy.matchingCertifications(matched.map(label).join(", "))]
      : []),
    ...(toConfirm.length
      ? [
          copy.certificationsToConfirm(
            toConfirm.map(label).join(" ; "),
            toConfirm.length
          ),
        ]
      : []),
    ...(expired.length
      ? [
          copy.expiredCertifications(
            expired
              .map(
                certification =>
                  `${label(certification)}, ${expiredOn(certification)}`
              )
              .join(" ; "),
            expired.length
          ),
        ]
      : []),
    ...(match.languages.length
      ? [copy.matchingLanguages(match.languages.map(label).join(", "))]
      : []),
  ];
}

/** `reference`: the mission the dashboard's address names (ADM-09, /admin?tab=employerBriefs&ref=BRIEF…), selected once the list is read. */
export default function EmployerBriefsTab({
  reference = "",
}: { reference?: string } = {}) {
  const { language } = useLanguage();
  const copy = briefCopy[language as keyof typeof briefCopy] ?? briefCopy.fr;
  const locale =
    language === "zh"
      ? "zh-CN"
      : language === "de"
        ? "de-DE"
        : language === "en"
          ? "en-GB"
          : "fr-FR";
  // A write a database constraint refused (DATA-01: a duplicate, a row gone
  // or still used elsewhere, a value outside its list), in the admin's
  // language like the mission's own refusals; otherwise the server's message.
  const refusalMessage = (refusal: {
    message: string;
    data?: { reason?: string } | null;
  }) => {
    const reason = refusal.data?.reason;
    return isDatabaseRefusalReason(reason)
      ? copy.databaseRefusals[reason]
      : refusal.message;
  };
  // The mission form's words (D2): its own, and the labels of the brief's
  // details for the fields they share.
  const missionFormCopy: MissionFormCopy = {
    ...copy.missionForm,
    contactName: copy.contact,
    email: copy.email,
    phone: copy.phone,
    environment: copy.environment,
    certifications: copy.requirements,
    languages: copy.languagesRequired,
    minimumExperience: `${copy.minimumExperience} (${copy.years})`,
    availability: copy.availabilityNeeded,
    description: copy.description,
    notes: copy.employerNotes,
  };
  // A mission the form saves refused: gone or changed meanwhile (D2, D5), a
  // field refused for its characters, its address or its length (INTL-05),
  // or refused without a reason of its own (a required field typed as spaces
  // only, which the browser lets through: never the validation's JSON), in
  // the admin's language; otherwise as the other writes.
  const missionFormRefusal = (refusal: {
    message: string;
    data?: { reason?: string; code?: string } | null;
  }) => {
    const reason = refusal.data?.reason;
    const fieldRefusals = copy.missionForm.refusals;
    const editRefusals: Record<MissionEditRefusalReason, string> = {
      mission_not_found: copy.missionGone,
      mission_changed: copy.missionForm.missionChanged,
    };
    if (isMissionEditRefusalReason(reason)) return editRefusals[reason];
    if (reason && Object.hasOwn(fieldRefusals, reason))
      return fieldRefusals[reason as keyof typeof fieldRefusals];
    if (!reason && refusal.data?.code === "BAD_REQUEST")
      return copy.missionForm.checkFields;
    return refusalMessage(refusal);
  };
  const utils = trpc.useUtils();
  const [selectedBriefId, setSelectedBriefId] = useState<number | null>(null);
  // « Nouvelle mission » (brief null) or « Modifier » (the mission selected), D2.
  const [missionForm, setMissionForm] = useState<{
    brief: MissionFormBrief | null;
  } | null>(null);
  const [matchPage, setMatchPage] = useState(0);
  const [minimumMatch, setMinimumMatch] = useState(0);
  const [shortlistFilter, setShortlistFilter] = useState<
    "all" | "shortlisted" | "not_shortlisted"
  >("all");
  const [candidate360Id, setCandidate360Id] = useState<number | null>(null);
  const [consentDates, setConsentDates] = useState<Record<number, string>>({});
  const [missionGoneNotice, setMissionGoneNotice] = useState(false);
  const {
    data: briefs,
    isLoading,
    error,
    refetch: refetchBriefs,
    isFetching: briefsFetching,
  } = trpc.admin.clientBriefs.list.useQuery();
  const linkedBriefId = reference
    ? (briefs?.find(brief => brief.briefId === reference)?.id ?? null)
    : null;
  useEffect(() => {
    if (linkedBriefId !== null) setSelectedBriefId(linkedBriefId);
  }, [linkedBriefId]);
  // With no mission selected, an id no mission has, never read (the query is
  // off): no candidates of a mission seen earlier under the empty state.
  const matchesInput = useMemo(
    () => ({
      briefId: selectedBriefId ?? 0,
      page: matchPage,
      limit: 25,
      minimumMatch,
      shortlist: shortlistFilter,
    }),
    [selectedBriefId, matchPage, minimumMatch, shortlistFilter]
  );
  const downloadCv = useCvDownload();
  const matches = trpc.admin.clientBriefs.candidates.useQuery(
    matchesInput,
    // A mission gone answers NOT_FOUND: not tried again, which would keep its
    // screen and buttons for some 7 s. Other errors, 3 tries as elsewhere.
    {
      enabled: selectedBriefId !== null,
      retry: (failureCount, candidatesError) =>
        candidatesError.data?.code !== "NOT_FOUND" && failureCount < 3,
    }
  );
  const updateStatus = trpc.admin.clientBriefs.updateStatus.useMutation({
    onSuccess: () => {
      toast.success(copy.statusUpdated);
      utils.admin.clientBriefs.list.invalidate();
    },
    onError: error => toast.error(refusalMessage(error)),
  });
  const associate = trpc.admin.clientBriefs.associateCandidate.useMutation({
    onSuccess: (_result, variables) => {
      toast.success(
        variables.status === "declined"
          ? copy.candidateRemoved
          : copy.candidateAdded
      );
      if (selectedBriefId)
        utils.admin.clientBriefs.candidates.invalidate(matchesInput);
    },
    // A mission or an application gone meanwhile (DATA-01, an erasure): said
    // in the admin's language. A mission gone leaves the screen, for the
    // empty state rather than its candidates and buttons refused at every
    // click, and the list is read again without it; an application gone, the
    // mission's candidates are read again without it.
    onError: (associationError, variables) => {
      const reason = associationError.data?.reason;
      toast.error(
        isMissionAssociationRefusalReason(reason)
          ? copy.associationRefusals[reason]
          : refusalMessage(associationError)
      );
      if (reason === "association_brief_not_found") {
        setSelectedBriefId(current =>
          current === variables.briefId ? null : current
        );
        // Said in the panel too, as when its candidates answer NOT_FOUND: not
        // for a mission left while the request was running.
        if (selectedBriefId === variables.briefId) setMissionGoneNotice(true);
        void utils.admin.clientBriefs.list.invalidate();
      } else if (reason === "association_application_not_found") {
        void utils.admin.clientBriefs.candidates.invalidate({
          briefId: variables.briefId,
        });
      }
    },
  });
  const setCandidateConsent =
    trpc.admin.clientBriefs.setCandidateConsent.useMutation({
      onSuccess: (_result, variables) => {
        toast.success(
          variables.consentDate ? copy.consentSaved : copy.consentWithdrawn
        );
        void utils.admin.clientBriefs.candidates.invalidate();
      },
      // A refusal in the admin's language (RGPD-03): the server's stable reason,
      // dated with the day it sends (the creation of the mission or of the
      // application the agreement was for, whichever screen is shown since).
      // Without that day, the server's message.
      onError: consentError => {
        const reason = consentError.data?.reason;
        const date = consentError.data?.date;
        const day = date ? localeDay(date, locale) : "";
        const dated =
          reason === "consent_before_mission" ||
          reason === "consent_before_application";
        toast.error(
          isMissionConsentRefusalReason(reason) && (day || !dated)
            ? copy.consentRefusals[reason](day)
            : refusalMessage(consentError)
        );
      },
    });
  const exportShortlist = trpc.admin.recruitment.exportCsv.useMutation({
    onSuccess: result => {
      downloadRecruitmentCsv(result);
      toast.success(
        `${result.count} ${copy.exportDone}${result.excludedWithoutConsent ? ` ${copy.excluded(result.excludedWithoutConsent)}` : ""}`
      );
    },
    onError: exportError => toast.error(refusalMessage(exportError)),
    // The shortlist may have changed elsewhere (a candidate removed, refused or
    // erased): refresh its count after every attempt, refused or not (REC-01).
    onSettled: () => utils.admin.clientBriefs.candidates.invalidate(),
  });
  // A mission deleted elsewhere, seen when its candidates are read again
  // (back on the tab, after an action): its query answers NOT_FOUND. The
  // screen goes back to no mission selected, saying why, and the list is read
  // again without it. Never the candidates React Query keeps from before:
  // their buttons would only be refused.
  const missionGone = matches.error?.data?.code === "NOT_FOUND";
  useEffect(() => {
    if (!missionGone) return;
    setSelectedBriefId(null);
    setMissionGoneNotice(true);
    void utils.admin.clientBriefs.list.invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once each time the mission is found gone; utils is the same tRPC client at every render
  }, [missionGone]);
  const activeBrief = missionGone ? null : (matches.data?.brief ?? null);
  // Never offer an empty shortlist export: the server refuses it (REC-01),
  // as it refuses one where no candidate agreed to be presented (RGPD-03).
  const shortlistedCount = matches.data?.shortlistedCount ?? 0;
  const consentedCount = matches.data?.consentedCount ?? 0;
  // Nor one the server would refuse as too large: the file always matches the
  // count on the button, the candidates who agreed.
  const shortlistTooLarge = consentedCount > RECRUITMENT_EXPORT_MAX_CANDIDATES;
  // The page the server returned: the last one when the page asked for emptied
  // (a candidate left the filtered list). Previous / Next start from it.
  const shownPage = matches.data?.pagination.page ?? 0;
  const selectedBrief = missionGone
    ? null
    : (briefs?.find(brief => brief.id === selectedBriefId) ?? null);
  const formatDate = (value: Date | string | null | undefined) =>
    value
      ? new Date(value).toLocaleString(locale, {
          timeZone: PARIS_TIME_ZONE,
          dateStyle: "medium",
          timeStyle: "short",
        })
      : null;
  // A mission edited that no longer exists (D2): as when its candidates
  // answer NOT_FOUND, the screen leaves it, says why, and reads the list again.
  const missionGoneWhileEdited = (id: number) => {
    setSelectedBriefId(current => (current === id ? null : current));
    if (selectedBriefId === id) setMissionGoneNotice(true);
    void utils.admin.clientBriefs.list.invalidate();
  };
  const closeBrief = (id: number) => {
    if (window.confirm(copy.closeConfirm))
      updateStatus.mutate({ id, status: "closed" });
  };

  if (isLoading) return <PublicContentSkeleton label={copy.loading} />;
  // ADM-10: missions that could not be read say so, with « Réessayer ».
  if (error)
    return (
      <AdminErrorState
        title={copy.loadError}
        description={error.message}
        onRetry={() => void refetchBriefs()}
        retrying={briefsFetching}
        retryLabel={copy.retry}
      />
    );

  return (
    // EXPL-02: what employers and candidates typed (organisation, contact, needs, notes, names) wraps in both columns.
    <div className="grid gap-6 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      <section className="min-w-0 space-y-3 wrap-anywhere">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-foreground">
              {copy.title}
            </h2>
            <p className="text-sm text-muted-foreground">
              {briefs?.length ?? 0} {copy.missionNeeds}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <Button size="sm" onClick={() => setMissionForm({ brief: null })}>
              <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              {copy.missionForm.newMission}
            </Button>
            <BriefcaseBusiness
              className="h-5 w-5 text-primary"
              aria-hidden="true"
            />
          </div>
        </div>
        {briefs?.map(brief => (
          <article
            key={brief.id}
            className={`rounded-xl border p-4 transition-colors ${selectedBriefId === brief.id ? "border-primary bg-primary/5" : "border-border bg-card"}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-semibold text-foreground">
                  {brief.organizationName}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {brief.specialtyNeeded} · {brief.country}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {brief.targetEnvironment} ·{" "}
                  {brief.timeline || copy.timelineUnknown}
                </p>
              </div>
              <span className="shrink-0 rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">
                {copy.statuses[brief.status as keyof typeof copy.statuses] ??
                  brief.status}
              </span>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setSelectedBriefId(brief.id);
                  setMatchPage(0);
                  setMissionGoneNotice(false);
                }}
              >
                <UsersRound className="mr-1 h-3.5 w-3.5" />
                {copy.viewProfiles}
              </Button>
              {brief.status === "new" && (
                <Button
                  size="sm"
                  onClick={() =>
                    updateStatus.mutate({ id: brief.id, status: "reviewing" })
                  }
                >
                  {copy.qualify}
                </Button>
              )}
              {brief.status === "reviewing" && (
                <Button
                  size="sm"
                  onClick={() =>
                    updateStatus.mutate({
                      id: brief.id,
                      status: "shortlist_sent",
                    })
                  }
                >
                  {copy.statuses.shortlist_sent}
                </Button>
              )}
              {brief.status === "shortlist_sent" && (
                <Button
                  size="sm"
                  onClick={() =>
                    updateStatus.mutate({
                      id: brief.id,
                      status: "contract_signed",
                    })
                  }
                >
                  {copy.confirmMission}
                </Button>
              )}
              {brief.status !== "closed" && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={updateStatus.isPending}
                  onClick={() => closeBrief(brief.id)}
                >
                  {copy.closeMission}
                </Button>
              )}
              {brief.status === "closed" && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={updateStatus.isPending}
                  onClick={() =>
                    updateStatus.mutate({ id: brief.id, status: "reviewing" })
                  }
                >
                  {copy.reopen}
                </Button>
              )}
            </div>
          </article>
        ))}
        {(!briefs || briefs.length === 0) && (
          <p className="rounded-xl border border-dashed border-border py-10 text-center text-sm text-muted-foreground">
            {copy.noBrief}
          </p>
        )}
      </section>

      <section className="min-w-0 rounded-xl border border-border bg-card p-5 wrap-anywhere">
        {!selectedBriefId && (
          <div className="flex min-h-72 flex-col items-center justify-center text-center">
            <UsersRound className="mb-3 h-8 w-8 text-primary" />
            <h2 className="font-semibold text-foreground">
              {copy.shortlistAssisted}
            </h2>
            {missionGoneNotice && (
              <p
                role="status"
                className="mt-2 max-w-sm text-sm text-amber-700 dark:text-amber-300"
              >
                {copy.missionGone}
              </p>
            )}
            <p className="mt-2 max-w-sm text-sm text-muted-foreground">
              {copy.selectBrief}
            </p>
          </div>
        )}
        {selectedBriefId && matches.isLoading && (
          <PublicContentSkeleton
            cards={2}
            columns={2}
            label={copy.calculating}
          />
        )}
        {selectedBrief && (
          <section
            className="mb-5 rounded-lg border border-border bg-background p-4"
            aria-label={`${copy.details} ${selectedBrief.briefId}`}
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <h3 className="text-sm font-semibold text-foreground">
                {copy.details} · {selectedBrief.organizationName}
              </h3>
              <Button
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={() => setMissionForm({ brief: selectedBrief })}
              >
                <Pencil className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {copy.missionForm.edit}
              </Button>
            </div>
            <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-muted-foreground">
                  {copy.contact}
                </dt>
                <dd className="text-foreground">{selectedBrief.contactName}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{copy.email}</dt>
                <dd>
                  {/* A contact anonymised after an erasure request has no address (D5): no empty mailto: link. */}
                  {selectedBrief.email ? (
                    <a
                      className="break-all text-primary underline underline-offset-2"
                      href={`mailto:${selectedBrief.email}`}
                    >
                      {selectedBrief.email}
                    </a>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{copy.phone}</dt>
                <dd>
                  {selectedBrief.phone ? (
                    <a
                      className="text-primary underline underline-offset-2"
                      href={`tel:${selectedBrief.phone.replace(/[^+\d]/g, "")}`}
                    >
                      {selectedBrief.phone}
                    </a>
                  ) : (
                    <span className="text-muted-foreground">
                      {copy.notProvided}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">
                  {copy.environment}
                </dt>
                <dd className="text-foreground">
                  {selectedBrief.targetEnvironment}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">
                  {copy.receivedOn}
                </dt>
                <dd className="text-foreground">
                  {formatDate(selectedBrief.createdAt)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">
                  {copy.availabilityNeeded}
                </dt>
                <dd className="text-foreground">
                  {selectedBrief.availabilityNeeded ||
                    selectedBrief.timeline ||
                    copy.notProvided}
                </dd>
              </div>
              {selectedBrief.acknowledgedAt && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {copy.acknowledgedOn}
                  </dt>
                  <dd className="text-foreground">
                    {formatDate(selectedBrief.acknowledgedAt)}
                  </dd>
                </div>
              )}
              {selectedBrief.shortlistSentAt && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {copy.shortlistSentOn}
                  </dt>
                  <dd className="text-foreground">
                    {formatDate(selectedBrief.shortlistSentAt)}
                  </dd>
                </div>
              )}
              <div className="sm:col-span-2">
                <dt className="text-xs text-muted-foreground">
                  {copy.requirements}
                </dt>
                <dd className="whitespace-pre-wrap text-foreground">
                  {selectedBrief.requiredCertifications || copy.notProvided}
                </dd>
              </div>
              {selectedBrief.requiredLanguages && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {copy.languagesRequired}
                  </dt>
                  <dd className="text-foreground">
                    {selectedBrief.requiredLanguages}
                  </dd>
                </div>
              )}
              {selectedBrief.minimumYearsExperience !== null &&
                selectedBrief.minimumYearsExperience !== undefined && (
                  <div>
                    <dt className="text-xs text-muted-foreground">
                      {copy.minimumExperience}
                    </dt>
                    <dd className="text-foreground">
                      {selectedBrief.minimumYearsExperience} {copy.years}
                    </dd>
                  </div>
                )}
              {selectedBrief.jobDescription && (
                <div className="sm:col-span-2">
                  <dt className="text-xs text-muted-foreground">
                    {copy.description}
                  </dt>
                  <dd className="whitespace-pre-wrap text-foreground">
                    {selectedBrief.jobDescription}
                  </dd>
                </div>
              )}
              <div className="sm:col-span-2">
                <dt className="text-xs text-muted-foreground">
                  {copy.employerNotes}
                </dt>
                <dd className="whitespace-pre-wrap text-foreground">
                  {selectedBrief.notes || copy.notProvided}
                </dd>
              </div>
            </dl>
          </section>
        )}
        {matches.data && activeBrief && (
          <>
            <div className="mb-5 flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <p className="text-sm text-primary">{activeBrief.briefId}</p>
                <h2 className="text-xl font-semibold text-foreground">
                  {activeBrief.specialtyNeeded} — {activeBrief.country}
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {copy.humanReview}
                </p>
                <p className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                  {copy.shareReminder}
                </p>
              </div>
              <div className="flex shrink-0 flex-col items-start gap-1.5 sm:items-end">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    exportShortlist.isPending ||
                    shortlistedCount === 0 ||
                    consentedCount === 0 ||
                    shortlistTooLarge
                  }
                  aria-describedby={
                    shortlistTooLarge
                      ? "shortlist-export-limit"
                      : shortlistedCount > 0
                        ? "shortlist-export-consent"
                        : undefined
                  }
                  onClick={() =>
                    exportShortlist.mutate({
                      type: "shortlist",
                      briefId: activeBrief.id,
                    })
                  }
                >
                  {exportShortlist.isPending ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Download className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {copy.export} ({consentedCount})
                </Button>
                {shortlistedCount > 0 && (
                  <p
                    id="shortlist-export-consent"
                    className={`max-w-64 text-xs sm:text-right ${consentedCount === 0 ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"}`}
                  >
                    {consentedCount === 0
                      ? copy.noConsent
                      : copy.consented(consentedCount, shortlistedCount)}
                  </p>
                )}
                {shortlistTooLarge && (
                  <p
                    id="shortlist-export-limit"
                    className="max-w-64 text-xs text-amber-700 dark:text-amber-300 sm:text-right"
                  >
                    {copy.exportLimit}
                  </p>
                )}
              </div>
            </div>
            <div className="mb-4 grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-sm text-muted-foreground">
                <span>{copy.minimumMatch}</span>
                <select
                  value={minimumMatch}
                  onChange={event => {
                    setMinimumMatch(Number(event.target.value));
                    setMatchPage(0);
                  }}
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-foreground"
                >
                  <option value={0}>{copy.anyMatch}</option>
                  {[25, 50, 75].map(score => (
                    <option key={score} value={score}>
                      {copy.matchAtLeast(score)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-sm text-muted-foreground">
                <span>{copy.shortlistFilter}</span>
                <select
                  value={shortlistFilter}
                  onChange={event => {
                    setShortlistFilter(
                      event.target.value as typeof shortlistFilter
                    );
                    setMatchPage(0);
                  }}
                  className="h-10 w-full rounded-md border border-border bg-background px-3 text-foreground"
                >
                  <option value="all">{copy.shortlistAll}</option>
                  <option value="shortlisted">{copy.shortlistOnly}</option>
                  <option value="not_shortlisted">{copy.shortlistNot}</option>
                </select>
              </label>
              {matches.data.ranking.ranked < matches.data.ranking.eligible && (
                <p className="text-xs text-amber-700 dark:text-amber-300 sm:col-span-2">
                  {copy.ranking(
                    matches.data.ranking.ranked,
                    matches.data.ranking.eligible
                  )}
                </p>
              )}
            </div>
            <div className="space-y-3">
              {matches.data.candidates.map(candidate => (
                <article
                  key={candidate.id}
                  className="rounded-lg border border-border bg-background p-4"
                >
                  <div className="flex flex-col justify-between gap-3 sm:flex-row">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="font-medium text-foreground">
                          {candidate.firstName} {candidate.lastName}
                        </p>
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
                          {candidate.match.score}/100
                        </span>
                      </div>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {candidate.specialty} ·{" "}
                        {candidate.availability || copy.availabilityUnknown}
                      </p>
                      {matchReasons(candidate.match, copy, locale).length >
                      0 ? (
                        <p className="mt-2 text-xs text-muted-foreground">
                          {matchReasons(candidate.match, copy, locale).join(
                            " · "
                          )}
                        </p>
                      ) : (
                        <p className="mt-2 text-xs text-muted-foreground">
                          {copy.noMatch}
                        </p>
                      )}
                      {getPositiveMatchBreakdown(
                        candidate.match.breakdown,
                        copy.breakdown
                      ).length > 0 && (
                        <div
                          className="mt-3 flex flex-wrap gap-1.5"
                          aria-label={copy.scoreDetail}
                        >
                          {getPositiveMatchBreakdown(
                            candidate.match.breakdown,
                            copy.breakdown
                          ).map(item => (
                            <span
                              key={item.key}
                              className="rounded-full border border-primary/20 bg-primary/5 px-2 py-1 text-[11px] font-medium text-foreground"
                            >
                              {item.label} +{item.points}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    {candidate.association?.status === "shortlisted" ? (
                      <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                        <span className="inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                          {copy.shortlisted}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={associate.isPending}
                          onClick={() =>
                            associate.mutate({
                              briefId: activeBrief.id,
                              applicationId: candidate.id,
                              status: "declined",
                            })
                          }
                        >
                          {copy.removeFromShortlist}
                        </Button>
                      </div>
                    ) : (
                      <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                        {candidate.association?.status === "declined" && (
                          <span className="text-xs text-muted-foreground">
                            {copy.removed}
                          </span>
                        )}
                        <Button
                          size="sm"
                          disabled={associate.isPending}
                          onClick={() =>
                            associate.mutate({
                              briefId: activeBrief.id,
                              applicationId: candidate.id,
                              matchScore: candidate.match.score,
                              status: "shortlisted",
                            })
                          }
                        >
                          {copy.shortlist}
                          <ChevronRight className="ml-1 h-3.5 w-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={downloadCv.isPending}
                      aria-label={copy.cvOf(
                        `${candidate.firstName} ${candidate.lastName}`
                      )}
                      onClick={() => downloadCv.mutate({ id: candidate.id })}
                    >
                      <Download className="mr-1.5 h-3.5 w-3.5" />
                      {copy.cv}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={copy.profile360Of(
                        `${candidate.firstName} ${candidate.lastName}`
                      )}
                      onClick={() => setCandidate360Id(candidate.id)}
                    >
                      <ClipboardList className="mr-1.5 h-3.5 w-3.5" />
                      {copy.profile360}
                    </Button>
                  </div>
                  {candidate.association?.status === "shortlisted" &&
                    (candidate.association.candidateConsentAt ? (
                      <div className="mt-3 flex flex-col gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200 sm:flex-row sm:items-center sm:justify-between">
                        <p>
                          {copy.consentReceived(
                            new Date(
                              candidate.association.candidateConsentAt
                            ).toLocaleDateString(locale, {
                              timeZone: PARIS_TIME_ZONE,
                            })
                          )}
                        </p>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={setCandidateConsent.isPending}
                          aria-label={`${copy.withdrawConsent} — ${candidate.firstName} ${candidate.lastName}`}
                          onClick={() =>
                            setCandidateConsent.mutate({
                              briefId: activeBrief.id,
                              applicationId: candidate.id,
                              consentDate: null,
                            })
                          }
                        >
                          {copy.withdrawConsent}
                        </Button>
                      </div>
                    ) : (
                      <div className="mt-3 flex flex-col gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 sm:flex-row sm:items-end sm:justify-between">
                        <p>{copy.consentMissing}</p>
                        <div className="flex flex-wrap items-end gap-2">
                          <label className="space-y-1">
                            <span className="block">{copy.consentDate}</span>
                            <input
                              type="date"
                              aria-label={`${copy.consentDate} — ${candidate.firstName} ${candidate.lastName}`}
                              value={
                                consentDates[candidate.id] ?? todayInParis()
                              }
                              min={earliestConsentDay(
                                activeBrief.createdAt,
                                candidate.createdAt
                              )}
                              max={todayInParis()}
                              onChange={event =>
                                setConsentDates(current => ({
                                  ...current,
                                  [candidate.id]: event.target.value,
                                }))
                              }
                              className="h-9 rounded-md border border-border bg-background px-2 text-sm text-foreground"
                            />
                          </label>
                          <Button
                            size="sm"
                            disabled={
                              setCandidateConsent.isPending ||
                              !(consentDates[candidate.id] ?? todayInParis())
                            }
                            aria-label={`${copy.recordConsent} — ${candidate.firstName} ${candidate.lastName}`}
                            onClick={() =>
                              setCandidateConsent.mutate({
                                briefId: activeBrief.id,
                                applicationId: candidate.id,
                                consentDate:
                                  consentDates[candidate.id] ?? todayInParis(),
                              })
                            }
                          >
                            {copy.recordConsent}
                          </Button>
                        </div>
                      </div>
                    ))}
                </article>
              ))}
              {matches.data.candidates.length === 0 && (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  {minimumMatch > 0 || shortlistFilter !== "all"
                    ? copy.noCandidateForFilters
                    : copy.noCandidate}
                </p>
              )}
            </div>
            {matches.data.pagination.totalPages > 1 && (
              <div className="mt-5 flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-muted-foreground">
                  {copy.page} {matches.data.pagination.page + 1} {copy.of}{" "}
                  {matches.data.pagination.totalPages} ·{" "}
                  {matches.data.pagination.total} {copy.profiles}
                </p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      matches.data.pagination.page === 0 || matches.isFetching
                    }
                    onClick={() => setMatchPage(Math.max(0, shownPage - 1))}
                  >
                    {copy.previous}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      matches.data.pagination.page + 1 >=
                        matches.data.pagination.totalPages || matches.isFetching
                    }
                    onClick={() => setMatchPage(shownPage + 1)}
                  >
                    {copy.next}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
      <Candidate360Dialog
        applicationId={candidate360Id}
        onOpenChange={open => {
          if (!open) setCandidate360Id(null);
        }}
        certificationLanguage={language}
      />
      {missionForm && (
        <MissionFormDialog
          brief={missionForm.brief}
          consentedCount={
            missionForm.brief && missionForm.brief.id === activeBrief?.id
              ? consentedCount
              : 0
          }
          copy={missionFormCopy}
          refusalMessage={missionFormRefusal}
          onClose={() => setMissionForm(null)}
          onCreated={id => {
            setSelectedBriefId(id);
            setMatchPage(0);
            setMissionGoneNotice(false);
          }}
          onMissionGone={missionGoneWhileEdited}
        />
      )}
    </div>
  );
}
