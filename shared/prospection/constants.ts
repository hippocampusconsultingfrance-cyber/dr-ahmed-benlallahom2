/**
 * Closed lists of the prospection robot (design § 5.3), shared by the site
 * and the robot. The database CHECK constraints of the prospection schema
 * are written from these lists, so that the code and the database refuse
 * the same values: a change here is a change of a migration.
 */

/** What an exclusion covers: one email address, or every address of a domain. */
export const SUPPRESSION_SCOPES = ["email", "domain"] as const;
export type SuppressionScope = (typeof SUPPRESSION_SCOPES)[number];

/** Why an address is excluded (prosp_suppressions.reason). */
export const SUPPRESSION_REASONS = [
  "unsubscribe",
  "opposition",
  "refusal",
  "doubt",
  "erasure",
  "limitation",
  "consent_withdrawal",
  "complaint",
  "day28_erasure",
  "manual",
] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

/** Where an exclusion comes from (prosp_suppressions.origin). */
export const SUPPRESSION_ORIGINS = [
  "sequencer",
  "site_erasure",
  "site_gdpr_request",
  "site_contact_message",
  "admin_manual",
  "admin_override",
  "admin_exclude",
  "rights_request",
  "import",
  "reconciliation",
  "robot",
] as const;
export type SuppressionOrigin = (typeof SUPPRESSION_ORIGINS)[number];

/** The reasons the site may hand off to the robot (prosp_suppression_inbox.reason). */
export const HANDOFF_REASONS = [
  "opposition",
  "refusal",
  "doubt",
  "erasure",
  "limitation",
  "consent_withdrawal",
  "manual",
] as const satisfies readonly SuppressionReason[];
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

/** The site paths that hand an address off (prosp_suppression_inbox.origin). */
export const HANDOFF_ORIGINS = [
  "site_erasure",
  "site_gdpr_request",
  "site_contact_message",
  "admin_manual",
  "admin_override",
  "admin_exclude",
  "rights_request",
] as const satisfies readonly SuppressionOrigin[];
export type HandoffOrigin = (typeof HANDOFF_ORIGINS)[number];

/** A hand-off row: waiting for the robot, recorded in the list, forwarded to the sequencer. */
export const HANDOFF_STATUSES = ["pending", "registered", "forwarded"] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

/**
 * A sealed address as server/exclusionHandoff.ts writes it, and as the
 * inbox CHECK accepts it: `v1.` then the ephemeral X25519 public key (32
 * bytes), the 12-byte IV and the ciphertext followed by its 16-byte tag,
 * each in base64url without padding. sealForRobot seals at least 2 bytes,
 * so the last part holds at least 18 bytes (24 characters); a single byte
 * would give 17 bytes (23 characters), which this pattern refuses.
 */
export const SEALED_ADDRESS_PATTERN =
  "^v1\\.[A-Za-z0-9_-]{43}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{24,}$";
export const SEALED_ADDRESS_MAX_LENGTH = 1024;

/** The robot's alert kinds (prosp_alerts.kind, design § 6.6). */
export const ALERT_KINDS = [
  "general_stop",
  "settings_unreadable",
  "configuration_incomplete",
  "reconciliation_gap",
  "reconciliation_unavailable",
  "message_not_sent",
  "sequencer_unconfigured",
  "region_violation",
  "complaint",
  "recipient_mismatch",
  "pushed_not_sent_at_deadline",
  "pushed_message_contact_erased",
  "configuration_refused",
  "role_check_failed",
  "pepper_mismatch",
  "handoff_unreadable",
  "job_quarantined",
  "opposition_forward_failed",
  "push_failed",
  "inbox_stale",
  "import_refused",
  "contacts_near_deadline",
  "day28_incomplete",
  "spend_80",
  "spend_100",
  "spend_counter_unavailable",
  "ai_billing_unavailable",
  "tos_blocked_domain",
  "reply_received",
  "other_contact_active",
  "country_closed_pushed_messages",
  "exclusion_bypass_attempt",
  "fill_rate_low",
  "compliance_counter",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/**
 * The kinds also sent at once on the robot's own urgent channel (decision
 * 22): the list of design § 6.6, plus handoff_unreadable, which § 7.5.2
 * calls an urgent alert (a hand-off the robot cannot open is an opposition
 * it cannot record).
 */
export const URGENT_ALERT_KINDS = [
  "general_stop",
  "reconciliation_gap",
  "message_not_sent",
  "recipient_mismatch",
  "region_violation",
  "complaint",
  "pepper_mismatch",
  "handoff_unreadable",
  "role_check_failed",
  "configuration_refused",
  "opposition_forward_failed",
  "compliance_counter",
  "exclusion_bypass_attempt",
  "push_failed",
] as const satisfies readonly AlertKind[];
export type UrgentAlertKind = (typeof URGENT_ALERT_KINDS)[number];

/** Severity of an alert row: urgent exactly for URGENT_ALERT_KINDS (a CHECK of prosp_alerts). */
export const ALERT_SEVERITIES = ["urgent", "warning"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/**
 * The version of the prospection schema this code needs. The core gate
 * refuses below ROBOT_CORE_SCHEMA_VERSION (the opposition lane cannot run),
 * the full gate below ROBOT_SCHEMA_VERSION (only the gated work stops).
 * prosp_settings.schema_version is seeded by migration 0007 and never
 * decreases (settings_guard).
 */
export const ROBOT_CORE_SCHEMA_VERSION = 1;
export const ROBOT_SCHEMA_VERSION = 1;

/**
 * The prefixes of the public references of the prospection schema, each
 * followed by 12 characters of the unambiguous alphabet of
 * server/_core/secureReference.ts (prospection.new_reference in SQL).
 */
export const REFERENCE_PREFIXES = [
  "ETAB-",
  "CTC-",
  "MSG-",
  "OPP-",
  "SRC-",
  "IMP-",
  "EVD-",
  "ALR-",
  "AIC-",
  "REC-",
  "RGT-",
] as const;
export type ReferencePrefix = (typeof REFERENCE_PREFIXES)[number];
export const REFERENCE_RANDOM_LENGTH = 12;
/** The pattern of a reference of this prefix, as the CHECK constraints write it. */
export const referencePattern = (prefix: ReferencePrefix) =>
  `^${prefix}[A-HJ-NP-Z2-9]{${REFERENCE_RANDOM_LENGTH}}$`;

/** Error and refusal columns hold codes only, never a value (design § 5.1.2). */
export const ERROR_CODE_PATTERN = "^[a-z0-9_:.-]{0,80}$";

/** A jurisdiction of a country rule: an ISO country, optionally a zone (`AE-DIFC`). */
export const JURISDICTION_PATTERN = "^[A-Z]{2}(-[A-Z0-9]{2,6})?$";

/** prosp_country_rules.status: only an active version allows contacts and sending. */
export const COUNTRY_RULE_STATUSES = [
  "active",
  "blocked",
  "to_review",
] as const;
export type CountryRuleStatus = (typeof COUNTRY_RULE_STATUSES)[number];

/** The B2B email regime of a jurisdiction, from the lawyer's table. */
export const B2B_EMAIL_REGIMES = [
  "opt_in",
  "opt_out_with_info",
  "soft_opt_in",
  "unknown_block",
] as const;
export type B2bEmailRegime = (typeof B2B_EMAIL_REGIMES)[number];

/**
 * The regimes under which a first message may be sent without a recorded
 * consent (v_current_country_rules.sendable). The pilot stores no consent,
 * so an opt-in jurisdiction is never sendable.
 */
export const SENDABLE_B2B_EMAIL_REGIMES = [
  "opt_out_with_info",
  "soft_opt_in",
] as const satisfies readonly B2bEmailRegime[];

/** prosp_sources.kind: lists only, never a CV database or a social network. */
export const SOURCE_KINDS = [
  "partner_list",
  "official_list",
  "open_data",
  "event_list",
  "manual_list",
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** A source name may not suggest candidates, CVs or LinkedIn (CHECK of prosp_sources.name, case ignored). */
export const FORBIDDEN_SOURCE_NAME_PATTERN =
  "(^|[^a-z])(cv|curriculum|candidat|candidate|recrutement|recruitment|linkedin)s?([^a-z]|$)";

export const IMPORT_KINDS = [
  "establishments",
  "contacts",
  "oppositions",
  "exclusion_backup",
] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

export const IMPORT_STATUSES = [
  "uploaded",
  "processing",
  "done",
  "refused",
] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

/** Raw size of an uploaded CSV (zod, then this CHECK), in UTF-8 bytes. */
export const IMPORT_CSV_MAX_BYTES = 600_000;

/** Legal entities only: an establishment is never a natural person. */
export const ESTABLISHMENT_TYPES = [
  "university_hospital",
  "general_hospital",
  "clinic",
  "dialysis_center",
  "rehabilitation_center",
  "medical_center",
  "laboratory",
  "imaging_center",
  "nursing_home",
  "hospital_group",
  "school",
  "public_body",
  "company",
  "association",
] as const;
export type EstablishmentType = (typeof ESTABLISHMENT_TYPES)[number];

/** The robot's circuit for an establishment (cahier, prosp_establishments.pipeline_state). */
export const PIPELINE_STATES = [
  "new",
  "read",
  "extracted",
  "deduplicated",
  "qualified",
  "blocked",
  "quarantine",
  "contact_found",
  "in_sequence",
  "replied",
  "done",
  "excluded",
] as const;
export type PipelineState = (typeof PIPELINE_STATES)[number];
/** The states in which no message to the establishment may be approved or queued (send_allowed). */
export const UNSENDABLE_PIPELINE_STATES = [
  "excluded",
  "quarantine",
] as const satisfies readonly PipelineState[];

/** What the page reader may do on the establishment's site. */
export const SITE_ACCESS_STATES = [
  "unchecked",
  "allowed",
  "robots_disallowed",
  "tdm_reserved",
  "terms_blocked",
  "site_blocked",
] as const;
export type SiteAccessState = (typeof SITE_ACCESS_STATES)[number];

/** Why a page was read, or not (prosp_documents.access_decision). */
export const DOCUMENT_ACCESS_DECISIONS = [
  "allowed",
  "robots_disallowed",
  "tdm_reserved",
  "terms_blocked",
  "address_refused",
  "http_error",
  "unreachable",
] as const;
export type DocumentAccessDecision = (typeof DOCUMENT_ACCESS_DECISIONS)[number];
export const DOCUMENT_TEXT_MAX_CHARS = 200_000;
export const DOCUMENT_TEXT_MAX_DAYS = 90;
/**
 * What became of a page the reader considered (prosp_documents.outcome), the
 * last column of the reading journal: URL, date, hash, access decision,
 * outcome. A code column of the database (codes only, like the error
 * columns); the reader writes only these values. Only `stored` keeps a text.
 * `not_read`: no request was sent (the access decision says why); every
 * other outcome cost one request to the site, and counts in its page budget.
 */
export const DOCUMENT_OUTCOMES = [
  "stored",
  "empty",
  "not_read",
  "reserved",
  "hidden_text",
  "tag_imitation",
  "too_complex",
  "too_large",
  "content_type",
  "pdf_disabled",
  "pdf_unavailable",
  "pdf_refused",
  "http_error",
  "unreachable",
  "refused",
  "terms_checked",
  "terms_prohibition",
  "terms_unverified",
] as const;
export type DocumentOutcome = (typeof DOCUMENT_OUTCOMES)[number];

export const CONTACT_KINDS = ["person", "generic_mailbox"] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

export const EMAIL_STATUSES = [
  "unverified",
  "valid",
  "accept_all",
  "risky",
  "invalid",
  "bounced",
] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

export const CONTACT_STATUSES = [
  "new",
  "in_sequence",
  "replied",
  "bounced",
  "do_not_contact",
  "erased",
] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];
/** The contacts that count towards the two active contacts of an establishment. */
export const ACTIVE_CONTACT_STATUSES = [
  "new",
  "in_sequence",
  "replied",
] as const satisfies readonly ContactStatus[];
export const MAX_ACTIVE_CONTACTS_PER_ESTABLISHMENT = 2;
/** Contacts are kept 3 years from collection or from their last inbound message. */
export const CONTACT_RETENTION_YEARS = 3;

/** Why erase_contact erased a contact (journal line contact_erased). */
export const ERASURE_REASONS = [
  "day28",
  "opposition",
  "erasure",
  "rights_request",
  "unsubscribe",
  "complaint",
  "retention",
  "manual",
] as const;
export type ErasureReason = (typeof ERASURE_REASONS)[number];

/**
 * Why prospection.send_allowed() refuses a message, at its approval or when
 * the robot queues it (raised as `send_refused:<code>`).
 */
export const SEND_REFUSAL_CODES = [
  "stage",
  "approval_missing",
  "recipient_changed",
  "settings_unreadable",
  "general_stop",
  "contact_missing",
  "contact_status",
  "email_missing",
  "email_not_valid",
  "suppressed_email",
  "suppressed_domain",
  "suppressed_establishment_domain",
  "establishment_missing",
  "establishment_blocked",
  "country_rule_not_current",
  "country_not_sendable",
  "contact_kind_not_allowed",
  "reconciliation_stale",
] as const;
export type SendRefusalCode = (typeof SEND_REFUSAL_CODES)[number];

export const MESSAGE_LANGUAGES = ["fr", "en"] as const;
export type MessageLanguage = (typeof MESSAGE_LANGUAGES)[number];

export const MESSAGE_STATUSES = [
  "draft",
  "approved",
  "rejected",
  "queued",
  "pushed",
  "sent",
  "cancelled",
  "failed",
] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
/** A contact has at most one message in another status (prosp_messages_one_live_per_contact). */
export const CLOSED_MESSAGE_STATUSES = [
  "rejected",
  "cancelled",
  "failed",
] as const satisfies readonly MessageStatus[];
/** The statuses that lock the recipient of a contact (contacts_guard, recipient_locked). */
export const RECIPIENT_LOCKING_STATUSES = [
  "approved",
  "queued",
  "pushed",
] as const satisfies readonly MessageStatus[];

export const MESSAGE_SUBJECT_MAX_CHARS = 160;
export const MESSAGE_BODY_MAX_CHARS = 4000;
/** What erasure leaves of a message's subject and body (OD-27); its hash is kept. */
export const ERASED_CONTENT_MARKER = "[contenu effacé]";

/** The validator's coded reasons for a refusal. */
export const REJECTION_REASONS = [
  "fait_faux",
  "ton",
  "mauvaise_personne",
  "juridique",
  "autre",
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

export const MESSAGE_EVENT_TYPES = [
  "sent",
  "delivered",
  "bounced",
  "complained",
  "unsubscribed",
  "replied",
  "failed",
  "stopped",
] as const;
export type MessageEventType = (typeof MESSAGE_EVENT_TYPES)[number];
export const MESSAGE_EVENT_CHANNELS = ["webhook", "poll"] as const;
export type MessageEventChannel = (typeof MESSAGE_EVENT_CHANNELS)[number];

/** The robot's queued work; oppositions are never a job of their own but the inbox. */
export const JOB_TYPES = [
  "import_oppositions",
  "import_data",
  "read_site",
  "extract",
] as const;
export type JobType = (typeof JOB_TYPES)[number];
export const JOB_STATUSES = [
  "pending",
  "running",
  "done",
  "quarantined",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const JOB_MAX_ATTEMPTS = 3;

/** AI calls: a reservation in cents before the call, then its result. */
export const AI_CALL_PURPOSES = ["extraction"] as const;
export type AiCallPurpose = (typeof AI_CALL_PURPOSES)[number];
export const AI_CALL_STATUSES = [
  "reserved",
  "completed",
  "failed",
  "released",
  "expired",
] as const;
export type AiCallStatus = (typeof AI_CALL_STATUSES)[number];
export const AI_RESERVATION_MAX_CENTS = 500;
/** A reservation not completed by then counts at its reserved amount (expired). */
export const AI_RESERVATION_TTL_MINUTES = 15;
/**
 * Where a settled call's cost_cents comes from: the tokens the gateway
 * reported, priced by ROBOT_AI_PRICES (in the caps' currency), or, without
 * them, the reserved amount kept. The gateway's own figure, in US dollars,
 * is kept apart (cost_micro_usd) for the monthly invoice check (EX-M16-02).
 */
export const AI_COST_SOURCES = ["prices", "reserved"] as const;
export type AiCostSource = (typeof AI_COST_SOURCES)[number];

/** The facts the extraction may record, each with its exact quote. */
export const EVIDENCE_FIELDS = [
  "establishment_name",
  "establishment_type",
  "specialty",
  "bed_count",
  "accreditation",
  "working_language",
  "address",
  "switchboard_phone",
  "website",
  "contact_name",
  "contact_job_title",
  "contact_email",
  "recruitment_need",
] as const;
export type EvidenceField = (typeof EVIDENCE_FIELDS)[number];
/**
 * The facts about a person: always attached to their contact row, so that
 * erase_contact reaches them (value and excerpt become the erasure marker).
 */
export const CONTACT_EVIDENCE_FIELDS = [
  "contact_name",
  "contact_job_title",
  "contact_email",
] as const satisfies readonly EvidenceField[];
export const EVIDENCE_STATUSES = [
  "extracted",
  "confirmed",
  "rejected",
  "outdated",
] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];
export const EVIDENCE_EXTRACTORS = ["robot", "admin"] as const;
export type EvidenceExtractor = (typeof EVIDENCE_EXTRACTORS)[number];
export const EVIDENCE_EXCERPT_MAX_CHARS = 300;

export const RECONCILIATION_TRIGGERS = ["daily", "owner_request"] as const;
export type ReconciliationTrigger = (typeof RECONCILIATION_TRIGGERS)[number];
export const RECONCILIATION_OUTCOMES = [
  "running",
  "ok",
  "gap",
  "unavailable",
  "not_applicable",
] as const;
export type ReconciliationOutcome = (typeof RECONCILIATION_OUTCOMES)[number];
/** The outcomes that satisfy the send gate's freshness, when the run started within the window. */
export const FRESH_RECONCILIATION_OUTCOMES = [
  "ok",
  "not_applicable",
] as const satisfies readonly ReconciliationOutcome[];
export const RECONCILIATION_FRESHNESS_HOURS = 26;

/** Who wrote a journal line. A robot session writes robot or system, a site session admin only. */
export const AUDIT_ACTOR_KINDS = ["robot", "system", "admin"] as const;
export type AuditActorKind = (typeof AUDIT_ACTOR_KINDS)[number];

/** The actions of the append-only journal (design § 6.7). */
export const AUDIT_ACTIONS = [
  "stop_triggered",
  "stop_lifted",
  "settings_changed",
  "caps_changed",
  "country_rule_added",
  "country_closed",
  "pepper_check_written",
  "source_created",
  "source_terms_reviewed",
  "import_uploaded",
  "import_processed",
  "import_refused",
  "job_quarantined",
  "job_retried",
  "page_read",
  "facts_extracted",
  "fact_confirmed",
  "fact_rejected",
  "facts_outdated",
  "message_drafted",
  "message_corrected",
  "message_approved",
  "message_rejected",
  "message_queued",
  "message_pushed",
  "message_cancelled",
  "message_failed",
  "message_event",
  "contact_excluded",
  "contact_erased",
  "opposition_recorded",
  "opposition_forwarded",
  "opposition_handed_off",
  "opposition_override",
  "sequencer_paused",
  "reconciliation_run",
  "reconciliation_requested",
  "reconciliation_gap_acknowledged",
  "rights_lookup",
  "rights_exported",
  "rights_erasure_requested",
  "purge_day28",
  "purge_contacts",
  "purge_pages",
  "alert_resolved",
  "journal_exported",
  "exclusions_exported",
  "compliance_check",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
/**
 * The actions only one side can perform in the database (grants, per-actor
 * transitions, robot-only or site-only functions): audit_chain refuses them
 * from a session of the other side, so a line cannot claim the other's act.
 */
export const SITE_ONLY_AUDIT_ACTIONS = [
  "stop_lifted",
  "settings_changed",
  "caps_changed",
  "country_rule_added",
  "country_closed",
  "source_created",
  "source_terms_reviewed",
  "import_uploaded",
  "fact_confirmed",
  "fact_rejected",
  "message_drafted",
  "message_corrected",
  "message_approved",
  "message_rejected",
  "opposition_handed_off",
  "opposition_override",
  "reconciliation_requested",
  "reconciliation_gap_acknowledged",
  "rights_lookup",
  "rights_exported",
  "rights_erasure_requested",
  "alert_resolved",
  "journal_exported",
  "job_retried",
  "exclusions_exported",
] as const satisfies readonly AuditAction[];
export const ROBOT_ONLY_AUDIT_ACTIONS = [
  "pepper_check_written",
  "import_processed",
  "page_read",
  "message_queued",
  "message_pushed",
  "message_failed",
  "message_event",
  "contact_erased",
  "opposition_recorded",
  "opposition_forwarded",
  "sequencer_paused",
  "reconciliation_run",
  "purge_day28",
  "purge_contacts",
  "purge_pages",
] as const satisfies readonly AuditAction[];

/** What a journal line is about. */
export const AUDIT_ENTITY_TYPES = [
  "settings",
  "country_rule",
  "source",
  "import",
  "job",
  "establishment",
  "contact",
  "document",
  "evidence",
  "message",
  "suppression",
  "handoff",
  "rights_lookup",
  "reconciliation",
  "alert",
  "ai_call",
  "journal",
] as const;
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];
/** opposition_override keeps the owner's written reason, at most this long and without `@`. */
export const AUDIT_OVERRIDE_REASON_MAX_CHARS = 200;
export const AUDIT_METADATA_MAX_BYTES = 2048;

/**
 * The codes of the findings the robot precomputes in prosp_status.findings
 * (design § 8.4). Each has its French wording in statusFindingLabel
 * (shared/prospection/labels.ts); the robot can emit no other code.
 */
export const STATUS_FINDING_CODES = [
  "general_stop",
  "urgent_alert",
  "alerts_open",
  "spend_80",
  "spend_100",
  "reconciliation_stale",
  "approved_not_pushed",
  "draft_waiting",
  "contacts_near_deadline",
  "day28_incomplete",
  "pushed_not_sent",
  "jobs_quarantined",
  "chain_broken",
  "compliance_counter",
  // AI calls answered without a reported provider in the last 30 days (I8: region_verified false).
  "ai_region_unverified",
] as const;
export type StatusFindingCode = (typeof STATUS_FINDING_CODES)[number];

/**
 * The daily compliance counters (design § 7.9), written by the robot in
 * prosp_status.compliance and shown by the site. A message newly counted
 * by one of the sending counters stops the robot, once per message (it
 * also reveals a disabled trigger); the counts cover the whole history.
 */
export const COMPLIANCE_COUNTERS = [
  "sent_without_matching_approval",
  "sent_to_suppressed",
  "sent_to_blocked_country",
  "uninformed_over_one_month",
  "kept_past_retention",
] as const;
export type ComplianceCounter = (typeof COMPLIANCE_COUNTERS)[number];
export const STOPPING_COMPLIANCE_COUNTERS = [
  "sent_without_matching_approval",
  "sent_to_suppressed",
  "sent_to_blocked_country",
] as const satisfies readonly ComplianceCounter[];

/** At most one first message and two follow-ups per sequence (EX-M11-03). */
export const MAX_AUTOMATED_MESSAGES_PER_SEQUENCE = 3;

/**
 * Ce que l'effacement RGPD du site a fait de la transmission scellée au
 * robot, pour une adresse contact d'au moins une mission employeur
 * (server/prospectionAdmin/handoff.ts). Le site l'affiche par
 * PROSPECTION_HAND_OFF_LABELS (labels.ts).
 */
export type ProspectionHandOff =
  | "queued"
  | "patient_address_manual"
  | "schema_missing"
  | "not_configured"
  | "not_applicable";
