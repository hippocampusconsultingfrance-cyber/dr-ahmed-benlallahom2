import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  char,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  serial,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import {
  AI_CALL_PURPOSES,
  AI_CALL_STATUSES,
  AI_COST_SOURCES,
  AI_RESERVATION_MAX_CENTS,
  ALERT_KINDS,
  ALERT_SEVERITIES,
  AUDIT_ACTIONS,
  AUDIT_ACTOR_KINDS,
  AUDIT_ENTITY_TYPES,
  AUDIT_METADATA_MAX_BYTES,
  AUDIT_OVERRIDE_REASON_MAX_CHARS,
  B2B_EMAIL_REGIMES,
  CLOSED_MESSAGE_STATUSES,
  CONTACT_EVIDENCE_FIELDS,
  CONTACT_KINDS,
  CONTACT_STATUSES,
  COUNTRY_RULE_STATUSES,
  DOCUMENT_ACCESS_DECISIONS,
  DOCUMENT_TEXT_MAX_CHARS,
  DOCUMENT_TEXT_MAX_DAYS,
  EMAIL_STATUSES,
  ERASED_CONTENT_MARKER,
  ERROR_CODE_PATTERN,
  ESTABLISHMENT_TYPES,
  EVIDENCE_EXCERPT_MAX_CHARS,
  EVIDENCE_EXTRACTORS,
  EVIDENCE_FIELDS,
  EVIDENCE_STATUSES,
  FORBIDDEN_SOURCE_NAME_PATTERN,
  HANDOFF_ORIGINS,
  HANDOFF_REASONS,
  HANDOFF_STATUSES,
  IMPORT_CSV_MAX_BYTES,
  IMPORT_KINDS,
  IMPORT_STATUSES,
  JOB_MAX_ATTEMPTS,
  JOB_STATUSES,
  JOB_TYPES,
  JURISDICTION_PATTERN,
  MESSAGE_BODY_MAX_CHARS,
  MESSAGE_EVENT_CHANNELS,
  MESSAGE_EVENT_TYPES,
  MESSAGE_LANGUAGES,
  MESSAGE_STATUSES,
  PIPELINE_STATES,
  RECONCILIATION_OUTCOMES,
  RECONCILIATION_TRIGGERS,
  REJECTION_REASONS,
  SEALED_ADDRESS_MAX_LENGTH,
  SEALED_ADDRESS_PATTERN,
  SITE_ACCESS_STATES,
  SOURCE_KINDS,
  SUPPRESSION_ORIGINS,
  SUPPRESSION_REASONS,
  SUPPRESSION_SCOPES,
  URGENT_ALERT_KINDS,
  referencePattern,
  type ReferencePrefix,
} from "../shared/prospection/constants";
import { ACKABLE_GAP_KINDS } from "../shared/prospection/reconciliation";

/*
 * Schéma « prospection » du robot (design § 5.3), à part du site : ce fichier
 * est la seconde source de drizzle-kit (drizzle.config.ts), et ses tables
 * vivent dans le schéma PostgreSQL `prospection`, jamais dans `public`.
 * Migrations : drizzle/pg/0006_prospection_schema.sql (générée) et
 * 0007_prospection_roles_rules.sql (rôles, droits, déclencheurs, fonctions).
 *
 * Conventions, volontairement différentes de celles du site :
 *  - dates en `timestamptz`, mises à jour par le déclencheur touch_updated_at
 *    (aucun $onUpdate de Drizzle) ;
 *  - listes fermées en `varchar` + CHECK, écrites à partir de
 *    shared/prospection/constants.ts (le test database.pg compare chaque
 *    CHECK de la base à sa liste) ;
 *  - colonnes d'erreur réduites à des codes, jamais une valeur ;
 *  - références publiques `PRÉFIXE` + 12 caractères (secureReference, ou
 *    prospection.new_reference en SQL) ;
 *  - adresses enregistrées normalisées (shared/prospection/normalize.ts) ;
 *    la langue d'un message s'appelle `message_language`, pour que les
 *    requêtes du site ne réveillent jamais server/languageColumns.ts.
 * Les droits de chaque rôle sur chaque table : server/robot/testing/rightsMatrix.ts.
 */
export const prospection = pgSchema("prospection");

const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" });

const quoted = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** CHECK keeping a column within a closed list: `<table>_<column>_check`. */
function listCheck(
  table: string,
  column: string,
  values: readonly string[],
  { nullable = false }: { nullable?: boolean } = {}
) {
  const list = `"${column}" IN (${values.map(quoted).join(", ")})`;
  return check(
    `${table}_${column}_check`,
    sql.raw(nullable ? `"${column}" IS NULL OR ${list}` : list)
  );
}

/** CHECK of a reference column: `<table>_reference_check`. */
function referenceCheck(table: string, prefix: ReferencePrefix) {
  return check(
    `${table}_reference_check`,
    sql.raw(`"reference" ~ ${quoted(referencePattern(prefix))}`)
  );
}

/** CHECK of a code-only column: `<table>_<column>_check`. */
function codeCheck(table: string, column: string) {
  return check(
    `${table}_${column}_check`,
    sql.raw(`"${column}" ~ ${quoted(ERROR_CODE_PATTERN)}`)
  );
}

/** A small jsonb column without any address (`@` refused) and of bounded size. */
function jsonCheck(
  table: string,
  column: string,
  maxBytes: number,
  { noAddress = true }: { noAddress?: boolean } = {}
) {
  const size = `pg_column_size("${column}") <= ${maxBytes}`;
  return check(
    `${table}_${column}_check`,
    sql.raw(noAddress ? `${size} AND "${column}"::text !~ '@'` : size)
  );
}

const FINGERPRINT = "^[0-9a-f]{64}$";
const SOURCE_REF = "^[A-Za-z0-9-]{1,40}$";

// ---------------------------------------------------------------------------
// Réglages, état précalculé, règles pays, sources, imports.

/** Une seule ligne, créée ARRÊTÉE par 0007, plafonds à 0 (OD-16). */
export const prospSettings = prospection.table(
  "prosp_settings",
  {
    id: smallint("id").primaryKey(),
    generalStop: boolean("general_stop").notNull().default(true),
    stopReason: varchar("stop_reason", { length: 500 }).notNull(),
    stoppedBy: varchar("stopped_by", { length: 160 }).notNull(),
    stoppedAt: timestamptz("stopped_at").notNull().defaultNow(),
    liftReason: varchar("lift_reason", { length: 500 }),
    liftedBy: varchar("lifted_by", { length: 128 }),
    liftedAt: timestamptz("lifted_at"),
    monthlyCapCents: integer("monthly_cap_cents").notNull().default(0),
    dailyCapCents: integer("daily_cap_cents").notNull().default(0),
    establishmentCapCents: integer("establishment_cap_cents")
      .notNull()
      .default(0),
    softCapPercent: smallint("soft_cap_percent").notNull().default(80),
    infoDeadlineDays: smallint("info_deadline_days").notNull().default(28),
    day28WritesSuppression: boolean("day28_writes_suppression")
      .notNull()
      .default(true),
    maxPagesPerEstablishment: smallint("max_pages_per_establishment")
      .notNull()
      .default(10),
    // Robot dormant à l'installation : aucun envoi tant que le propriétaire ne l'a pas réglé.
    dailyPushCap: smallint("daily_push_cap").notNull().default(0),
    // Europe/Paris.
    sequencerSendWindow: jsonb("sequencer_send_window")
      .notNull()
      .default({ days: [1, 2, 3, 4, 5], start: "08:00", end: "19:00" }),
    silenceMarginMinutes: smallint("silence_margin_minutes")
      .notNull()
      .default(240),
    extractionMinFillPercent: smallint("extraction_min_fill_percent")
      .notNull()
      .default(30),
    authorizedReferences: text("authorized_references")
      .array()
      .notNull()
      .default(sql`'{}'`),
    senderSignature: varchar("sender_signature", { length: 500 }),
    rightsContactEmail: varchar("rights_contact_email", { length: 320 }),
    sequencerCampaigns: jsonb("sequencer_campaigns").notNull().default({}),
    sequencerCursor: varchar("sequencer_cursor", { length: 200 }),
    sequencerPolledAt: timestamptz("sequencer_polled_at"),
    sequencerPausedAt: timestamptz("sequencer_paused_at"),
    reconciliationRequestedAt: timestamptz("reconciliation_requested_at"),
    reconciliationRequestedBy: varchar("reconciliation_requested_by", {
      length: 128,
    }),
    pepperCheck: char("pepper_check", { length: 64 }),
    schemaVersion: smallint("schema_version").notNull().default(1),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  () => [
    check("prosp_settings_id_check", sql.raw(`"id" = 1`)),
    check(
      "prosp_settings_monthly_cap_cents_check",
      sql.raw(`"monthly_cap_cents" >= 0`)
    ),
    check(
      "prosp_settings_daily_cap_cents_check",
      sql.raw(`"daily_cap_cents" >= 0`)
    ),
    check(
      "prosp_settings_establishment_cap_cents_check",
      sql.raw(`"establishment_cap_cents" >= 0`)
    ),
    check(
      "prosp_settings_soft_cap_percent_check",
      sql.raw(`"soft_cap_percent" BETWEEN 50 AND 100`)
    ),
    check(
      "prosp_settings_info_deadline_days_check",
      sql.raw(`"info_deadline_days" BETWEEN 1 AND 30`)
    ),
    check(
      "prosp_settings_max_pages_per_establishment_check",
      sql.raw(`"max_pages_per_establishment" BETWEEN 1 AND 10`)
    ),
    check(
      "prosp_settings_daily_push_cap_check",
      sql.raw(`"daily_push_cap" BETWEEN 0 AND 200`)
    ),
    check(
      "prosp_settings_silence_margin_minutes_check",
      sql.raw(`"silence_margin_minutes" BETWEEN 30 AND 2880`)
    ),
    check(
      "prosp_settings_extraction_min_fill_percent_check",
      sql.raw(`"extraction_min_fill_percent" BETWEEN 0 AND 100`)
    ),
    check(
      "prosp_settings_caps_order_check",
      sql.raw(
        `"daily_cap_cents" <= "monthly_cap_cents" AND "establishment_cap_cents" <= "daily_cap_cents"`
      )
    ),
    check(
      "prosp_settings_lift_check",
      sql.raw(
        `"general_stop" OR ("lifted_by" IS NOT NULL AND char_length(btrim("lift_reason")) >= 10)`
      )
    ),
    check(
      "prosp_settings_pepper_check_check",
      sql.raw(`"pepper_check" IS NULL OR "pepper_check" ~ '${FINGERPRINT}'`)
    ),
  ]
);

/** Calculé par le robot, lu par le bilan quotidien et le panneau du site. */
export const prospStatus = prospection.table(
  "prosp_status",
  {
    id: smallint("id").primaryKey(),
    heartbeatAt: timestamptz("heartbeat_at"),
    dailyAt: timestamptz("daily_at"),
    // [{ code, count?, since? }]
    findings: jsonb("findings").notNull().default([]),
    compliance: jsonb("compliance").notNull().default({}),
    chainHead: char("chain_head", { length: 16 }),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  () => [
    check("prosp_status_id_check", sql.raw(`"id" = 1`)),
    jsonCheck("prosp_status", "findings", 4096),
    check(
      "prosp_status_findings_array_check",
      sql.raw(`jsonb_typeof("findings") = 'array'`)
    ),
    jsonCheck("prosp_status", "compliance", 2048, { noAddress: false }),
  ]
);

/** Versionnées, jamais modifiées : fermer un pays ajoute une version bloquée. */
export const prospCountryRules = prospection.table(
  "prosp_country_rules",
  {
    id: serial("id").primaryKey(),
    jurisdiction: varchar("jurisdiction", { length: 10 }).notNull(),
    version: integer("version").notNull(),
    status: varchar("status", { length: 12 }).notNull(),
    b2bEmailRegime: varchar("b2b_email_regime", { length: 20 }).notNull(),
    genericEmailAllowed: boolean("generic_email_allowed")
      .notNull()
      .default(false),
    namesAllowed: boolean("names_allowed").notNull().default(false),
    legalNote: varchar("legal_note", { length: 1000 }).notNull(),
    reviewedBy: varchar("reviewed_by", { length: 160 }),
    reviewedAt: timestamptz("reviewed_at"),
    createdBy: varchar("created_by", { length: 160 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  table => [
    unique("prosp_country_rules_version_unique").on(
      table.jurisdiction,
      table.version
    ),
    check(
      "prosp_country_rules_jurisdiction_check",
      sql.raw(`"jurisdiction" ~ ${quoted(JURISDICTION_PATTERN)}`)
    ),
    listCheck("prosp_country_rules", "status", COUNTRY_RULE_STATUSES),
    listCheck("prosp_country_rules", "b2b_email_regime", B2B_EMAIL_REGIMES),
    check(
      "prosp_country_rules_active_check",
      sql.raw(
        `"status" <> 'active' OR ("reviewed_at" IS NOT NULL AND "reviewed_by" IS NOT NULL AND "b2b_email_regime" <> 'unknown_block')`
      )
    ),
  ]
);

/** Le registre des sources : jamais un fichier de CV ni un réseau social. */
export const prospSources = prospection.table(
  "prosp_sources",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    name: varchar("name", { length: 120 }).notNull().unique(),
    kind: varchar("kind", { length: 20 }).notNull(),
    publicLabel: varchar("public_label", { length: 200 }).notNull(),
    licenseTerms: varchar("license_terms", { length: 2000 }).notNull(),
    termsOk: boolean("terms_ok").notNull().default(false),
    termsReviewedBy: varchar("terms_reviewed_by", { length: 160 }),
    termsReviewedAt: timestamptz("terms_reviewed_at"),
    createdBy: varchar("created_by", { length: 160 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  () => [
    referenceCheck("prosp_sources", "SRC-"),
    check(
      "prosp_sources_name_check",
      sql.raw(`"name" !~* ${quoted(FORBIDDEN_SOURCE_NAME_PATTERN)}`)
    ),
    listCheck("prosp_sources", "kind", SOURCE_KINDS),
    check(
      "prosp_sources_terms_check",
      sql.raw(
        `NOT "terms_ok" OR ("terms_reviewed_at" IS NOT NULL AND "terms_reviewed_by" IS NOT NULL)`
      )
    ),
  ]
);

/** Un fichier CSV déposé ; son texte est effacé une fois traité. */
export const prospImportFiles = prospection.table(
  "prosp_import_files",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    kind: varchar("kind", { length: 20 }).notNull(),
    sourceId: integer("source_id"),
    fileSha256: char("file_sha256", { length: 64 }).notNull(),
    csvText: text("csv_text"),
    status: varchar("status", { length: 12 }).notNull().default("uploaded"),
    rowCount: integer("row_count"),
    acceptedCount: integer("accepted_count"),
    refusedCount: integer("refused_count"),
    refusalSummary: jsonb("refusal_summary").notNull().default({}),
    uploadedBy: varchar("uploaded_by", { length: 128 }).notNull(),
    uploadedAt: timestamptz("uploaded_at").notNull().defaultNow(),
    processedAt: timestamptz("processed_at"),
  },
  table => [
    foreignKey({
      name: "prosp_import_files_source_id_fk",
      columns: [table.sourceId],
      foreignColumns: [prospSources.id],
    }),
    unique("prosp_import_files_file_unique").on(table.kind, table.fileSha256),
    referenceCheck("prosp_import_files", "IMP-"),
    listCheck("prosp_import_files", "kind", IMPORT_KINDS),
    listCheck("prosp_import_files", "status", IMPORT_STATUSES),
    check(
      "prosp_import_files_csv_text_check",
      sql.raw(
        `"csv_text" IS NULL OR octet_length("csv_text") <= ${IMPORT_CSV_MAX_BYTES}`
      )
    ),
    check(
      "prosp_import_files_source_check",
      sql.raw(`"kind" = 'exclusion_backup' OR "source_id" IS NOT NULL`)
    ),
    check(
      "prosp_import_files_processed_check",
      sql.raw(`"status" NOT IN ('done', 'refused') OR "csv_text" IS NULL`)
    ),
    jsonCheck("prosp_import_files", "refusal_summary", 4096),
  ]
);

// ---------------------------------------------------------------------------
// Établissements, contacts, pages lues, appels IA, preuves.

/** Une personne morale (jamais une personne physique). */
export const prospEstablishments = prospection.table(
  "prosp_establishments",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 17 }).notNull().unique(),
    name: varchar("name", { length: 200 }).notNull(),
    establishmentType: varchar("establishment_type", { length: 30 }).notNull(),
    jurisdiction: varchar("jurisdiction", { length: 10 }).notNull(),
    city: varchar("city", { length: 120 }),
    websiteUrl: varchar("website_url", { length: 2000 }),
    primaryDomain: varchar("primary_domain", { length: 253 }).unique(),
    domainFingerprint: char("domain_fingerprint", { length: 64 }),
    dedupeKey: varchar("dedupe_key", { length: 200 }).notNull().unique(),
    pipelineState: varchar("pipeline_state", { length: 16 })
      .notNull()
      .default("new"),
    siteAccess: varchar("site_access", { length: 20 })
      .notNull()
      .default("unchecked"),
    failureCount: smallint("failure_count").notNull().default(0),
    sourceId: integer("source_id").notNull(),
    importFileId: integer("import_file_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  table => [
    foreignKey({
      name: "prosp_establishments_source_id_fk",
      columns: [table.sourceId],
      foreignColumns: [prospSources.id],
    }),
    foreignKey({
      name: "prosp_establishments_import_file_id_fk",
      columns: [table.importFileId],
      foreignColumns: [prospImportFiles.id],
    }),
    referenceCheck("prosp_establishments", "ETAB-"),
    listCheck(
      "prosp_establishments",
      "establishment_type",
      ESTABLISHMENT_TYPES
    ),
    check(
      "prosp_establishments_jurisdiction_check",
      sql.raw(`"jurisdiction" ~ ${quoted(JURISDICTION_PATTERN)}`)
    ),
    check(
      "prosp_establishments_primary_domain_check",
      sql.raw(
        `"primary_domain" IS NULL OR ("primary_domain" = lower("primary_domain") AND "domain_fingerprint" ~ '${FINGERPRINT}')`
      )
    ),
    listCheck("prosp_establishments", "pipeline_state", PIPELINE_STATES),
    listCheck("prosp_establishments", "site_access", SITE_ACCESS_STATES),
    check(
      "prosp_establishments_failure_count_check",
      sql.raw(`"failure_count" >= 0`)
    ),
  ]
);

/** Une personne en fonction ou une adresse de service d'un établissement. */
export const prospContacts = prospection.table(
  "prosp_contacts",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    establishmentId: integer("establishment_id").notNull(),
    kind: varchar("kind", { length: 16 }).notNull(),
    firstName: varchar("first_name", { length: 100 }),
    lastName: varchar("last_name", { length: 100 }),
    jobTitle: varchar("job_title", { length: 160 }),
    email: varchar("email", { length: 320 }),
    emailFingerprint: char("email_fingerprint", { length: 64 }),
    domainFingerprint: char("domain_fingerprint", { length: 64 }),
    emailStatus: varchar("email_status", { length: 12 })
      .notNull()
      .default("unverified"),
    sourceId: integer("source_id").notNull(),
    importFileId: integer("import_file_id"),
    sourceUrl: varchar("source_url", { length: 2000 }),
    collectedAt: timestamptz("collected_at").notNull(),
    infoDeadlineAt: timestamptz("info_deadline_at"),
    infoNoticeSentAt: timestamptz("info_notice_sent_at"),
    lastInboundAt: timestamptz("last_inbound_at"),
    status: varchar("status", { length: 16 }).notNull().default("new"),
    countryRuleId: integer("country_rule_id").notNull(),
    // Toujours recalculée par contacts_guard : 3 ans après la collecte ou le
    // dernier message reçu ; la valeur fournie à l'insertion est ignorée.
    retentionUntil: timestamptz("retention_until")
      .notNull()
      .$defaultFn(() => new Date()),
    erasedAt: timestamptz("erased_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  table => [
    foreignKey({
      name: "prosp_contacts_establishment_id_fk",
      columns: [table.establishmentId],
      foreignColumns: [prospEstablishments.id],
    }),
    foreignKey({
      name: "prosp_contacts_source_id_fk",
      columns: [table.sourceId],
      foreignColumns: [prospSources.id],
    }),
    foreignKey({
      name: "prosp_contacts_import_file_id_fk",
      columns: [table.importFileId],
      foreignColumns: [prospImportFiles.id],
    }),
    foreignKey({
      name: "prosp_contacts_country_rule_id_fk",
      columns: [table.countryRuleId],
      foreignColumns: [prospCountryRules.id],
    }),
    index("prosp_contacts_establishment_idx").on(table.establishmentId),
    index("prosp_contacts_email_idx")
      .on(table.email)
      .where(sql`"email" IS NOT NULL`),
    index("prosp_contacts_email_fingerprint_idx").on(table.emailFingerprint),
    index("prosp_contacts_deadline_idx").on(table.status, table.infoDeadlineAt),
    referenceCheck("prosp_contacts", "CTC-"),
    listCheck("prosp_contacts", "kind", CONTACT_KINDS),
    check(
      "prosp_contacts_email_check",
      sql.raw(`"email" IS NULL OR "email" = lower("email")`)
    ),
    check(
      "prosp_contacts_fingerprints_check",
      sql.raw(
        `("email_fingerprint" IS NULL OR "email_fingerprint" ~ '${FINGERPRINT}') AND ("domain_fingerprint" IS NULL OR "domain_fingerprint" ~ '${FINGERPRINT}')`
      )
    ),
    listCheck("prosp_contacts", "email_status", EMAIL_STATUSES),
    listCheck("prosp_contacts", "status", CONTACT_STATUSES),
    check(
      "prosp_contacts_generic_check",
      sql.raw(
        `"kind" = 'person' OR ("first_name" IS NULL AND "last_name" IS NULL)`
      )
    ),
    check(
      "prosp_contacts_deadline_check",
      sql.raw(
        `"kind" <> 'person' OR "status" = 'erased' OR "info_deadline_at" IS NOT NULL`
      )
    ),
    check(
      "prosp_contacts_erased_check",
      sql.raw(
        `"status" <> 'erased' OR ("first_name" IS NULL AND "last_name" IS NULL AND "job_title" IS NULL AND "email" IS NULL AND "email_fingerprint" IS NULL AND "domain_fingerprint" IS NULL AND "source_url" IS NULL AND "erased_at" IS NOT NULL)`
      )
    ),
    check(
      "prosp_contacts_identity_check",
      sql.raw(
        `"status" = 'erased' OR ("email" IS NOT NULL AND "email_fingerprint" IS NOT NULL AND "domain_fingerprint" IS NOT NULL)`
      )
    ),
    check(
      "prosp_contacts_info_deadline_check",
      sql.raw(
        `"info_deadline_at" IS NULL OR "info_deadline_at" <= "collected_at" + interval '30 days'`
      )
    ),
  ]
);

/** Une page lue ; son texte n'est gardé que permis et au plus 90 jours. */
export const prospDocuments = prospection.table(
  "prosp_documents",
  {
    id: serial("id").primaryKey(),
    establishmentId: integer("establishment_id").notNull(),
    url: varchar("url", { length: 2000 }).notNull(),
    finalUrl: varchar("final_url", { length: 2000 }),
    domain: varchar("domain", { length: 253 }).notNull(),
    httpStatus: smallint("http_status"),
    contentType: varchar("content_type", { length: 100 }),
    contentSha256: char("content_sha256", { length: 64 }),
    accessDecision: varchar("access_decision", { length: 20 }).notNull(),
    // Ce qu'est devenue la page (DOCUMENT_OUTCOMES) : une colonne de codes, que le lecteur remplit toujours.
    outcome: varchar("outcome", { length: 40 }),
    textStored: boolean("text_stored").notNull().default(false),
    text: text("text"),
    fetchedAt: timestamptz("fetched_at").notNull(),
    textPurgeAt: timestamptz("text_purge_at").notNull(),
    textPurgedAt: timestamptz("text_purged_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  table => [
    foreignKey({
      name: "prosp_documents_establishment_id_fk",
      columns: [table.establishmentId],
      foreignColumns: [prospEstablishments.id],
    }),
    index("prosp_documents_establishment_idx").on(
      table.establishmentId,
      table.fetchedAt
    ),
    index("prosp_documents_purge_idx").on(table.textPurgeAt),
    listCheck("prosp_documents", "access_decision", DOCUMENT_ACCESS_DECISIONS),
    codeCheck("prosp_documents", "outcome"),
    // Aucun texte pour une page refusée ou écartée : seule une page permise et gardée en a un.
    check(
      "prosp_documents_text_check",
      sql.raw(
        `"text" IS NULL OR ("access_decision" = 'allowed' AND "text_stored" AND "outcome" = 'stored' AND char_length("text") <= ${DOCUMENT_TEXT_MAX_CHARS})`
      )
    ),
    check(
      "prosp_documents_stored_check",
      sql.raw(
        `"outcome" IS NULL OR ("outcome" = 'stored') = ("text_stored" AND "access_decision" = 'allowed')`
      )
    ),
    check(
      "prosp_documents_text_purge_at_check",
      sql.raw(
        `"text_purge_at" <= "fetched_at" + interval '${DOCUMENT_TEXT_MAX_DAYS} days'`
      )
    ),
  ]
);

/** Un appel IA : réservé en centimes avant de partir (reserve_ai_spend), puis son résultat. */
export const prospAiCalls = prospection.table(
  "prosp_ai_calls",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    establishmentId: integer("establishment_id"),
    purpose: varchar("purpose", { length: 20 }).notNull(),
    // Identifiant venu de la configuration (ROBOT_AI_EXTRACTION_MODEL…), jamais du code.
    model: varchar("model", { length: 120 }).notNull(),
    reservedCents: integer("reserved_cents").notNull(),
    costCents: integer("cost_cents"),
    status: varchar("status", { length: 10 }).notNull().default("reserved"),
    generationId: varchar("generation_id", { length: 200 }).unique(),
    servedProvider: varchar("served_provider", { length: 60 }),
    // Le modèle qui a répondu (un secours de ROBOT_AI_FALLBACK_MODELS, peut-être), tel que la passerelle le nomme.
    modelServed: varchar("model_served", { length: 120 }),
    // Chaque fournisseur rapporté dans ROBOT_AI_PROVIDER_ALLOWLIST (true) ; aucun rapporté par la passerelle,
    // ou l'un d'eux hors de la liste (false, avec l'erreur region_violation) ; aucune réponse (null).
    regionVerified: boolean("region_verified"),
    // La version de la consigne envoyée (ENF-21).
    promptVersion: varchar("prompt_version", { length: 40 }),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    // AI_COST_SOURCES : jetons rapportés au prix de ROBOT_AI_PRICES, ou montant réservé gardé.
    costSource: varchar("cost_source", { length: 10 }),
    // Le coût que rapporte la passerelle, en millionièmes de dollar : la comparaison à sa facture (EX-M16-02).
    costMicroUsd: integer("cost_micro_usd"),
    errorCode: varchar("error_code", { length: 80 }),
    reservedAt: timestamptz("reserved_at").notNull().defaultNow(),
    expiresAt: timestamptz("expires_at").notNull(),
    completedAt: timestamptz("completed_at"),
  },
  table => [
    foreignKey({
      name: "prosp_ai_calls_establishment_id_fk",
      columns: [table.establishmentId],
      foreignColumns: [prospEstablishments.id],
    }),
    index("prosp_ai_calls_reserved_idx").on(table.reservedAt),
    index("prosp_ai_calls_establishment_idx").on(table.establishmentId),
    referenceCheck("prosp_ai_calls", "AIC-"),
    listCheck("prosp_ai_calls", "purpose", AI_CALL_PURPOSES),
    listCheck("prosp_ai_calls", "status", AI_CALL_STATUSES),
    check(
      "prosp_ai_calls_reserved_cents_check",
      sql.raw(`"reserved_cents" BETWEEN 1 AND ${AI_RESERVATION_MAX_CENTS}`)
    ),
    check(
      "prosp_ai_calls_cost_cents_check",
      sql.raw(`"cost_cents" IS NULL OR "cost_cents" >= 0`)
    ),
    // Une expression régulière bâtie sur la constante, comme une liste : database.pg compare
    // les listes « IN » une à une, extraction.pg compare celle-ci à AI_COST_SOURCES.
    check(
      "prosp_ai_calls_cost_source_check",
      sql.raw(
        `"cost_source" IS NULL OR "cost_source" ~ ${quoted(`^(?:${AI_COST_SOURCES.join("|")})$`)}`
      )
    ),
    check(
      "prosp_ai_calls_cost_micro_usd_check",
      sql.raw(`"cost_micro_usd" IS NULL OR "cost_micro_usd" >= 0`)
    ),
    // Un identifiant `createur/modele` de la configuration (jamais un « @ » : aucune adresse ici).
    check(
      "prosp_ai_calls_model_served_check",
      sql.raw(`"model_served" ~ '^[A-Za-z0-9._:/-]{1,120}$'`)
    ),
    codeCheck("prosp_ai_calls", "prompt_version"),
    codeCheck("prosp_ai_calls", "error_code"),
  ]
);

/** Un fait retenu, avec sa citation exacte ; jamais confirmé par le robot. */
export const prospEvidence = prospection.table(
  "prosp_evidence",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    establishmentId: integer("establishment_id").notNull(),
    contactId: integer("contact_id"),
    field: varchar("field", { length: 40 }).notNull(),
    value: varchar("value", { length: 500 }).notNull(),
    excerpt: varchar("excerpt", { length: 300 }).notNull(),
    excerptStart: integer("excerpt_start"),
    documentId: integer("document_id"),
    sourceId: integer("source_id"),
    extractor: varchar("extractor", { length: 8 }).notNull(),
    aiCallId: integer("ai_call_id"),
    promptVersion: varchar("prompt_version", { length: 40 }),
    confidence: smallint("confidence"),
    status: varchar("status", { length: 10 }).notNull().default("extracted"),
    confirmedBy: varchar("confirmed_by", { length: 128 }),
    confirmedAt: timestamptz("confirmed_at"),
    capturedAt: timestamptz("captured_at").notNull().defaultNow(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  table => [
    foreignKey({
      name: "prosp_evidence_establishment_id_fk",
      columns: [table.establishmentId],
      foreignColumns: [prospEstablishments.id],
    }),
    foreignKey({
      name: "prosp_evidence_contact_id_fk",
      columns: [table.contactId],
      foreignColumns: [prospContacts.id],
    }),
    foreignKey({
      name: "prosp_evidence_document_id_fk",
      columns: [table.documentId],
      foreignColumns: [prospDocuments.id],
    }),
    foreignKey({
      name: "prosp_evidence_source_id_fk",
      columns: [table.sourceId],
      foreignColumns: [prospSources.id],
    }),
    foreignKey({
      name: "prosp_evidence_ai_call_id_fk",
      columns: [table.aiCallId],
      foreignColumns: [prospAiCalls.id],
    }),
    index("prosp_evidence_establishment_idx").on(table.establishmentId),
    referenceCheck("prosp_evidence", "EVD-"),
    listCheck("prosp_evidence", "field", EVIDENCE_FIELDS),
    listCheck("prosp_evidence", "status", EVIDENCE_STATUSES),
    listCheck("prosp_evidence", "extractor", EVIDENCE_EXTRACTORS),
    check(
      "prosp_evidence_excerpt_check",
      sql.raw(
        `char_length("excerpt") BETWEEN 1 AND ${EVIDENCE_EXCERPT_MAX_CHARS}`
      )
    ),
    // Un fait sur une personne est rattaché à son contact : erase_contact l'efface.
    check(
      "prosp_evidence_contact_check",
      sql.raw(
        `"field" NOT IN (${CONTACT_EVIDENCE_FIELDS.map(quoted).join(", ")}) OR "contact_id" IS NOT NULL`
      )
    ),
    check(
      "prosp_evidence_robot_check",
      sql.raw(
        `"extractor" <> 'robot' OR ("excerpt_start" IS NOT NULL AND "excerpt_start" >= 0 AND "document_id" IS NOT NULL)`
      )
    ),
    check(
      "prosp_evidence_confidence_check",
      sql.raw(`"confidence" IS NULL OR "confidence" BETWEEN 0 AND 100`)
    ),
    check(
      "prosp_evidence_confirmed_check",
      sql.raw(
        `"status" <> 'confirmed' OR ("confirmed_by" IS NOT NULL AND "confirmed_at" IS NOT NULL)`
      )
    ),
  ]
);

// ---------------------------------------------------------------------------
// Messages, approbations, événements du séquenceur.

export const prospMessages = prospection.table(
  "prosp_messages",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    contactId: integer("contact_id").notNull(),
    establishmentId: integer("establishment_id").notNull(),
    messageLanguage: varchar("message_language", { length: 2 }).notNull(),
    subject: varchar("subject", { length: 160 }).notNull(),
    body: text("body").notNull(),
    // sha256(subject || "\n" || body), recalculé par messages_guard (server/robot/messageHash.ts).
    bodySha256: char("body_sha256", { length: 64 }).notNull(),
    status: varchar("status", { length: 12 }).notNull().default("draft"),
    rejectionReason: varchar("rejection_reason", { length: 20 }),
    correctedByValidator: boolean("corrected_by_validator")
      .notNull()
      .default(false),
    countryRuleId: integer("country_rule_id").notNull(),
    legalFooterVersion: varchar("legal_footer_version", {
      length: 20,
    }).notNull(),
    evidenceIds: bigint("evidence_ids", { mode: "number" })
      .array()
      .notNull()
      .default(sql`'{}'`),
    idempotencyKey: varchar("idempotency_key", { length: 24 })
      .notNull()
      .unique(),
    pushAttempts: smallint("push_attempts").notNull().default(0),
    batchRef: varchar("batch_ref", { length: 20 }),
    sendingMailbox: varchar("sending_mailbox", { length: 320 }),
    sequencerLeadRef: varchar("sequencer_lead_ref", { length: 200 }).unique(),
    pushedSha256: char("pushed_sha256", { length: 64 }),
    // scheduledFor de l'adaptateur, sinon la fin de la prochaine plage d'envoi.
    expectedSendBy: timestamptz("expected_send_by"),
    openedForReviewAt: timestamptz("opened_for_review_at"),
    decidedAt: timestamptz("decided_at"),
    queuedAt: timestamptz("queued_at"),
    pushedAt: timestamptz("pushed_at"),
    sentAt: timestamptz("sent_at"),
    repliedAt: timestamptz("replied_at"),
    bouncedAt: timestamptz("bounced_at"),
    unsubscribedAt: timestamptz("unsubscribed_at"),
    followupsSeen: smallint("followups_seen").notNull().default(0),
    failureCode: varchar("failure_code", { length: 60 }),
    contentErasedAt: timestamptz("content_erased_at"),
    createdBy: varchar("created_by", { length: 128 }).notNull(),
    retentionUntil: timestamptz("retention_until").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  table => [
    foreignKey({
      name: "prosp_messages_contact_id_fk",
      columns: [table.contactId],
      foreignColumns: [prospContacts.id],
    }),
    foreignKey({
      name: "prosp_messages_establishment_id_fk",
      columns: [table.establishmentId],
      foreignColumns: [prospEstablishments.id],
    }),
    foreignKey({
      name: "prosp_messages_country_rule_id_fk",
      columns: [table.countryRuleId],
      foreignColumns: [prospCountryRules.id],
    }),
    uniqueIndex("prosp_messages_one_live_per_contact")
      .on(table.contactId)
      .where(
        sql.raw(
          `"status" NOT IN (${CLOSED_MESSAGE_STATUSES.map(quoted).join(", ")})`
        )
      ),
    index("prosp_messages_status_idx").on(table.status, table.updatedAt),
    referenceCheck("prosp_messages", "MSG-"),
    listCheck("prosp_messages", "message_language", MESSAGE_LANGUAGES),
    check(
      "prosp_messages_body_check",
      sql.raw(`char_length("body") BETWEEN 1 AND ${MESSAGE_BODY_MAX_CHARS}`)
    ),
    check(
      "prosp_messages_body_sha256_check",
      sql.raw(`"body_sha256" ~ '${FINGERPRINT}'`)
    ),
    listCheck("prosp_messages", "status", MESSAGE_STATUSES),
    listCheck("prosp_messages", "rejection_reason", REJECTION_REASONS, {
      nullable: true,
    }),
    check(
      "prosp_messages_rejected_check",
      sql.raw(`"status" <> 'rejected' OR "rejection_reason" IS NOT NULL`)
    ),
    check(
      "prosp_messages_failure_code_check",
      sql.raw(`"failure_code" ~ '^[a-z0-9_:.-]{0,60}$'`)
    ),
    check(
      "prosp_messages_content_erased_check",
      sql.raw(
        `"content_erased_at" IS NULL OR ("subject" = ${quoted(ERASED_CONTENT_MARKER)} AND "body" = ${quoted(ERASED_CONTENT_MARKER)})`
      )
    ),
  ]
);

/** Ajout seul, par le site seul ; le destinataire est fixé par approvals_guard. */
export const prospMessageApprovals = prospection.table(
  "prosp_message_approvals",
  {
    id: serial("id").primaryKey(),
    messageId: integer("message_id").notNull().unique(),
    approvedBy: varchar("approved_by", { length: 128 }).notNull(),
    approvedAt: timestamptz("approved_at").notNull().defaultNow(),
    bodySha256: char("body_sha256", { length: 64 }).notNull(),
    // Toute valeur fournie est remplacée par l'empreinte du contact (approvals_guard).
    recipientFingerprint: char("recipient_fingerprint", { length: 64 })
      .notNull()
      .$defaultFn(() => "0".repeat(64)),
    countryRuleId: integer("country_rule_id").notNull(),
    checks: jsonb("checks").notNull(),
  },
  table => [
    foreignKey({
      name: "prosp_message_approvals_message_id_fk",
      columns: [table.messageId],
      foreignColumns: [prospMessages.id],
    }),
    foreignKey({
      name: "prosp_message_approvals_country_rule_id_fk",
      columns: [table.countryRuleId],
      foreignColumns: [prospCountryRules.id],
    }),
    check(
      "prosp_message_approvals_recipient_fingerprint_check",
      sql.raw(`"recipient_fingerprint" ~ '${FINGERPRINT}'`)
    ),
    jsonCheck("prosp_message_approvals", "checks", 4096),
  ]
);

/** Ajout seul ; jamais une adresse. */
export const prospMessageEvents = prospection.table(
  "prosp_message_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    providerEventId: varchar("provider_event_id", { length: 200 })
      .notNull()
      .unique(),
    messageId: integer("message_id"),
    eventType: varchar("event_type", { length: 16 }).notNull(),
    occurredAt: timestamptz("occurred_at").notNull(),
    receivedAt: timestamptz("received_at").notNull().defaultNow(),
    via: varchar("via", { length: 8 }).notNull(),
  },
  table => [
    foreignKey({
      name: "prosp_message_events_message_id_fk",
      columns: [table.messageId],
      foreignColumns: [prospMessages.id],
    }),
    index("prosp_message_events_message_idx").on(table.messageId),
    listCheck("prosp_message_events", "event_type", MESSAGE_EVENT_TYPES),
    listCheck("prosp_message_events", "via", MESSAGE_EVENT_CHANNELS),
  ]
);

// ---------------------------------------------------------------------------
// Liste d'exclusion, transmission scellée du site, demandes de droits.

/** La liste d'exclusion : empreintes seules ; suppression refusée. */
export const prospSuppressions = prospection.table(
  "prosp_suppressions",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    scope: varchar("scope", { length: 8 }).notNull(),
    fingerprint: char("fingerprint", { length: 64 }).notNull(),
    domain: varchar("domain", { length: 253 }),
    reason: varchar("reason", { length: 20 }).notNull(),
    origin: varchar("origin", { length: 24 }).notNull(),
    // G…, C…, BRIEF…, IMP-…, CTC-…
    sourceRef: varchar("source_ref", { length: 40 }),
    sequencerRequired: boolean("sequencer_required").notNull().default(false),
    forwardedAt: timestamptz("forwarded_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  table => [
    unique("prosp_suppressions_fingerprint_unique").on(
      table.scope,
      table.fingerprint
    ),
    index("prosp_suppressions_source_ref_idx")
      .on(table.sourceRef)
      .where(sql`"source_ref" IS NOT NULL`),
    referenceCheck("prosp_suppressions", "OPP-"),
    listCheck("prosp_suppressions", "scope", SUPPRESSION_SCOPES),
    check(
      "prosp_suppressions_fingerprint_check",
      sql.raw(`"fingerprint" ~ '${FINGERPRINT}'`)
    ),
    listCheck("prosp_suppressions", "reason", SUPPRESSION_REASONS),
    listCheck("prosp_suppressions", "origin", SUPPRESSION_ORIGINS),
    check(
      "prosp_suppressions_source_ref_check",
      sql.raw(`"source_ref" IS NULL OR "source_ref" ~ '${SOURCE_REF}'`)
    ),
    check(
      "prosp_suppressions_domain_check",
      sql.raw(`("scope" = 'domain') = ("domain" IS NOT NULL)`)
    ),
  ]
);

/** Transmission scellée du site au robot, gardée jusqu'à la confirmation du séquenceur. */
export const prospSuppressionInbox = prospection.table(
  "prosp_suppression_inbox",
  {
    id: serial("id").primaryKey(),
    sealedAddress: text("sealed_address").notNull(),
    scope: varchar("scope", { length: 8 }).notNull(),
    reason: varchar("reason", { length: 20 }).notNull(),
    origin: varchar("origin", { length: 24 }).notNull(),
    sourceRef: varchar("source_ref", { length: 40 }),
    requestedBy: varchar("requested_by", { length: 160 }).notNull(),
    status: varchar("status", { length: 12 }).notNull().default("pending"),
    suppressionId: integer("suppression_id"),
    claimedAt: timestamptz("claimed_at"),
    processedAt: timestamptz("processed_at"),
    forwardedAt: timestamptz("forwarded_at"),
    forwardAttempts: smallint("forward_attempts").notNull().default(0),
    nextForwardAt: timestamptz("next_forward_at"),
    lastForwardError: varchar("last_forward_error", { length: 80 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  table => [
    foreignKey({
      name: "prosp_suppression_inbox_suppression_id_fk",
      columns: [table.suppressionId],
      foreignColumns: [prospSuppressions.id],
    }),
    index("prosp_suppression_inbox_status_idx").on(
      table.status,
      table.createdAt
    ),
    check(
      "prosp_suppression_inbox_sealed_address_check",
      sql.raw(
        `char_length("sealed_address") <= ${SEALED_ADDRESS_MAX_LENGTH} AND "sealed_address" ~ ${quoted(SEALED_ADDRESS_PATTERN)}`
      )
    ),
    listCheck("prosp_suppression_inbox", "scope", SUPPRESSION_SCOPES),
    listCheck("prosp_suppression_inbox", "reason", HANDOFF_REASONS),
    listCheck("prosp_suppression_inbox", "origin", HANDOFF_ORIGINS),
    check(
      "prosp_suppression_inbox_source_ref_check",
      sql.raw(`"source_ref" IS NULL OR "source_ref" ~ '${SOURCE_REF}'`)
    ),
    listCheck("prosp_suppression_inbox", "status", HANDOFF_STATUSES),
    codeCheck("prosp_suppression_inbox", "last_forward_error"),
  ]
);

/** Le site demande, le robot répond par des références seules. */
export const prospRightsLookups = prospection.table(
  "prosp_rights_lookups",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    sealedAddress: text("sealed_address"),
    requestedBy: varchar("requested_by", { length: 128 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    processedAt: timestamptz("processed_at"),
    // [{ reference, reason, origin, created_at }]
    result: jsonb("result"),
  },
  () => [
    referenceCheck("prosp_rights_lookups", "RGT-"),
    check(
      "prosp_rights_lookups_sealed_address_check",
      sql.raw(
        `"sealed_address" IS NULL OR char_length("sealed_address") <= ${SEALED_ADDRESS_MAX_LENGTH}`
      )
    ),
    check(
      "prosp_rights_lookups_result_check",
      sql.raw(
        `"result" IS NULL OR (pg_column_size("result") <= 4096 AND "result"::text !~ '@')`
      )
    ),
    check(
      "prosp_rights_lookups_pending_check",
      sql.raw(`"processed_at" IS NOT NULL OR "sealed_address" IS NOT NULL`)
    ),
    check(
      "prosp_rights_lookups_processed_check",
      sql.raw(`"processed_at" IS NULL OR "sealed_address" IS NULL`)
    ),
  ]
);

// ---------------------------------------------------------------------------
// File de travail, alertes, rapprochements, journal.

/** La file du robot (import_data, read_site, extract, import_oppositions). */
export const prospJobs = prospection.table(
  "prosp_jobs",
  {
    id: serial("id").primaryKey(),
    jobType: varchar("job_type", { length: 20 }).notNull(),
    // import:<IMP>, read:<ETAB>:<aaaa-mm>, extract:<ETAB>:<empreinte>
    dedupeKey: varchar("dedupe_key", { length: 160 }).notNull().unique(),
    payload: jsonb("payload").notNull().default({}),
    status: varchar("status", { length: 12 }).notNull().default("pending"),
    attempts: smallint("attempts").notNull().default(0),
    maxAttempts: smallint("max_attempts").notNull().default(JOB_MAX_ATTEMPTS),
    scheduledFor: timestamptz("scheduled_for").notNull().defaultNow(),
    claimedAt: timestamptz("claimed_at"),
    finishedAt: timestamptz("finished_at"),
    lastError: varchar("last_error", { length: 80 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  table => [
    index("prosp_jobs_due_idx").on(table.status, table.scheduledFor),
    listCheck("prosp_jobs", "job_type", JOB_TYPES),
    listCheck("prosp_jobs", "status", JOB_STATUSES),
    check(
      "prosp_jobs_attempts_check",
      sql.raw(`"attempts" >= 0 AND "max_attempts" BETWEEN 1 AND 10`)
    ),
    check(
      "prosp_jobs_running_check",
      sql.raw(`"status" <> 'running' OR "claimed_at" IS NOT NULL`)
    ),
    codeCheck("prosp_jobs", "last_error"),
    jsonCheck("prosp_jobs", "payload", 2048),
  ]
);

/** Une alerte, dédoublonnée par dedupe_key tant qu'elle n'est pas résolue (decision 22). */
export const prospAlerts = prospection.table(
  "prosp_alerts",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    kind: varchar("kind", { length: 40 }).notNull(),
    severity: varchar("severity", { length: 8 }).notNull(),
    dedupeKey: varchar("dedupe_key", { length: 160 }).notNull(),
    entityRef: varchar("entity_ref", { length: 40 }),
    details: jsonb("details").notNull().default({}),
    occurrences: integer("occurrences").notNull().default(1),
    firstSeenAt: timestamptz("first_seen_at").notNull().defaultNow(),
    lastSeenAt: timestamptz("last_seen_at").notNull().defaultNow(),
    urgentSentAt: timestamptz("urgent_sent_at"),
    resolvedAt: timestamptz("resolved_at"),
    resolvedBy: varchar("resolved_by", { length: 128 }),
  },
  table => [
    uniqueIndex("prosp_alerts_open_dedupe_unique")
      .on(table.dedupeKey)
      .where(sql`"resolved_at" IS NULL`),
    index("prosp_alerts_open_idx").on(table.severity, table.urgentSentAt),
    referenceCheck("prosp_alerts", "ALR-"),
    listCheck("prosp_alerts", "kind", ALERT_KINDS),
    listCheck("prosp_alerts", "severity", ALERT_SEVERITIES),
    check(
      "prosp_alerts_urgent_check",
      sql.raw(
        `("severity" = 'urgent') = ("kind" IN (${URGENT_ALERT_KINDS.map(quoted).join(", ")}))`
      )
    ),
    check(
      "prosp_alerts_entity_ref_check",
      sql.raw(`"entity_ref" IS NULL OR "entity_ref" !~ '@'`)
    ),
    check("prosp_alerts_dedupe_key_check", sql.raw(`"dedupe_key" !~ '@'`)),
    check("prosp_alerts_occurrences_check", sql.raw(`"occurrences" >= 1`)),
    check(
      "prosp_alerts_resolved_check",
      sql.raw(`("resolved_at" IS NULL) = ("resolved_by" IS NULL)`)
    ),
    jsonCheck("prosp_alerts", "details", 2048),
  ]
);

export const prospReconciliationRuns = prospection.table(
  "prosp_reconciliation_runs",
  {
    id: serial("id").primaryKey(),
    reference: varchar("reference", { length: 16 }).notNull().unique(),
    trigger: varchar("trigger", { length: 16 }).notNull(),
    startedAt: timestamptz("started_at").notNull().defaultNow(),
    finishedAt: timestamptz("finished_at"),
    outcome: varchar("outcome", { length: 16 }).notNull().default("running"),
    counts: jsonb("counts").notNull().default({}),
    // [{ kind, entity_ref, gap_key }], 200 au plus.
    gaps: jsonb("gaps").notNull().default([]),
    acknowledgedCount: integer("acknowledged_count").notNull().default(0),
  },
  table => [
    index("prosp_reconciliation_runs_started_idx").on(table.startedAt.desc()),
    referenceCheck("prosp_reconciliation_runs", "REC-"),
    listCheck("prosp_reconciliation_runs", "trigger", RECONCILIATION_TRIGGERS),
    listCheck("prosp_reconciliation_runs", "outcome", RECONCILIATION_OUTCOMES),
    jsonCheck("prosp_reconciliation_runs", "counts", 2048, {
      noAddress: false,
    }),
    jsonCheck("prosp_reconciliation_runs", "gaps", 16384),
    check(
      "prosp_reconciliation_runs_gaps_array_check",
      sql.raw(`jsonb_typeof("gaps") = 'array'`)
    ),
  ]
);

/** Ajout seul, par le propriétaire seul : un écart historique acquitté, avec sa raison écrite. */
export const prospReconciliationAcks = prospection.table(
  "prosp_reconciliation_acks",
  {
    id: serial("id").primaryKey(),
    gapKey: varchar("gap_key", { length: 160 }).notNull().unique(),
    gapKind: varchar("gap_kind", { length: 40 }).notNull(),
    entityRef: varchar("entity_ref", { length: 40 }).notNull(),
    runId: integer("run_id").notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    acknowledgedBy: varchar("acknowledged_by", { length: 128 }).notNull(),
    acknowledgedAt: timestamptz("acknowledged_at").notNull().defaultNow(),
  },
  table => [
    foreignKey({
      name: "prosp_reconciliation_acks_run_id_fk",
      columns: [table.runId],
      foreignColumns: [prospReconciliationRuns.id],
    }),
    listCheck("prosp_reconciliation_acks", "gap_kind", ACKABLE_GAP_KINDS),
    check(
      "prosp_reconciliation_acks_reason_check",
      sql.raw(`char_length(btrim("reason")) >= 20`)
    ),
  ]
);

/** Le journal : ajout seul, chaîné par empreintes (audit_chain, verify_audit_chain). */
export const prospAuditLogs = prospection.table(
  "prosp_audit_logs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    // chain_seq, created_at, prev_hash et row_hash sont posés par audit_chain.
    chainSeq: bigint("chain_seq", { mode: "number" }).notNull().unique(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    actorKind: varchar("actor_kind", { length: 8 }).notNull(),
    actorRef: varchar("actor_ref", { length: 160 }).notNull(),
    action: varchar("action", { length: 40 }).notNull(),
    entityType: varchar("entity_type", { length: 30 }),
    entityRef: varchar("entity_ref", { length: 40 }),
    ruleVersion: varchar("rule_version", { length: 40 }),
    metadata: jsonb("metadata").notNull().default({}),
    prevHash: char("prev_hash", { length: 64 }),
    rowHash: char("row_hash", { length: 64 }).notNull(),
  },
  table => [
    // « Déjà transmise » (server/prospectionAdmin/handoff.ts) : une référence et ses actions.
    index("prosp_audit_logs_entity_action_idx").on(
      table.entityRef,
      table.action
    ),
    listCheck("prosp_audit_logs", "actor_kind", AUDIT_ACTOR_KINDS),
    listCheck("prosp_audit_logs", "action", AUDIT_ACTIONS),
    listCheck("prosp_audit_logs", "entity_type", AUDIT_ENTITY_TYPES, {
      nullable: true,
    }),
    check(
      "prosp_audit_logs_refs_check",
      sql.raw(
        `"actor_ref" !~ '@' AND ("entity_ref" IS NULL OR "entity_ref" !~ '@')`
      )
    ),
    jsonCheck("prosp_audit_logs", "metadata", AUDIT_METADATA_MAX_BYTES),
    check(
      "prosp_audit_logs_metadata_shape_check",
      sql.raw(
        `jsonb_typeof("metadata") = 'object' AND char_length(coalesce("metadata"->>'reason', '')) <= ${AUDIT_OVERRIDE_REASON_MAX_CHARS}`
      )
    ),
    check(
      "prosp_audit_logs_hashes_check",
      sql.raw(
        `"row_hash" ~ '${FINGERPRINT}' AND ("prev_hash" IS NULL OR "prev_hash" ~ '${FINGERPRINT}')`
      )
    ),
  ]
);

/** La tête de la chaîne : aucun droit pour personne, modifiée par audit_chain seule. */
export const prospAuditChainHead = prospection.table(
  "prosp_audit_chain_head",
  {
    id: smallint("id").primaryKey(),
    lastSeq: bigint("last_seq", { mode: "number" }).notNull(),
    lastHash: char("last_hash", { length: 64 }),
  },
  () => [check("prosp_audit_chain_head_id_check", sql.raw(`"id" = 1`))]
);
