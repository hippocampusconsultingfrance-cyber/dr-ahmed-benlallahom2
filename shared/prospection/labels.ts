import type {
  AlertKind,
  AlertSeverity,
  ComplianceCounter,
  ContactKind,
  ContactStatus,
  EvidenceField,
  EvidenceStatus,
  MessageEventType,
  MessageStatus,
  ProspectionHandOff,
  ReconciliationOutcome,
  RejectionReason,
  SendRefusalCode,
  SourceKind,
  StatusFindingCode,
} from "./constants";
import type { GapKind } from "./reconciliation";

/**
 * Les libellés français du robot de prospection (design § 8) : alertes,
 * refus de la base, codes de ses portes, constats du résumé quotidien. Le
 * robot et la base n'écrivent que des codes ; le site les affiche par ces
 * libellés. Aucun ne contient de donnée personnelle : seulement des codes,
 * des nombres et des références.
 */

export const ALERT_KIND_LABELS: Readonly<Record<AlertKind, string>> = {
  general_stop: "Arrêt général déclenché",
  settings_unreadable: "Réglages du robot illisibles",
  configuration_incomplete: "Configuration du robot incomplète",
  reconciliation_gap: "Écart au rapprochement avec le séquenceur",
  reconciliation_unavailable: "Rapprochement avec le séquenceur impossible",
  message_not_sent: "Message approuvé non envoyé",
  sequencer_unconfigured: "Séquenceur non configuré",
  region_violation: "Traitement hors de la région autorisée",
  complaint: "Plainte d'un destinataire",
  recipient_mismatch: "Destinataire différent de celui approuvé",
  pushed_not_sent_at_deadline: "Message transmis, non envoyé à l'échéance",
  pushed_message_contact_erased:
    "Contact effacé après la transmission d'un message",
  configuration_refused: "Démarrage du robot refusé",
  role_check_failed: "Rôle de connexion du robot trop large",
  pepper_mismatch: "Poivre des exclusions différent",
  handoff_unreadable: "Opposition transmise par le site illisible",
  job_quarantined: "Tâche mise en quarantaine",
  opposition_forward_failed: "Opposition non transmise au séquenceur",
  push_failed: "Transmission au séquenceur échouée",
  inbox_stale: "Oppositions transmises par le site en attente",
  import_refused: "Fichier importé refusé",
  contacts_near_deadline: "Contacts proches de l'échéance d'information",
  day28_incomplete: "Effacements du 28e jour incomplets",
  spend_80: "Dépenses d'IA à 80 % du plafond",
  spend_100: "Plafond des dépenses d'IA atteint",
  spend_counter_unavailable: "Compteur des dépenses d'IA indisponible",
  ai_billing_unavailable: "Facturation de l'IA indisponible",
  tos_blocked_domain: "Site dont les conditions interdisent la lecture",
  reply_received: "Réponse reçue",
  other_contact_active: "Un autre contact de l'établissement est actif",
  country_closed_pushed_messages: "Pays fermé avec des messages déjà en file",
  exclusion_bypass_attempt: "Tentative de contourner une exclusion",
  fill_rate_low: "Taux de remplissage de l'extraction trop bas",
  compliance_counter: "Compteur de conformité non nul",
};

export const ALERT_SEVERITY_LABELS: Readonly<Record<AlertSeverity, string>> = {
  urgent: "Urgent",
  warning: "À examiner",
};

export const MESSAGE_STATUS_LABELS: Readonly<Record<MessageStatus, string>> = {
  draft: "Brouillon",
  approved: "Approuvé",
  rejected: "Refusé",
  queued: "En file",
  pushed: "Transmis au séquenceur",
  sent: "Envoyé",
  cancelled: "Annulé",
  failed: "Échec",
};

export const CONTACT_STATUS_LABELS: Readonly<Record<ContactStatus, string>> = {
  new: "Nouveau",
  in_sequence: "En séquence",
  replied: "A répondu",
  bounced: "Adresse en échec",
  do_not_contact: "Ne plus contacter",
  erased: "Effacé",
};

export const CONTACT_KIND_LABELS: Readonly<Record<ContactKind, string>> = {
  person: "Personne",
  generic_mailbox: "Adresse générique",
};

/** Les événements d'un message rapportés par le séquenceur. */
export const MESSAGE_EVENT_LABELS: Readonly<Record<MessageEventType, string>> =
  {
    sent: "Envoyé",
    delivered: "Remis",
    bounced: "Rejeté par le serveur du destinataire",
    complained: "Signalé comme indésirable",
    unsubscribed: "Désinscription",
    replied: "Réponse reçue",
    failed: "Échec de l'envoi",
    stopped: "Séquence arrêtée",
  };

export const SOURCE_KIND_LABELS: Readonly<Record<SourceKind, string>> = {
  partner_list: "Liste d'un partenaire",
  official_list: "Liste officielle",
  open_data: "Données ouvertes",
  event_list: "Liste d'un événement",
  manual_list: "Liste constituée à la main",
};

/** Le motif d'une inscription dans la liste d'exclusion ou d'une transmission du site. */
export const SUPPRESSION_REASON_LABELS: Readonly<Record<string, string>> = {
  unsubscribe: "Désinscription",
  opposition: "Opposition",
  refusal: "Refus",
  doubt: "Doute",
  erasure: "Effacement",
  limitation: "Limitation",
  consent_withdrawal: "Retrait du consentement",
  complaint: "Plainte",
  manual: "Ajout manuel",
  day28_erasure: "Effacement au 28e jour",
};

/** D'où vient une inscription dans la liste d'exclusion ou une transmission du site. */
export const SUPPRESSION_ORIGIN_LABELS: Readonly<Record<string, string>> = {
  site_erasure: "Effacement sur le site",
  site_gdpr_request: "Demande RGPD du site",
  site_contact_message: "Message de contact du site",
  admin_manual: "Ajout par l'administration",
  admin_override: "Ajout confirmé par le propriétaire",
  admin_exclude: "Exclusion par l'administration",
  rights_request: "Demande d'effacement (droits des personnes)",
  sequencer: "Séquenceur",
  import: "Import",
  reconciliation: "Rapprochement",
  robot: "Robot",
};

/** Pourquoi la base refuse d'approuver ou de mettre en file un message (send_refused:<code>). */
export const SEND_REFUSAL_LABELS: Readonly<Record<SendRefusalCode, string>> = {
  stage: "Contrôle d'envoi demandé à une étape inconnue",
  approval_missing: "Aucune approbation ne correspond au texte actuel",
  recipient_changed: "L'adresse du contact a changé depuis l'approbation",
  settings_unreadable: "Réglages du robot illisibles",
  general_stop: "Arrêt général en cours",
  contact_missing: "Contact introuvable",
  contact_status: "Le contact n'est plus à contacter",
  email_missing: "Le contact n'a pas d'adresse",
  email_not_valid: "L'adresse du contact n'est pas vérifiée comme valide",
  suppressed_email: "L'adresse est dans la liste d'exclusion",
  suppressed_domain: "Le domaine de l'adresse est dans la liste d'exclusion",
  suppressed_establishment_domain:
    "Le domaine de l'établissement est dans la liste d'exclusion",
  establishment_missing: "Établissement introuvable",
  establishment_blocked: "L'établissement est exclu ou en quarantaine",
  country_rule_not_current:
    "La règle pays du message n'est plus la règle en vigueur",
  country_not_sendable: "Le pays n'autorise pas ce type d'envoi",
  contact_kind_not_allowed:
    "Le pays n'autorise pas l'envoi à une adresse générique",
  reconciliation_stale:
    "Le dernier rapprochement avec le séquenceur manque, a échoué ou date de plus de 26 heures",
};

/** Les autres refus de la base que l'administration du site peut rencontrer. */
export const DATABASE_REFUSAL_LABELS: Readonly<Record<string, string>> = {
  approval_text_changed:
    "Le texte a changé depuis son affichage : relisez-le avant d'approuver",
  recipient_locked:
    "L'adresse ne peut plus changer : un message approuvé ou en file l'attend",
  recipient_missing: "Le contact n'a plus d'adresse",
  contact_excluded: "Contact exclu (opposition ou liste d'exclusion)",
  "transition_refused:approval_missing":
    "Approuver exige une approbation du texte actuel",
  "contact_refused:too_many_contacts":
    "Déjà deux contacts actifs pour cet établissement",
  "contact_refused:too_old_to_inform":
    "Contact collecté trop tôt pour être informé dans le délai",
  "contact_refused:names_not_allowed":
    "Le pays n'autorise pas l'enregistrement des noms",
  "contact_refused:country_not_active": "Le pays n'est pas ouvert",
  "contact_refused:country_rule_not_current":
    "La règle pays n'est plus la règle en vigueur",
  "contact_refused:erased_is_terminal": "Un contact effacé le reste",
  "contact_refused:do_not_contact_is_final":
    "Un contact à ne plus contacter le reste, jusqu'à son effacement",
  "contact_refused:isolation":
    "Écriture refusée hors du niveau d'isolation READ COMMITTED",
  "lift_refused:reason":
    "La levée de l'arrêt exige une raison d'au moins 10 caractères",
  "settings_refused:lift_reason":
    "La levée de l'arrêt exige une raison d'au moins 10 caractères",
  "settings_refused:lift_columns":
    "L'auteur et la raison d'une levée ne s'écrivent qu'en levant l'arrêt",
  "contact_refused:erase_through_erase_contact":
    "Un contact ne s'efface que par le robot (demande de droits, échéance)",
  "settings_refused:pepper_check_write_once":
    "Le contrôle du poivre ne s'écrit qu'une fois",
  "close_country_refused:reason":
    "La fermeture d'un pays exige une raison d'au moins 10 caractères",
  "close_country_refused:jurisdiction": "Pays inconnu",
  "country_rule_refused:version":
    "Une autre version de cette règle pays vient d'être enregistrée",
  "message_refused:content_locked":
    "Le texte ne se modifie que sur un brouillon",
  "message_refused:closed": "Ce message est clos",
  "message_refused:contact_erased":
    "Ce contact a été effacé : aucun message ne peut plus lui être rédigé",
  "evidence_refused:contact_erased":
    "Ce contact a été effacé : aucun fait ne peut plus lui être rattaché",
  "inbox_refused:not_recorded":
    "Une opposition transmise ne se clôt qu'une fois inscrite dans la liste d'exclusion",
  "erase_refused:robot_only": "Seul le robot efface un contact",
  "approval_refused:not_draft": "Seul un brouillon s'approuve",
  "approval_refused:country_rule":
    "La règle pays du message n'est plus celle en vigueur : rédigez-le de nouveau",
  "approval_refused:message_missing": "Message introuvable",
  "ack_refused:gap_not_in_run":
    "Cet écart ne figure pas dans le rapprochement cité",
  "message_refused:country_rule_not_current":
    "La règle pays n'est plus la règle en vigueur",
  "message_refused:establishment_mismatch":
    "Le message doit viser l'établissement du contact",
  "message_refused:rejection_reason":
    "Un motif de rejet ne se pose qu'en rejetant un brouillon",
  "evidence_refused:immutable": "Un fait ne se modifie pas, sauf son statut",
  "document_refused:page_budget":
    "Budget de pages atteint pour cet établissement sur 24 heures",
  "document_refused:immutable":
    "Le journal de lecture ne se modifie pas, sauf l'effacement du texte",
  "document_refused:text_after_reading":
    "Le texte d'une page ne s'ajoute pas après sa lecture",
};

const DATABASE_REFUSAL_FAMILIES: Readonly<Record<string, string>> = {
  append_only: "Cette donnée ne se modifie ni ne se supprime",
  transition_refused: "Ce changement d'état n'est pas permis",
  approval_refused: "Approbation refusée",
  contact_refused: "Contact refusé",
  message_refused: "Modification du message refusée",
  settings_refused: "Modification des réglages refusée",
  lift_refused: "Levée de l'arrêt refusée",
  stop_refused: "Arrêt refusé",
  close_country_refused: "Fermeture du pays refusée",
  country_rule_refused: "Règle pays refusée",
  evidence_refused: "Preuve refusée",
  document_refused: "Ligne du journal de lecture refusée",
  ack_refused: "Prise en compte de l'écart refusée",
  erase_refused: "Effacement refusé",
  audit_refused: "Ligne de journal refusée",
  ai_call_refused: "Modification d'un appel d'IA refusée",
  spend_refused: "Réservation de dépense refusée",
  inbox_refused: "Modification d'une opposition transmise refusée",
  rights_lookup_refused: "Modification d'une demande de droits refusée",
  reconciliation_refused: "Modification d'un rapprochement refusée",
  suppression_refused: "Une exclusion ne se modifie pas",
  reference_refused: "Préfixe de référence inconnu",
};

/** Le libellé d'une table, par une clé propre seulement (jamais « constructor » ni « __proto__ »). */
function ownLabel(
  labels: Readonly<Record<string, string>>,
  key: string
): string | undefined {
  return Object.hasOwn(labels, key) ? labels[key] : undefined;
}

/** Le libellé d'un code de refus de la base, ou à défaut celui de sa famille. */
export function databaseRefusalLabel(code: string): string {
  const [family, detail] = splitCode(code);
  return (
    (family === "send_refused"
      ? ownLabel(SEND_REFUSAL_LABELS, detail)
      : undefined) ??
    ownLabel(DATABASE_REFUSAL_LABELS, code) ??
    ownLabel(DATABASE_REFUSAL_FAMILIES, family) ??
    "Refus de la base de prospection"
  );
}

/** Les codes des portes du robot qui viennent de sa base (design § 4.3, § 4.4). */
export const GATE_CODE_LABELS: Readonly<Record<string, string>> = {
  "role_check_failed:owns_objects":
    "Le rôle de connexion du robot possède des objets de la base",
  "role_check_failed:not_worker_member":
    "Le rôle de connexion du robot n'est pas membre de prosp_worker",
  "role_check_failed:site_member":
    "Le rôle de connexion du robot est membre du groupe du site",
  "role_check_failed:neon_superuser":
    "Le rôle de connexion du robot a été créé par la console Neon",
  "role_check_failed:attributes":
    "Le rôle de connexion du robot a des attributs d'administration",
  "role_check_failed:schema_create":
    "Le rôle de connexion du robot peut créer des objets dans le schéma",
  "role_check_failed:foreign_privilege":
    "Le rôle de connexion du robot a des droits hors du schéma prospection",
  "role_check_failed:other_membership":
    "Le rôle de connexion du robot est membre d'un autre rôle que prosp_worker",
  "role_check_failed:not_recognised_as_robot":
    "La base ne reconnaît pas le rôle de connexion comme celui du robot",
  "role_check_failed:unreadable": "Contrôle du rôle de connexion impossible",
  schema_unreadable: "Schéma prospection illisible",
  schema_version_too_old: "Schéma prospection trop ancien pour ce code",
  pepper_mismatch:
    "Poivre des exclusions différent de celui du premier démarrage",
  pepper_check_unreadable: "Contrôle du poivre impossible",
  database_unreachable: "Base du robot injoignable",
};

/** Le libellé d'un code de porte ; un code de configuration est montré tel quel. */
export function gateCodeLabel(code: string): string {
  return ownLabel(GATE_CODE_LABELS, code) ?? code;
}

function splitCode(code: string): [string, string] {
  const colon = code.indexOf(":");
  return colon < 0 ? [code, ""] : [code.slice(0, colon), code.slice(colon + 1)];
}

/* Constats du résumé quotidien du site (design § 8.4). */

export const STATUS_UNREADABLE_FINDING =
  "Prospection : état illisible, ouvrez l'onglet Prospection.";

const plural = (count: number, singular: string, several: string) =>
  `${count} ${count > 1 ? several : singular}`;

/**
 * Le robot n'a plus battu depuis plus de 15 minutes, ou sa passe
 * quotidienne manque depuis plus de 26 heures : en minutes sous une heure.
 */
export function robotSilentFinding(hours: number): string {
  const safe = Math.max(0, hours);
  return safe < 1
    ? `Prospection : robot silencieux depuis ${Math.floor(safe * 60)} min.`
    : `Prospection : robot silencieux depuis ${Math.floor(safe)} h.`;
}

/** Aucun battement ni passe quotidienne jamais écrits : le robot n'a encore jamais tourné sur cette base. */
export const ROBOT_NEVER_SEEN_FINDING =
  "Prospection : robot jamais vu sur cette base (aucun battement ni passe quotidienne).";

/**
 * Le même état dans l'administration (vue d'ensemble, onglet Prospection) :
 * une information, jamais une urgence, puisque rien ne peut partir. Ce qui
 * attend vraiment le robot (les oppositions transmises, scellées), ce que
 * le site refuse d'ici là (les fichiers de données : importsRobotAbsentNotice),
 * et ce qui n'attend pas (les droits des personnes, répondus sans la liste
 * d'exclusion : RIGHTS_ROBOT_NEVER_SEEN_TEXT).
 */
export const ROBOT_NOT_IN_SERVICE_NOTICE =
  "Robot pas encore en service (jamais vu sur cette base) : rien ne part ; les oppositions transmises attendent, scellées, son premier passage ; les fichiers d'établissements, de contacts et d'oppositions sont refusés d'ici là ; les demandes de droits des personnes se traitent dès maintenant.";

/**
 * Arrêt général posé et robot jamais vu : la consigne au propriétaire, sans
 * chemin du dépôt (il ne l'ouvre pas depuis l'administration). Le motif
 * posé par 0007 (« à lever par le propriétaire ») ne dit pas quand.
 */
export const KEEP_STOP_UNTIL_IN_SERVICE_NOTICE =
  "Ne levez pas l'arrêt général tant que le robot n'est pas déployé et affiché « En service » : il doit démarrer arrêté.";

/** Le robot bat, mais sa passe quotidienne n'a encore jamais été écrite. */
export const DAILY_NEVER_RUN_FINDING =
  "Prospection : passe quotidienne du robot jamais faite sur cette base.";

/**
 * Des oppositions transmises par le site attendent le robot depuis plus
 * d'une heure ; urgent à partir de 7 jours. Robot jamais vu
 * (`robotNeverSeen`) : elles attendent son premier démarrage, et rien ne
 * peut partir d'ici là ; c'est une information, jamais URGENT.
 */
export function pendingOppositionsFinding(
  count: number,
  oldestHours: number,
  options: { robotNeverSeen?: boolean } = {}
): string {
  const age =
    oldestHours >= 48
      ? plural(Math.floor(oldestHours / 24), "jour", "jours")
      : plural(Math.floor(oldestHours), "heure", "heures");
  const handedOff = `Prospection : ${plural(count, "opposition transmise", "oppositions transmises")} par le site`;
  if (options.robotNeverSeen)
    return `${handedOff}, en attente du premier démarrage du robot (non déployé) depuis ${age} ; rien ne part d'ici là.`;
  const text = `${handedOff} en attente depuis ${age}.`;
  return oldestHours >= 7 * 24 ? `URGENT ${text}` : text;
}

/** Les 16 premiers caractères de la dernière empreinte du journal chaîné. */
export function chainHeadFinding(head: string): string {
  return `Prospection : tête de la chaîne du journal ${head.slice(0, 16)}.`;
}

/** L'arrêt général dure depuis cette date. */
export function generalStopFinding(since: Date): string {
  return `Prospection : arrêt général depuis le ${since.toISOString().slice(0, 16).replace("T", " à ")} UTC.`;
}

/* Refus d'un fichier importé, en entier ou par ligne (design § 7.4). */

export const IMPORT_REFUSAL_LABELS: Readonly<Record<string, string>> = {
  csv_too_large: "Fichier trop volumineux (600 Ko au plus) : découpez-le",
  csv_not_utf8:
    "Fichier qui n'est pas en UTF-8 (lettres accentuées illisibles) : enregistrez-le au format « CSV UTF-8 », puis déposez-le de nouveau",
  csv_empty: "Fichier vide",
  csv_unterminated_quote: "Guillemet non refermé dans le fichier",
  csv_quote_misplaced: "Guillemet mal placé dans le fichier",
  csv_missing: "Texte du fichier absent",
  "csv_header_missing:source":
    "Colonne « source » manquante : chaque ligne doit nommer la source du fichier",
  source_unknown:
    "Source inconnue : enregistrez-la d'abord dans le registre des sources",
  source_terms_not_ok:
    "Conditions de la source non vérifiées : lisez-les, puis cochez « conditions vérifiées »",
  source_name_forbidden:
    "Source refusée : aucune source de candidats, de CV ou LinkedIn",
  cell_refused: "Cellule refusée : elle commencerait une formule de tableur",
  source_mismatch: "Ligne d'une autre source que celle du fichier",
  source_url_forbidden:
    "Adresse de source ou site sur un réseau social ou un site de profils : refusée",
  source_url_invalid:
    "Adresse de la source illisible : une adresse de page web (https://…) ou rien",
  website_invalid:
    "Site de l'établissement illisible : une adresse de page web (https://…) ou rien",
  name_missing: "Nom manquant",
  type_not_legal_entity:
    "Personne physique : seules les personnes morales sont importées",
  type_invalid: "Type d'établissement inconnu",
  jurisdiction_invalid: "Pays illisible",
  domain_invalid: "Domaine illisible",
  domain_webmail: "Domaine de messagerie publique",
  domain_excluded: "Domaine exclu (opposition)",
  duplicate_domain: "Domaine déjà connu : établissement en double",
  duplicate_establishment: "Établissement déjà connu",
  establishment_unknown: "Établissement inconnu : importez-le d'abord",
  email_missing: "Adresse manquante",
  email_invalid: "Adresse illisible",
  email_webmail:
    "Adresse de messagerie publique : seules les adresses professionnelles sont importées",
  kind_invalid: "Type de contact inconnu (personne ou adresse générique)",
  generic_with_names: "Adresse générique avec un nom : retirez le nom",
  collected_at_missing: "Date de collecte manquante",
  collected_at_invalid: "Date de collecte illisible",
  collected_at_future: "Date de collecte dans le futur",
  country_rule_missing: "Aucune règle pour ce pays",
  country_not_active: "Le pays n'est pas ouvert",
  country_rule_not_current: "La règle pays a changé pendant l'import",
  names_not_allowed: "Le pays n'autorise pas l'enregistrement des noms",
  contact_excluded: "Adresse ou domaine exclu (opposition)",
  too_many_contacts: "Déjà deux contacts actifs pour cet établissement",
  too_old_to_inform: "Collecté trop tôt pour être informé dans le délai",
  duplicate_contact: "Contact déjà connu",
  import_quarantined:
    "Import abandonné après trois échecs : texte du fichier effacé. Pour le reprendre, déposez-le modifié (un fichier identique est refusé ; une ligne vide ajoutée à la fin suffit) : les lignes déjà importées y compteront comme doublons",
  import_cancelled:
    "Dépôt annulé depuis l'onglet Prospection : texte du fichier effacé, rien n'a été importé",
};

/** Le libellé d'un code de refus d'import ; une colonne manquante ou en double est nommée. */
export function importRefusalLabel(code: string): string {
  const own = ownLabel(IMPORT_REFUSAL_LABELS, code);
  if (own) return own;
  const [family, detail] = splitCode(code);
  if (family === "csv_header_missing") return `Colonne « ${detail} » manquante`;
  if (family === "csv_header_duplicate")
    return `Colonne « ${detail} » en double`;
  if (code.endsWith("_too_long")) return "Valeur trop longue";
  return `Refus « ${code.replace(/[^a-z0-9_:.-]/g, "")} »`;
}

/* Le robot pas en service (shared/prospection/robotPresence.ts) : imports et droits des personnes. */

const PARIS_MINUTE = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * Le robot n'est pas en service : jamais vu sur cette base, ou silencieux
 * depuis `since` (son dernier battement, ou sa dernière passe quotidienne
 * quand c'est elle qui manque), daté à l'heure de Paris.
 */
export function robotNotRunningText(
  presence: "never_seen" | "silent",
  since: Date | string | null
): string {
  if (presence === "never_seen")
    return "Le robot de prospection n'est pas encore en service : il n'a jamais fonctionné sur cette base";
  const date = since === null ? null : new Date(since);
  return date === null || Number.isNaN(date.getTime())
    ? "Le robot de prospection ne répond pas (aucun battement enregistré)"
    : `Le robot de prospection ne répond pas depuis le ${PARIS_MINUTE.format(date)} (heure de Paris)`;
}

/** Un fichier d'établissements, de contacts ou d'oppositions refusé tant que le robot n'est pas en service. */
export function importRobotAbsentMessage(
  presence: "never_seen" | "silent",
  since: Date | string | null
): string {
  return `${robotNotRunningText(presence, since)}. Ce fichier ne serait pas traité, et ses données resteraient en clair dans la base : gardez-le, et déposez-le une fois le robot en service. Pour une opposition isolée, utilisez « Ajouter une opposition » (section « Oppositions ») : elle part scellée.`;
}

/** Ce que le formulaire d'import dit avant tout envoi, tant que le robot n'est pas en service. */
export function importsRobotAbsentNotice(
  presence: "never_seen" | "silent",
  since: Date | string | null
): string {
  return `${robotNotRunningText(presence, since)}. Les fichiers d'établissements, de contacts et d'oppositions sont refusés : ils ne seraient pas traités, et leurs données resteraient en clair dans la base. Gardez-les, et déposez-les une fois le robot en service ; pour une opposition isolée, utilisez « Ajouter une opposition » (section « Oppositions ») : elle part scellée. La sauvegarde des exclusions reste acceptée.`;
}

/** « Droits des personnes », robot jamais vu : ce que l'écran dit de la liste d'exclusion. */
export const RIGHTS_ROBOT_NEVER_SEEN_TEXT =
  "Liste d'exclusion non consultée : le robot de prospection n'a encore jamais fonctionné sur cette base, elle ne contient donc aucune inscription. Les oppositions transmises par le site attendent, scellées, son premier passage : le site ne peut pas les rapprocher de cette adresse. L'export peut être fait dès maintenant ; il précise que la liste d'exclusion n'a pas été consultée.";

/** « Droits des personnes », robot jamais vu : ce que l'export remis à la personne dit de la liste d'exclusion. */
export const RIGHTS_EXPORT_NEVER_SEEN_NOTE =
  "La liste d'exclusion n'a pas été consultée : le robot de prospection n'a encore jamais fonctionné sur cette base, elle ne contient donc aucune inscription. Une opposition transmise par le site attend, scellée, son premier passage : le site ne peut pas la rapprocher de cette adresse.";

/** Dans l'export remis à la personne : les fichiers déposés, pas encore traités, dont le texte contient son adresse. */
export const RIGHTS_EXPORT_PENDING_FILES_NOTE =
  "Fichiers déposés dans l'outil de prospection et pas encore traités dont le texte contient cette adresse : leurs lignes ne figurent pas dans « contacts » tant qu'ils ne sont pas traités.";

/** « Droits des personnes » : les fichiers déposés, pas encore traités, dont le texte contient l'adresse cherchée. */
export function rightsPendingFilesText(references: readonly string[]): string {
  const count = references.length;
  return `${plural(count, "fichier déposé, pas encore traité, contient", "fichiers déposés, pas encore traités, contiennent")} cette adresse (${references.join(", ")}) : leurs lignes ne figurent pas ci-dessus, et l'export les signale. Un dépôt encore en attente (« Déposé ») s'annule depuis la section « Sources et imports ».`;
}

/* File de validation, faits, rapprochement et conformité (design § 7.6, § 7.7, § 7.9). */

export const REJECTION_REASON_LABELS: Readonly<
  Record<RejectionReason, string>
> = {
  fait_faux: "Fait faux ou non vérifié",
  ton: "Ton inadapté",
  mauvaise_personne: "Mauvaise personne",
  juridique: "Question juridique",
  autre: "Autre motif",
};

export const EVIDENCE_STATUS_LABELS: Readonly<Record<EvidenceStatus, string>> =
  {
    extracted: "À vérifier",
    confirmed: "Confirmé",
    rejected: "Rejeté",
    outdated: "Plus de 12 mois : à revérifier",
  };

export const EVIDENCE_FIELD_LABELS: Readonly<Record<EvidenceField, string>> = {
  establishment_name: "Nom de l'établissement",
  establishment_type: "Type d'établissement",
  specialty: "Spécialité",
  bed_count: "Nombre de lits",
  accreditation: "Accréditation",
  working_language: "Langue de travail",
  address: "Adresse",
  switchboard_phone: "Standard",
  website: "Site",
  contact_name: "Nom du contact",
  contact_job_title: "Fonction du contact",
  contact_email: "Adresse du contact",
  recruitment_need: "Besoin de recrutement",
};

export const GAP_KIND_LABELS: Readonly<Record<GapKind, string>> = {
  unknown_at_sequencer: "Lead inconnu du robot chez le séquenceur",
  missing_at_sequencer: "Message transmis absent du séquenceur",
  text_mismatch: "Texte différent de celui transmis",
  count_mismatch: "Nombre d'envois différent ce jour-là",
  sends_to_suppressed: "Envoi à une adresse exclue",
  followups_over_limit: "Plus de trois messages pour un destinataire",
  sends_after_reply_or_unsubscribe:
    "Envoi après une réponse ou une désinscription",
  tracking_on: "Suivi des ouvertures ou des clics actif sur une campagne",
  foreign_campaigns: "Campagne hors de la liste autorisée",
  suppressions_missing_at_sequencer:
    "Exclusion transmise absente de la liste du séquenceur",
};

export const RECONCILIATION_OUTCOME_LABELS: Readonly<
  Record<ReconciliationOutcome, string>
> = {
  running: "En cours",
  ok: "Sans écart",
  gap: "Écarts trouvés",
  unavailable: "Séquenceur injoignable",
  not_applicable: "Sans objet (aucun séquenceur, rien de transmis)",
};

export const COMPLIANCE_COUNTER_LABELS: Readonly<
  Record<ComplianceCounter, string>
> = {
  sent_without_matching_approval:
    "Messages transmis sans approbation du même texte et du même destinataire",
  sent_to_suppressed: "Messages transmis à une adresse déjà exclue",
  sent_to_blocked_country:
    "Messages transmis alors que le pays n'était pas ouvert",
  uninformed_over_one_month: "Personnes non informées après 30 jours",
  kept_past_retention: "Contacts gardés au-delà de leur conservation",
};

/* Constats précalculés par le robot dans prosp_status.findings (design § 8.4). */

/**
 * Un constat précalculé : un code, un nombre, une date, jamais une valeur
 * personnelle. Le robot n'écrit que les codes de STATUS_FINDING_CODES ; le
 * site lit la colonne telle qu'elle est (un code inconnu reste nommé).
 */
export type StatusFinding<Code extends string = string> = {
  code: Code;
  count?: number;
  since?: string;
  kind?: string;
};

/** Les constats que le robot écrit. */
export type RobotStatusFinding = StatusFinding<StatusFindingCode>;

const parisDate = (value: string | undefined) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleString("fr-FR", {
        timeZone: "Europe/Paris",
        dateStyle: "short",
        timeStyle: "short",
      })
    : null;
};

/**
 * Un constat du robot en français, sans donnée personnelle (les constats
 * ne portent que des codes, des nombres et des dates). Un code inconnu de
 * cette version reste visible, nommé.
 */
export function statusFindingLabel(finding: StatusFinding): string {
  const count = Math.max(0, Math.floor(Number(finding.count ?? 0)));
  const since = parisDate(finding.since);
  const from = since ? ` (depuis le ${since})` : "";
  const kindLabel =
    finding.kind && Object.hasOwn(ALERT_KIND_LABELS, finding.kind)
      ? ALERT_KIND_LABELS[finding.kind as AlertKind]
      : finding.kind && Object.hasOwn(COMPLIANCE_COUNTER_LABELS, finding.kind)
        ? COMPLIANCE_COUNTER_LABELS[finding.kind as ComplianceCounter]
        : (finding.kind ?? "").replace(/[^a-z0-9_]/g, "");
  switch (finding.code) {
    case "general_stop":
      return finding.since && since
        ? generalStopFinding(new Date(finding.since))
        : "Prospection : arrêt général.";
    case "urgent_alert":
      return `Prospection : URGENT ${plural(count, "alerte ouverte", "alertes ouvertes")} « ${kindLabel} ».`;
    case "alerts_open":
      return `Prospection : ${plural(count, "alerte ouverte", "alertes ouvertes")}.`;
    case "spend_80":
      return `Prospection : dépenses d'IA à ${count} % du plafond.`;
    case "spend_100":
      return "Prospection : plafond de dépenses d'IA atteint.";
    case "reconciliation_stale":
      return `Prospection : rapprochement avec le séquenceur manquant ou de plus de 26 h${from}.`;
    case "approved_not_pushed":
      return `Prospection : ${plural(count, "message approuvé", "messages approuvés")} pas encore poussé(s)${from}.`;
    case "draft_waiting":
      return `Prospection : ${plural(count, "brouillon", "brouillons")} à valider${since ? `, le plus ancien du ${since}` : ""}.`;
    case "contacts_near_deadline":
      return `Prospection : ${plural(count, "personne", "personnes")} à informer avant l'échéance du jour 28, sous 3 jours.`;
    case "day28_incomplete":
      return `Prospection : effacement du jour 28 incomplet (${plural(count, "personne restante", "personnes restantes")}).`;
    case "pushed_not_sent":
      return `Prospection : ${plural(count, "message poussé", "messages poussés")} non envoyé(s) à l'échéance du jour 28.`;
    case "jobs_quarantined":
      return `Prospection : ${plural(count, "tâche en quarantaine", "tâches en quarantaine")}.`;
    case "chain_broken":
      return `Prospection : URGENT journal chaîné rompu${count > 0 ? ` au rang ${count}` : ""}.`;
    case "compliance_counter":
      return `Prospection : URGENT contrôle de conformité « ${kindLabel} » : ${count}.`;
    case "ai_region_unverified":
      return `Prospection : ${plural(count, "appel d'IA", "appels d'IA")} sur 30 jours sans fournisseur rapporté par la passerelle (région non vérifiée)${from}.`;
    default:
      return `Prospection : constat « ${finding.code.replace(/[^a-z0-9_:.-]/g, "")} ».`;
  }
}

/**
 * Le début de chaque refus d'une adresse connue comme patient que le
 * propriétaire peut lever (opposition, demande du site, effacement, fichier
 * d'oppositions) : l'onglet le reconnaît pour montrer sa confirmation
 * (design § 7.5.3). Les messages du serveur sont construits à partir de lui.
 */
export const PATIENT_REFUSAL_PREFIX = "Adresse aussi connue comme patient";

/** Le texte que l'écran montre pour `patient_address_manual` (design § 7.5.2). */
export const PATIENT_ADDRESS_NOTICE = `${PATIENT_REFUSAL_PREFIX} (consultation ou question santé) : aucune transmission automatique. Si la personne s'oppose aussi à la prospection, inscrivez-la depuis l'onglet Prospection en confirmant qu'il s'agit de son adresse professionnelle.`;

/** Ce que l'effacement RGPD a fait de la transmission au robot, dans son compte rendu. */
export const PROSPECTION_HAND_OFF_LABELS: Readonly<
  Record<ProspectionHandOff, string>
> = {
  queued:
    "adresse professionnelle transmise sous forme scellée au robot de prospection, pour sa liste d'exclusion",
  patient_address_manual:
    "adresse aussi connue comme patient : rien n'a été transmis au robot de prospection",
  schema_missing:
    "robot de prospection pas encore installé : rien ne lui a été transmis ; notez l'adresse si elle ne doit jamais être prospectée, et inscrivez-la depuis l'onglet Prospection une fois le robot installé",
  not_configured:
    "clé de transmission au robot de prospection pas encore inscrite : rien ne lui a été transmis ; notez l'adresse si elle ne doit jamais être prospectée, et inscrivez-la depuis l'onglet Prospection une fois la clé inscrite",
  not_applicable:
    "adresse dans un format que le robot de prospection refuse : rien ne lui a été transmis",
};
