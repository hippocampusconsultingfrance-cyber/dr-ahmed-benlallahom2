-- Généré par « pnpm db:generate --name=prospection_schema » depuis drizzle/prospectionSchema.ts.
-- Seule retouche à la main : « CREATE SCHEMA IF NOT EXISTS » (design § 5.1.1). Rôles, droits,
-- déclencheurs, fonctions et lignes initiales : 0007_prospection_roles_rules.sql.
CREATE SCHEMA IF NOT EXISTS "prospection";
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_ai_calls" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"establishment_id" integer,
	"purpose" varchar(20) NOT NULL,
	"model" varchar(120) NOT NULL,
	"reserved_cents" integer NOT NULL,
	"cost_cents" integer,
	"status" varchar(10) DEFAULT 'reserved' NOT NULL,
	"generation_id" varchar(200),
	"served_provider" varchar(60),
	"model_served" varchar(120),
	"region_verified" boolean,
	"prompt_version" varchar(40),
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_source" varchar(10),
	"cost_micro_usd" integer,
	"error_code" varchar(80),
	"reserved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "prosp_ai_calls_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_ai_calls_generation_id_unique" UNIQUE("generation_id"),
	CONSTRAINT "prosp_ai_calls_reference_check" CHECK ("reference" ~ '^AIC-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_ai_calls_purpose_check" CHECK ("purpose" IN ('extraction')),
	CONSTRAINT "prosp_ai_calls_status_check" CHECK ("status" IN ('reserved', 'completed', 'failed', 'released', 'expired')),
	CONSTRAINT "prosp_ai_calls_reserved_cents_check" CHECK ("reserved_cents" BETWEEN 1 AND 500),
	CONSTRAINT "prosp_ai_calls_cost_cents_check" CHECK ("cost_cents" IS NULL OR "cost_cents" >= 0),
	CONSTRAINT "prosp_ai_calls_cost_source_check" CHECK ("cost_source" IS NULL OR "cost_source" ~ '^(?:prices|reserved)$'),
	CONSTRAINT "prosp_ai_calls_cost_micro_usd_check" CHECK ("cost_micro_usd" IS NULL OR "cost_micro_usd" >= 0),
	CONSTRAINT "prosp_ai_calls_model_served_check" CHECK ("model_served" ~ '^[A-Za-z0-9._:/-]{1,120}$'),
	CONSTRAINT "prosp_ai_calls_prompt_version_check" CHECK ("prompt_version" ~ '^[a-z0-9_:.-]{0,80}$'),
	CONSTRAINT "prosp_ai_calls_error_code_check" CHECK ("error_code" ~ '^[a-z0-9_:.-]{0,80}$')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_alerts" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"kind" varchar(40) NOT NULL,
	"severity" varchar(8) NOT NULL,
	"dedupe_key" varchar(160) NOT NULL,
	"entity_ref" varchar(40),
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurrences" integer DEFAULT 1 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"urgent_sent_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"resolved_by" varchar(128),
	CONSTRAINT "prosp_alerts_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_alerts_reference_check" CHECK ("reference" ~ '^ALR-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_alerts_kind_check" CHECK ("kind" IN ('general_stop', 'settings_unreadable', 'configuration_incomplete', 'reconciliation_gap', 'reconciliation_unavailable', 'message_not_sent', 'sequencer_unconfigured', 'region_violation', 'complaint', 'recipient_mismatch', 'pushed_not_sent_at_deadline', 'pushed_message_contact_erased', 'configuration_refused', 'role_check_failed', 'pepper_mismatch', 'handoff_unreadable', 'job_quarantined', 'opposition_forward_failed', 'push_failed', 'inbox_stale', 'import_refused', 'contacts_near_deadline', 'day28_incomplete', 'spend_80', 'spend_100', 'spend_counter_unavailable', 'ai_billing_unavailable', 'tos_blocked_domain', 'reply_received', 'other_contact_active', 'country_closed_pushed_messages', 'exclusion_bypass_attempt', 'fill_rate_low', 'compliance_counter')),
	CONSTRAINT "prosp_alerts_severity_check" CHECK ("severity" IN ('urgent', 'warning')),
	CONSTRAINT "prosp_alerts_urgent_check" CHECK (("severity" = 'urgent') = ("kind" IN ('general_stop', 'reconciliation_gap', 'message_not_sent', 'recipient_mismatch', 'region_violation', 'complaint', 'pepper_mismatch', 'handoff_unreadable', 'role_check_failed', 'configuration_refused', 'opposition_forward_failed', 'compliance_counter', 'exclusion_bypass_attempt', 'push_failed'))),
	CONSTRAINT "prosp_alerts_entity_ref_check" CHECK ("entity_ref" IS NULL OR "entity_ref" !~ '@'),
	CONSTRAINT "prosp_alerts_dedupe_key_check" CHECK ("dedupe_key" !~ '@'),
	CONSTRAINT "prosp_alerts_occurrences_check" CHECK ("occurrences" >= 1),
	CONSTRAINT "prosp_alerts_resolved_check" CHECK (("resolved_at" IS NULL) = ("resolved_by" IS NULL)),
	CONSTRAINT "prosp_alerts_details_check" CHECK (pg_column_size("details") <= 2048 AND "details"::text !~ '@')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_audit_chain_head" (
	"id" smallint PRIMARY KEY NOT NULL,
	"last_seq" bigint NOT NULL,
	"last_hash" char(64),
	CONSTRAINT "prosp_audit_chain_head_id_check" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_audit_logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"chain_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_kind" varchar(8) NOT NULL,
	"actor_ref" varchar(160) NOT NULL,
	"action" varchar(40) NOT NULL,
	"entity_type" varchar(30),
	"entity_ref" varchar(40),
	"rule_version" varchar(40),
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"prev_hash" char(64),
	"row_hash" char(64) NOT NULL,
	CONSTRAINT "prosp_audit_logs_chain_seq_unique" UNIQUE("chain_seq"),
	CONSTRAINT "prosp_audit_logs_actor_kind_check" CHECK ("actor_kind" IN ('robot', 'system', 'admin')),
	CONSTRAINT "prosp_audit_logs_action_check" CHECK ("action" IN ('stop_triggered', 'stop_lifted', 'settings_changed', 'caps_changed', 'country_rule_added', 'country_closed', 'pepper_check_written', 'source_created', 'source_terms_reviewed', 'import_uploaded', 'import_processed', 'import_refused', 'job_quarantined', 'job_retried', 'page_read', 'facts_extracted', 'fact_confirmed', 'fact_rejected', 'facts_outdated', 'message_drafted', 'message_corrected', 'message_approved', 'message_rejected', 'message_queued', 'message_pushed', 'message_cancelled', 'message_failed', 'message_event', 'contact_excluded', 'contact_erased', 'opposition_recorded', 'opposition_forwarded', 'opposition_handed_off', 'opposition_override', 'sequencer_paused', 'reconciliation_run', 'reconciliation_requested', 'reconciliation_gap_acknowledged', 'rights_lookup', 'rights_exported', 'rights_erasure_requested', 'purge_day28', 'purge_contacts', 'purge_pages', 'alert_resolved', 'journal_exported', 'exclusions_exported', 'compliance_check')),
	CONSTRAINT "prosp_audit_logs_entity_type_check" CHECK ("entity_type" IS NULL OR "entity_type" IN ('settings', 'country_rule', 'source', 'import', 'job', 'establishment', 'contact', 'document', 'evidence', 'message', 'suppression', 'handoff', 'rights_lookup', 'reconciliation', 'alert', 'ai_call', 'journal')),
	CONSTRAINT "prosp_audit_logs_refs_check" CHECK ("actor_ref" !~ '@' AND ("entity_ref" IS NULL OR "entity_ref" !~ '@')),
	CONSTRAINT "prosp_audit_logs_metadata_check" CHECK (pg_column_size("metadata") <= 2048 AND "metadata"::text !~ '@'),
	CONSTRAINT "prosp_audit_logs_metadata_shape_check" CHECK (jsonb_typeof("metadata") = 'object' AND char_length(coalesce("metadata"->>'reason', '')) <= 200),
	CONSTRAINT "prosp_audit_logs_hashes_check" CHECK ("row_hash" ~ '^[0-9a-f]{64}$' AND ("prev_hash" IS NULL OR "prev_hash" ~ '^[0-9a-f]{64}$'))
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_contacts" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"establishment_id" integer NOT NULL,
	"kind" varchar(16) NOT NULL,
	"first_name" varchar(100),
	"last_name" varchar(100),
	"job_title" varchar(160),
	"email" varchar(320),
	"email_fingerprint" char(64),
	"domain_fingerprint" char(64),
	"email_status" varchar(12) DEFAULT 'unverified' NOT NULL,
	"source_id" integer NOT NULL,
	"import_file_id" integer,
	"source_url" varchar(2000),
	"collected_at" timestamp with time zone NOT NULL,
	"info_deadline_at" timestamp with time zone,
	"info_notice_sent_at" timestamp with time zone,
	"last_inbound_at" timestamp with time zone,
	"status" varchar(16) DEFAULT 'new' NOT NULL,
	"country_rule_id" integer NOT NULL,
	"retention_until" timestamp with time zone NOT NULL,
	"erased_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_contacts_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_contacts_reference_check" CHECK ("reference" ~ '^CTC-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_contacts_kind_check" CHECK ("kind" IN ('person', 'generic_mailbox')),
	CONSTRAINT "prosp_contacts_email_check" CHECK ("email" IS NULL OR "email" = lower("email")),
	CONSTRAINT "prosp_contacts_fingerprints_check" CHECK (("email_fingerprint" IS NULL OR "email_fingerprint" ~ '^[0-9a-f]{64}$') AND ("domain_fingerprint" IS NULL OR "domain_fingerprint" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "prosp_contacts_email_status_check" CHECK ("email_status" IN ('unverified', 'valid', 'accept_all', 'risky', 'invalid', 'bounced')),
	CONSTRAINT "prosp_contacts_status_check" CHECK ("status" IN ('new', 'in_sequence', 'replied', 'bounced', 'do_not_contact', 'erased')),
	CONSTRAINT "prosp_contacts_generic_check" CHECK ("kind" = 'person' OR ("first_name" IS NULL AND "last_name" IS NULL)),
	CONSTRAINT "prosp_contacts_deadline_check" CHECK ("kind" <> 'person' OR "status" = 'erased' OR "info_deadline_at" IS NOT NULL),
	CONSTRAINT "prosp_contacts_erased_check" CHECK ("status" <> 'erased' OR ("first_name" IS NULL AND "last_name" IS NULL AND "job_title" IS NULL AND "email" IS NULL AND "email_fingerprint" IS NULL AND "domain_fingerprint" IS NULL AND "source_url" IS NULL AND "erased_at" IS NOT NULL)),
	CONSTRAINT "prosp_contacts_identity_check" CHECK ("status" = 'erased' OR ("email" IS NOT NULL AND "email_fingerprint" IS NOT NULL AND "domain_fingerprint" IS NOT NULL)),
	CONSTRAINT "prosp_contacts_info_deadline_check" CHECK ("info_deadline_at" IS NULL OR "info_deadline_at" <= "collected_at" + interval '30 days')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_country_rules" (
	"id" serial PRIMARY KEY NOT NULL,
	"jurisdiction" varchar(10) NOT NULL,
	"version" integer NOT NULL,
	"status" varchar(12) NOT NULL,
	"b2b_email_regime" varchar(20) NOT NULL,
	"generic_email_allowed" boolean DEFAULT false NOT NULL,
	"names_allowed" boolean DEFAULT false NOT NULL,
	"legal_note" varchar(1000) NOT NULL,
	"reviewed_by" varchar(160),
	"reviewed_at" timestamp with time zone,
	"created_by" varchar(160) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_country_rules_version_unique" UNIQUE("jurisdiction","version"),
	CONSTRAINT "prosp_country_rules_jurisdiction_check" CHECK ("jurisdiction" ~ '^[A-Z]{2}(-[A-Z0-9]{2,6})?$'),
	CONSTRAINT "prosp_country_rules_status_check" CHECK ("status" IN ('active', 'blocked', 'to_review')),
	CONSTRAINT "prosp_country_rules_b2b_email_regime_check" CHECK ("b2b_email_regime" IN ('opt_in', 'opt_out_with_info', 'soft_opt_in', 'unknown_block')),
	CONSTRAINT "prosp_country_rules_active_check" CHECK ("status" <> 'active' OR ("reviewed_at" IS NOT NULL AND "reviewed_by" IS NOT NULL AND "b2b_email_regime" <> 'unknown_block'))
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_documents" (
	"id" serial PRIMARY KEY NOT NULL,
	"establishment_id" integer NOT NULL,
	"url" varchar(2000) NOT NULL,
	"final_url" varchar(2000),
	"domain" varchar(253) NOT NULL,
	"http_status" smallint,
	"content_type" varchar(100),
	"content_sha256" char(64),
	"access_decision" varchar(20) NOT NULL,
	"outcome" varchar(40),
	"text_stored" boolean DEFAULT false NOT NULL,
	"text" text,
	"fetched_at" timestamp with time zone NOT NULL,
	"text_purge_at" timestamp with time zone NOT NULL,
	"text_purged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_documents_access_decision_check" CHECK ("access_decision" IN ('allowed', 'robots_disallowed', 'tdm_reserved', 'terms_blocked', 'address_refused', 'http_error', 'unreachable')),
	CONSTRAINT "prosp_documents_outcome_check" CHECK ("outcome" ~ '^[a-z0-9_:.-]{0,80}$'),
	CONSTRAINT "prosp_documents_text_check" CHECK ("text" IS NULL OR ("access_decision" = 'allowed' AND "text_stored" AND "outcome" = 'stored' AND char_length("text") <= 200000)),
	CONSTRAINT "prosp_documents_stored_check" CHECK ("outcome" IS NULL OR ("outcome" = 'stored') = ("text_stored" AND "access_decision" = 'allowed')),
	CONSTRAINT "prosp_documents_text_purge_at_check" CHECK ("text_purge_at" <= "fetched_at" + interval '90 days')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_establishments" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(17) NOT NULL,
	"name" varchar(200) NOT NULL,
	"establishment_type" varchar(30) NOT NULL,
	"jurisdiction" varchar(10) NOT NULL,
	"city" varchar(120),
	"website_url" varchar(2000),
	"primary_domain" varchar(253),
	"domain_fingerprint" char(64),
	"dedupe_key" varchar(200) NOT NULL,
	"pipeline_state" varchar(16) DEFAULT 'new' NOT NULL,
	"site_access" varchar(20) DEFAULT 'unchecked' NOT NULL,
	"failure_count" smallint DEFAULT 0 NOT NULL,
	"source_id" integer NOT NULL,
	"import_file_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_establishments_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_establishments_primary_domain_unique" UNIQUE("primary_domain"),
	CONSTRAINT "prosp_establishments_dedupe_key_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "prosp_establishments_reference_check" CHECK ("reference" ~ '^ETAB-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_establishments_establishment_type_check" CHECK ("establishment_type" IN ('university_hospital', 'general_hospital', 'clinic', 'dialysis_center', 'rehabilitation_center', 'medical_center', 'laboratory', 'imaging_center', 'nursing_home', 'hospital_group', 'school', 'public_body', 'company', 'association')),
	CONSTRAINT "prosp_establishments_jurisdiction_check" CHECK ("jurisdiction" ~ '^[A-Z]{2}(-[A-Z0-9]{2,6})?$'),
	CONSTRAINT "prosp_establishments_primary_domain_check" CHECK ("primary_domain" IS NULL OR ("primary_domain" = lower("primary_domain") AND "domain_fingerprint" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "prosp_establishments_pipeline_state_check" CHECK ("pipeline_state" IN ('new', 'read', 'extracted', 'deduplicated', 'qualified', 'blocked', 'quarantine', 'contact_found', 'in_sequence', 'replied', 'done', 'excluded')),
	CONSTRAINT "prosp_establishments_site_access_check" CHECK ("site_access" IN ('unchecked', 'allowed', 'robots_disallowed', 'tdm_reserved', 'terms_blocked', 'site_blocked')),
	CONSTRAINT "prosp_establishments_failure_count_check" CHECK ("failure_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_evidence" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"establishment_id" integer NOT NULL,
	"contact_id" integer,
	"field" varchar(40) NOT NULL,
	"value" varchar(500) NOT NULL,
	"excerpt" varchar(300) NOT NULL,
	"excerpt_start" integer,
	"document_id" integer,
	"source_id" integer,
	"extractor" varchar(8) NOT NULL,
	"ai_call_id" integer,
	"prompt_version" varchar(40),
	"confidence" smallint,
	"status" varchar(10) DEFAULT 'extracted' NOT NULL,
	"confirmed_by" varchar(128),
	"confirmed_at" timestamp with time zone,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_evidence_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_evidence_reference_check" CHECK ("reference" ~ '^EVD-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_evidence_field_check" CHECK ("field" IN ('establishment_name', 'establishment_type', 'specialty', 'bed_count', 'accreditation', 'working_language', 'address', 'switchboard_phone', 'website', 'contact_name', 'contact_job_title', 'contact_email', 'recruitment_need')),
	CONSTRAINT "prosp_evidence_status_check" CHECK ("status" IN ('extracted', 'confirmed', 'rejected', 'outdated')),
	CONSTRAINT "prosp_evidence_extractor_check" CHECK ("extractor" IN ('robot', 'admin')),
	CONSTRAINT "prosp_evidence_excerpt_check" CHECK (char_length("excerpt") BETWEEN 1 AND 300),
	CONSTRAINT "prosp_evidence_contact_check" CHECK ("field" NOT IN ('contact_name', 'contact_job_title', 'contact_email') OR "contact_id" IS NOT NULL),
	CONSTRAINT "prosp_evidence_robot_check" CHECK ("extractor" <> 'robot' OR ("excerpt_start" IS NOT NULL AND "excerpt_start" >= 0 AND "document_id" IS NOT NULL)),
	CONSTRAINT "prosp_evidence_confidence_check" CHECK ("confidence" IS NULL OR "confidence" BETWEEN 0 AND 100),
	CONSTRAINT "prosp_evidence_confirmed_check" CHECK ("status" <> 'confirmed' OR ("confirmed_by" IS NOT NULL AND "confirmed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_import_files" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"kind" varchar(20) NOT NULL,
	"source_id" integer,
	"file_sha256" char(64) NOT NULL,
	"csv_text" text,
	"status" varchar(12) DEFAULT 'uploaded' NOT NULL,
	"row_count" integer,
	"accepted_count" integer,
	"refused_count" integer,
	"refusal_summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"uploaded_by" varchar(128) NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "prosp_import_files_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_import_files_file_unique" UNIQUE("kind","file_sha256"),
	CONSTRAINT "prosp_import_files_reference_check" CHECK ("reference" ~ '^IMP-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_import_files_kind_check" CHECK ("kind" IN ('establishments', 'contacts', 'oppositions', 'exclusion_backup')),
	CONSTRAINT "prosp_import_files_status_check" CHECK ("status" IN ('uploaded', 'processing', 'done', 'refused')),
	CONSTRAINT "prosp_import_files_csv_text_check" CHECK ("csv_text" IS NULL OR octet_length("csv_text") <= 600000),
	CONSTRAINT "prosp_import_files_source_check" CHECK ("kind" = 'exclusion_backup' OR "source_id" IS NOT NULL),
	CONSTRAINT "prosp_import_files_processed_check" CHECK ("status" NOT IN ('done', 'refused') OR "csv_text" IS NULL),
	CONSTRAINT "prosp_import_files_refusal_summary_check" CHECK (pg_column_size("refusal_summary") <= 4096 AND "refusal_summary"::text !~ '@')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_type" varchar(20) NOT NULL,
	"dedupe_key" varchar(160) NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" varchar(12) DEFAULT 'pending' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"max_attempts" smallint DEFAULT 3 NOT NULL,
	"scheduled_for" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"last_error" varchar(80),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_jobs_dedupe_key_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "prosp_jobs_job_type_check" CHECK ("job_type" IN ('import_oppositions', 'import_data', 'read_site', 'extract')),
	CONSTRAINT "prosp_jobs_status_check" CHECK ("status" IN ('pending', 'running', 'done', 'quarantined')),
	CONSTRAINT "prosp_jobs_attempts_check" CHECK ("attempts" >= 0 AND "max_attempts" BETWEEN 1 AND 10),
	CONSTRAINT "prosp_jobs_running_check" CHECK ("status" <> 'running' OR "claimed_at" IS NOT NULL),
	CONSTRAINT "prosp_jobs_last_error_check" CHECK ("last_error" ~ '^[a-z0-9_:.-]{0,80}$'),
	CONSTRAINT "prosp_jobs_payload_check" CHECK (pg_column_size("payload") <= 2048 AND "payload"::text !~ '@')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_message_approvals" (
	"id" serial PRIMARY KEY NOT NULL,
	"message_id" integer NOT NULL,
	"approved_by" varchar(128) NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"body_sha256" char(64) NOT NULL,
	"recipient_fingerprint" char(64) NOT NULL,
	"country_rule_id" integer NOT NULL,
	"checks" jsonb NOT NULL,
	CONSTRAINT "prosp_message_approvals_message_id_unique" UNIQUE("message_id"),
	CONSTRAINT "prosp_message_approvals_recipient_fingerprint_check" CHECK ("recipient_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "prosp_message_approvals_checks_check" CHECK (pg_column_size("checks") <= 4096 AND "checks"::text !~ '@')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_message_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"provider_event_id" varchar(200) NOT NULL,
	"message_id" integer,
	"event_type" varchar(16) NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"via" varchar(8) NOT NULL,
	CONSTRAINT "prosp_message_events_provider_event_id_unique" UNIQUE("provider_event_id"),
	CONSTRAINT "prosp_message_events_event_type_check" CHECK ("event_type" IN ('sent', 'delivered', 'bounced', 'complained', 'unsubscribed', 'replied', 'failed', 'stopped')),
	CONSTRAINT "prosp_message_events_via_check" CHECK ("via" IN ('webhook', 'poll'))
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"contact_id" integer NOT NULL,
	"establishment_id" integer NOT NULL,
	"message_language" varchar(2) NOT NULL,
	"subject" varchar(160) NOT NULL,
	"body" text NOT NULL,
	"body_sha256" char(64) NOT NULL,
	"status" varchar(12) DEFAULT 'draft' NOT NULL,
	"rejection_reason" varchar(20),
	"corrected_by_validator" boolean DEFAULT false NOT NULL,
	"country_rule_id" integer NOT NULL,
	"legal_footer_version" varchar(20) NOT NULL,
	"evidence_ids" bigint[] DEFAULT '{}' NOT NULL,
	"idempotency_key" varchar(24) NOT NULL,
	"push_attempts" smallint DEFAULT 0 NOT NULL,
	"batch_ref" varchar(20),
	"sending_mailbox" varchar(320),
	"sequencer_lead_ref" varchar(200),
	"pushed_sha256" char(64),
	"expected_send_by" timestamp with time zone,
	"opened_for_review_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"queued_at" timestamp with time zone,
	"pushed_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"replied_at" timestamp with time zone,
	"bounced_at" timestamp with time zone,
	"unsubscribed_at" timestamp with time zone,
	"followups_seen" smallint DEFAULT 0 NOT NULL,
	"failure_code" varchar(60),
	"content_erased_at" timestamp with time zone,
	"created_by" varchar(128) NOT NULL,
	"retention_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_messages_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_messages_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "prosp_messages_sequencer_lead_ref_unique" UNIQUE("sequencer_lead_ref"),
	CONSTRAINT "prosp_messages_reference_check" CHECK ("reference" ~ '^MSG-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_messages_message_language_check" CHECK ("message_language" IN ('fr', 'en')),
	CONSTRAINT "prosp_messages_body_check" CHECK (char_length("body") BETWEEN 1 AND 4000),
	CONSTRAINT "prosp_messages_body_sha256_check" CHECK ("body_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "prosp_messages_status_check" CHECK ("status" IN ('draft', 'approved', 'rejected', 'queued', 'pushed', 'sent', 'cancelled', 'failed')),
	CONSTRAINT "prosp_messages_rejection_reason_check" CHECK ("rejection_reason" IS NULL OR "rejection_reason" IN ('fait_faux', 'ton', 'mauvaise_personne', 'juridique', 'autre')),
	CONSTRAINT "prosp_messages_rejected_check" CHECK ("status" <> 'rejected' OR "rejection_reason" IS NOT NULL),
	CONSTRAINT "prosp_messages_failure_code_check" CHECK ("failure_code" ~ '^[a-z0-9_:.-]{0,60}$'),
	CONSTRAINT "prosp_messages_content_erased_check" CHECK ("content_erased_at" IS NULL OR ("subject" = '[contenu effacé]' AND "body" = '[contenu effacé]'))
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_reconciliation_acks" (
	"id" serial PRIMARY KEY NOT NULL,
	"gap_key" varchar(160) NOT NULL,
	"gap_kind" varchar(40) NOT NULL,
	"entity_ref" varchar(40) NOT NULL,
	"run_id" integer NOT NULL,
	"reason" varchar(500) NOT NULL,
	"acknowledged_by" varchar(128) NOT NULL,
	"acknowledged_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_reconciliation_acks_gap_key_unique" UNIQUE("gap_key"),
	CONSTRAINT "prosp_reconciliation_acks_gap_kind_check" CHECK ("gap_kind" IN ('unknown_at_sequencer', 'missing_at_sequencer', 'text_mismatch', 'count_mismatch', 'sends_to_suppressed', 'followups_over_limit', 'sends_after_reply_or_unsubscribe')),
	CONSTRAINT "prosp_reconciliation_acks_reason_check" CHECK (char_length(btrim("reason")) >= 20)
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_reconciliation_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"trigger" varchar(16) NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" varchar(16) DEFAULT 'running' NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"gaps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"acknowledged_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "prosp_reconciliation_runs_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_reconciliation_runs_reference_check" CHECK ("reference" ~ '^REC-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_reconciliation_runs_trigger_check" CHECK ("trigger" IN ('daily', 'owner_request')),
	CONSTRAINT "prosp_reconciliation_runs_outcome_check" CHECK ("outcome" IN ('running', 'ok', 'gap', 'unavailable', 'not_applicable')),
	CONSTRAINT "prosp_reconciliation_runs_counts_check" CHECK (pg_column_size("counts") <= 2048),
	CONSTRAINT "prosp_reconciliation_runs_gaps_check" CHECK (pg_column_size("gaps") <= 16384 AND "gaps"::text !~ '@'),
	CONSTRAINT "prosp_reconciliation_runs_gaps_array_check" CHECK (jsonb_typeof("gaps") = 'array')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_rights_lookups" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"sealed_address" text,
	"requested_by" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"result" jsonb,
	CONSTRAINT "prosp_rights_lookups_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_rights_lookups_reference_check" CHECK ("reference" ~ '^RGT-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_rights_lookups_sealed_address_check" CHECK ("sealed_address" IS NULL OR char_length("sealed_address") <= 1024),
	CONSTRAINT "prosp_rights_lookups_result_check" CHECK ("result" IS NULL OR (pg_column_size("result") <= 4096 AND "result"::text !~ '@')),
	CONSTRAINT "prosp_rights_lookups_pending_check" CHECK ("processed_at" IS NOT NULL OR "sealed_address" IS NOT NULL),
	CONSTRAINT "prosp_rights_lookups_processed_check" CHECK ("processed_at" IS NULL OR "sealed_address" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_settings" (
	"id" smallint PRIMARY KEY NOT NULL,
	"general_stop" boolean DEFAULT true NOT NULL,
	"stop_reason" varchar(500) NOT NULL,
	"stopped_by" varchar(160) NOT NULL,
	"stopped_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lift_reason" varchar(500),
	"lifted_by" varchar(128),
	"lifted_at" timestamp with time zone,
	"monthly_cap_cents" integer DEFAULT 0 NOT NULL,
	"daily_cap_cents" integer DEFAULT 0 NOT NULL,
	"establishment_cap_cents" integer DEFAULT 0 NOT NULL,
	"soft_cap_percent" smallint DEFAULT 80 NOT NULL,
	"info_deadline_days" smallint DEFAULT 28 NOT NULL,
	"day28_writes_suppression" boolean DEFAULT true NOT NULL,
	"max_pages_per_establishment" smallint DEFAULT 10 NOT NULL,
	"daily_push_cap" smallint DEFAULT 0 NOT NULL,
	"sequencer_send_window" jsonb DEFAULT '{"days":[1,2,3,4,5],"start":"08:00","end":"19:00"}'::jsonb NOT NULL,
	"silence_margin_minutes" smallint DEFAULT 240 NOT NULL,
	"extraction_min_fill_percent" smallint DEFAULT 30 NOT NULL,
	"authorized_references" text[] DEFAULT '{}' NOT NULL,
	"sender_signature" varchar(500),
	"rights_contact_email" varchar(320),
	"sequencer_campaigns" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sequencer_cursor" varchar(200),
	"sequencer_polled_at" timestamp with time zone,
	"sequencer_paused_at" timestamp with time zone,
	"reconciliation_requested_at" timestamp with time zone,
	"reconciliation_requested_by" varchar(128),
	"pepper_check" char(64),
	"schema_version" smallint DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_settings_id_check" CHECK ("id" = 1),
	CONSTRAINT "prosp_settings_monthly_cap_cents_check" CHECK ("monthly_cap_cents" >= 0),
	CONSTRAINT "prosp_settings_daily_cap_cents_check" CHECK ("daily_cap_cents" >= 0),
	CONSTRAINT "prosp_settings_establishment_cap_cents_check" CHECK ("establishment_cap_cents" >= 0),
	CONSTRAINT "prosp_settings_soft_cap_percent_check" CHECK ("soft_cap_percent" BETWEEN 50 AND 100),
	CONSTRAINT "prosp_settings_info_deadline_days_check" CHECK ("info_deadline_days" BETWEEN 1 AND 30),
	CONSTRAINT "prosp_settings_max_pages_per_establishment_check" CHECK ("max_pages_per_establishment" BETWEEN 1 AND 10),
	CONSTRAINT "prosp_settings_daily_push_cap_check" CHECK ("daily_push_cap" BETWEEN 0 AND 200),
	CONSTRAINT "prosp_settings_silence_margin_minutes_check" CHECK ("silence_margin_minutes" BETWEEN 30 AND 2880),
	CONSTRAINT "prosp_settings_extraction_min_fill_percent_check" CHECK ("extraction_min_fill_percent" BETWEEN 0 AND 100),
	CONSTRAINT "prosp_settings_caps_order_check" CHECK ("daily_cap_cents" <= "monthly_cap_cents" AND "establishment_cap_cents" <= "daily_cap_cents"),
	CONSTRAINT "prosp_settings_lift_check" CHECK ("general_stop" OR ("lifted_by" IS NOT NULL AND char_length(btrim("lift_reason")) >= 10)),
	CONSTRAINT "prosp_settings_pepper_check_check" CHECK ("pepper_check" IS NULL OR "pepper_check" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"name" varchar(120) NOT NULL,
	"kind" varchar(20) NOT NULL,
	"public_label" varchar(200) NOT NULL,
	"license_terms" varchar(2000) NOT NULL,
	"terms_ok" boolean DEFAULT false NOT NULL,
	"terms_reviewed_by" varchar(160),
	"terms_reviewed_at" timestamp with time zone,
	"created_by" varchar(160) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_sources_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_sources_name_unique" UNIQUE("name"),
	CONSTRAINT "prosp_sources_reference_check" CHECK ("reference" ~ '^SRC-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_sources_name_check" CHECK ("name" !~* '(^|[^a-z])(cv|curriculum|candidat|candidate|recrutement|recruitment|linkedin)s?([^a-z]|$)'),
	CONSTRAINT "prosp_sources_kind_check" CHECK ("kind" IN ('partner_list', 'official_list', 'open_data', 'event_list', 'manual_list')),
	CONSTRAINT "prosp_sources_terms_check" CHECK (NOT "terms_ok" OR ("terms_reviewed_at" IS NOT NULL AND "terms_reviewed_by" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_status" (
	"id" smallint PRIMARY KEY NOT NULL,
	"heartbeat_at" timestamp with time zone,
	"daily_at" timestamp with time zone,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"compliance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"chain_head" char(16),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_status_id_check" CHECK ("id" = 1),
	CONSTRAINT "prosp_status_findings_check" CHECK (pg_column_size("findings") <= 4096 AND "findings"::text !~ '@'),
	CONSTRAINT "prosp_status_findings_array_check" CHECK (jsonb_typeof("findings") = 'array'),
	CONSTRAINT "prosp_status_compliance_check" CHECK (pg_column_size("compliance") <= 2048)
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_suppression_inbox" (
	"id" serial PRIMARY KEY NOT NULL,
	"sealed_address" text NOT NULL,
	"scope" varchar(8) NOT NULL,
	"reason" varchar(20) NOT NULL,
	"origin" varchar(24) NOT NULL,
	"source_ref" varchar(40),
	"requested_by" varchar(160) NOT NULL,
	"status" varchar(12) DEFAULT 'pending' NOT NULL,
	"suppression_id" integer,
	"claimed_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"forwarded_at" timestamp with time zone,
	"forward_attempts" smallint DEFAULT 0 NOT NULL,
	"next_forward_at" timestamp with time zone,
	"last_forward_error" varchar(80),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_suppression_inbox_sealed_address_check" CHECK (char_length("sealed_address") <= 1024 AND "sealed_address" ~ '^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{24,}$'),
	CONSTRAINT "prosp_suppression_inbox_scope_check" CHECK ("scope" IN ('email', 'domain')),
	CONSTRAINT "prosp_suppression_inbox_reason_check" CHECK ("reason" IN ('opposition', 'refusal', 'doubt', 'erasure', 'limitation', 'consent_withdrawal', 'manual')),
	CONSTRAINT "prosp_suppression_inbox_origin_check" CHECK ("origin" IN ('site_erasure', 'site_gdpr_request', 'site_contact_message', 'admin_manual', 'admin_override', 'admin_exclude', 'rights_request')),
	CONSTRAINT "prosp_suppression_inbox_source_ref_check" CHECK ("source_ref" IS NULL OR "source_ref" ~ '^[A-Za-z0-9-]{1,40}$'),
	CONSTRAINT "prosp_suppression_inbox_status_check" CHECK ("status" IN ('pending', 'registered', 'forwarded')),
	CONSTRAINT "prosp_suppression_inbox_last_forward_error_check" CHECK ("last_forward_error" ~ '^[a-z0-9_:.-]{0,80}$')
);
--> statement-breakpoint
CREATE TABLE "prospection"."prosp_suppressions" (
	"id" serial PRIMARY KEY NOT NULL,
	"reference" varchar(16) NOT NULL,
	"scope" varchar(8) NOT NULL,
	"fingerprint" char(64) NOT NULL,
	"domain" varchar(253),
	"reason" varchar(20) NOT NULL,
	"origin" varchar(24) NOT NULL,
	"source_ref" varchar(40),
	"sequencer_required" boolean DEFAULT false NOT NULL,
	"forwarded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prosp_suppressions_reference_unique" UNIQUE("reference"),
	CONSTRAINT "prosp_suppressions_fingerprint_unique" UNIQUE("scope","fingerprint"),
	CONSTRAINT "prosp_suppressions_reference_check" CHECK ("reference" ~ '^OPP-[A-HJ-NP-Z2-9]{12}$'),
	CONSTRAINT "prosp_suppressions_scope_check" CHECK ("scope" IN ('email', 'domain')),
	CONSTRAINT "prosp_suppressions_fingerprint_check" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "prosp_suppressions_reason_check" CHECK ("reason" IN ('unsubscribe', 'opposition', 'refusal', 'doubt', 'erasure', 'limitation', 'consent_withdrawal', 'complaint', 'day28_erasure', 'manual')),
	CONSTRAINT "prosp_suppressions_origin_check" CHECK ("origin" IN ('sequencer', 'site_erasure', 'site_gdpr_request', 'site_contact_message', 'admin_manual', 'admin_override', 'admin_exclude', 'rights_request', 'import', 'reconciliation', 'robot')),
	CONSTRAINT "prosp_suppressions_source_ref_check" CHECK ("source_ref" IS NULL OR "source_ref" ~ '^[A-Za-z0-9-]{1,40}$'),
	CONSTRAINT "prosp_suppressions_domain_check" CHECK (("scope" = 'domain') = ("domain" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "prospection"."prosp_ai_calls" ADD CONSTRAINT "prosp_ai_calls_establishment_id_fk" FOREIGN KEY ("establishment_id") REFERENCES "prospection"."prosp_establishments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_contacts" ADD CONSTRAINT "prosp_contacts_establishment_id_fk" FOREIGN KEY ("establishment_id") REFERENCES "prospection"."prosp_establishments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_contacts" ADD CONSTRAINT "prosp_contacts_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "prospection"."prosp_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_contacts" ADD CONSTRAINT "prosp_contacts_import_file_id_fk" FOREIGN KEY ("import_file_id") REFERENCES "prospection"."prosp_import_files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_contacts" ADD CONSTRAINT "prosp_contacts_country_rule_id_fk" FOREIGN KEY ("country_rule_id") REFERENCES "prospection"."prosp_country_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_documents" ADD CONSTRAINT "prosp_documents_establishment_id_fk" FOREIGN KEY ("establishment_id") REFERENCES "prospection"."prosp_establishments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_establishments" ADD CONSTRAINT "prosp_establishments_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "prospection"."prosp_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_establishments" ADD CONSTRAINT "prosp_establishments_import_file_id_fk" FOREIGN KEY ("import_file_id") REFERENCES "prospection"."prosp_import_files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_evidence" ADD CONSTRAINT "prosp_evidence_establishment_id_fk" FOREIGN KEY ("establishment_id") REFERENCES "prospection"."prosp_establishments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_evidence" ADD CONSTRAINT "prosp_evidence_contact_id_fk" FOREIGN KEY ("contact_id") REFERENCES "prospection"."prosp_contacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_evidence" ADD CONSTRAINT "prosp_evidence_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "prospection"."prosp_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_evidence" ADD CONSTRAINT "prosp_evidence_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "prospection"."prosp_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_evidence" ADD CONSTRAINT "prosp_evidence_ai_call_id_fk" FOREIGN KEY ("ai_call_id") REFERENCES "prospection"."prosp_ai_calls"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_import_files" ADD CONSTRAINT "prosp_import_files_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "prospection"."prosp_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_message_approvals" ADD CONSTRAINT "prosp_message_approvals_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "prospection"."prosp_messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_message_approvals" ADD CONSTRAINT "prosp_message_approvals_country_rule_id_fk" FOREIGN KEY ("country_rule_id") REFERENCES "prospection"."prosp_country_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_message_events" ADD CONSTRAINT "prosp_message_events_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "prospection"."prosp_messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_messages" ADD CONSTRAINT "prosp_messages_contact_id_fk" FOREIGN KEY ("contact_id") REFERENCES "prospection"."prosp_contacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_messages" ADD CONSTRAINT "prosp_messages_establishment_id_fk" FOREIGN KEY ("establishment_id") REFERENCES "prospection"."prosp_establishments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_messages" ADD CONSTRAINT "prosp_messages_country_rule_id_fk" FOREIGN KEY ("country_rule_id") REFERENCES "prospection"."prosp_country_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_reconciliation_acks" ADD CONSTRAINT "prosp_reconciliation_acks_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "prospection"."prosp_reconciliation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospection"."prosp_suppression_inbox" ADD CONSTRAINT "prosp_suppression_inbox_suppression_id_fk" FOREIGN KEY ("suppression_id") REFERENCES "prospection"."prosp_suppressions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prosp_ai_calls_reserved_idx" ON "prospection"."prosp_ai_calls" USING btree ("reserved_at");--> statement-breakpoint
CREATE INDEX "prosp_ai_calls_establishment_idx" ON "prospection"."prosp_ai_calls" USING btree ("establishment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "prosp_alerts_open_dedupe_unique" ON "prospection"."prosp_alerts" USING btree ("dedupe_key") WHERE "resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "prosp_alerts_open_idx" ON "prospection"."prosp_alerts" USING btree ("severity","urgent_sent_at");--> statement-breakpoint
CREATE INDEX "prosp_audit_logs_entity_action_idx" ON "prospection"."prosp_audit_logs" USING btree ("entity_ref","action");--> statement-breakpoint
CREATE INDEX "prosp_contacts_establishment_idx" ON "prospection"."prosp_contacts" USING btree ("establishment_id");--> statement-breakpoint
CREATE INDEX "prosp_contacts_email_idx" ON "prospection"."prosp_contacts" USING btree ("email") WHERE "email" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "prosp_contacts_email_fingerprint_idx" ON "prospection"."prosp_contacts" USING btree ("email_fingerprint");--> statement-breakpoint
CREATE INDEX "prosp_contacts_deadline_idx" ON "prospection"."prosp_contacts" USING btree ("status","info_deadline_at");--> statement-breakpoint
CREATE INDEX "prosp_documents_establishment_idx" ON "prospection"."prosp_documents" USING btree ("establishment_id","fetched_at");--> statement-breakpoint
CREATE INDEX "prosp_documents_purge_idx" ON "prospection"."prosp_documents" USING btree ("text_purge_at");--> statement-breakpoint
CREATE INDEX "prosp_evidence_establishment_idx" ON "prospection"."prosp_evidence" USING btree ("establishment_id");--> statement-breakpoint
CREATE INDEX "prosp_jobs_due_idx" ON "prospection"."prosp_jobs" USING btree ("status","scheduled_for");--> statement-breakpoint
CREATE INDEX "prosp_message_events_message_idx" ON "prospection"."prosp_message_events" USING btree ("message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "prosp_messages_one_live_per_contact" ON "prospection"."prosp_messages" USING btree ("contact_id") WHERE "status" NOT IN ('rejected', 'cancelled', 'failed');--> statement-breakpoint
CREATE INDEX "prosp_messages_status_idx" ON "prospection"."prosp_messages" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "prosp_reconciliation_runs_started_idx" ON "prospection"."prosp_reconciliation_runs" USING btree ("started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "prosp_suppression_inbox_status_idx" ON "prospection"."prosp_suppression_inbox" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "prosp_suppressions_source_ref_idx" ON "prospection"."prosp_suppressions" USING btree ("source_ref") WHERE "source_ref" IS NOT NULL;