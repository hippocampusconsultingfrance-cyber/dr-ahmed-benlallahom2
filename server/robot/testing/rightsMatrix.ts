/**
 * La matrice des droits du schéma prospection (design § 5.4), telle que 0007
 * l'accorde : database.pg.test.ts la compare, table par table, rôle par rôle
 * et droit par droit, à ce que PostgreSQL répond (has_table_privilege,
 * has_column_privilege), et vérifie qu'aucune table n'y manque.
 *
 * « * » : le droit sur toute la table ; une liste : ces colonnes seulement ;
 * `{ except }` : toutes les colonnes sauf celles-là ; absent : aucun droit.
 * Ni prosp_worker ni prosp_site n'a de droit hors du schéma prospection.
 */

export const GROUP_ROLES = ["prosp_worker", "prosp_site"] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];

export const TABLE_PRIVILEGES = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
] as const;
export type TablePrivilege = (typeof TABLE_PRIVILEGES)[number];

export type ColumnGrant =
  | "*"
  | readonly string[]
  | { except: readonly string[] };
export type TableRights = Partial<Record<TablePrivilege, ColumnGrant>>;

const SETTINGS_SITE_COLUMNS = [
  "monthly_cap_cents",
  "daily_cap_cents",
  "establishment_cap_cents",
  "soft_cap_percent",
  "info_deadline_days",
  "day28_writes_suppression",
  "max_pages_per_establishment",
  "daily_push_cap",
  "sequencer_send_window",
  "silence_margin_minutes",
  "extraction_min_fill_percent",
  "authorized_references",
  "sender_signature",
  "rights_contact_email",
  "sequencer_campaigns",
  "reconciliation_requested_at",
  "reconciliation_requested_by",
];

const AUDIT_INSERT_COLUMNS = [
  "actor_kind",
  "actor_ref",
  "action",
  "entity_type",
  "entity_ref",
  "rule_version",
  "metadata",
];

export const RIGHTS_MATRIX: Readonly<
  Record<string, Readonly<Record<GroupRole, TableRights>>>
> = {
  prosp_settings: {
    prosp_worker: {
      SELECT: "*",
      UPDATE: [
        "sequencer_cursor",
        "sequencer_polled_at",
        "sequencer_paused_at",
        "pepper_check",
      ],
    },
    prosp_site: { SELECT: "*", UPDATE: SETTINGS_SITE_COLUMNS },
  },
  prosp_status: {
    prosp_worker: { SELECT: "*", UPDATE: "*" },
    prosp_site: { SELECT: "*" },
  },
  prosp_country_rules: {
    prosp_worker: { SELECT: "*" },
    prosp_site: { SELECT: "*", INSERT: "*" },
  },
  v_current_country_rules: {
    prosp_worker: { SELECT: "*" },
    prosp_site: { SELECT: "*" },
  },
  prosp_sources: {
    prosp_worker: { SELECT: "*" },
    prosp_site: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: [
        "terms_ok",
        "terms_reviewed_by",
        "terms_reviewed_at",
        "public_label",
        "license_terms",
      ],
    },
  },
  prosp_import_files: {
    prosp_worker: {
      SELECT: "*",
      UPDATE: [
        "status",
        "csv_text",
        "row_count",
        "accepted_count",
        "refused_count",
        "refusal_summary",
        "processed_at",
      ],
    },
    prosp_site: { SELECT: "*", INSERT: "*" },
  },
  prosp_establishments: {
    prosp_worker: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: ["pipeline_state", "site_access", "failure_count", "website_url"],
    },
    prosp_site: { SELECT: "*" },
  },
  prosp_contacts: {
    prosp_worker: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: [
        "status",
        "email_status",
        "info_notice_sent_at",
        "last_inbound_at",
      ],
    },
    prosp_site: { SELECT: "*" },
  },
  prosp_documents: {
    prosp_worker: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: ["text", "text_purged_at"],
      DELETE: "*",
    },
    prosp_site: { SELECT: { except: ["text"] } },
  },
  prosp_ai_calls: {
    prosp_worker: {
      SELECT: "*",
      UPDATE: [
        "cost_cents",
        "status",
        "generation_id",
        "served_provider",
        "model_served",
        "region_verified",
        "prompt_version",
        "input_tokens",
        "output_tokens",
        "cost_source",
        "cost_micro_usd",
        "error_code",
        "completed_at",
      ],
    },
    prosp_site: { SELECT: "*" },
  },
  prosp_evidence: {
    prosp_worker: { SELECT: "*", INSERT: "*", UPDATE: ["status"] },
    prosp_site: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: ["status", "confirmed_by", "confirmed_at"],
    },
  },
  prosp_messages: {
    prosp_worker: {
      SELECT: "*",
      UPDATE: [
        "status",
        "push_attempts",
        "batch_ref",
        "sending_mailbox",
        "sequencer_lead_ref",
        "pushed_sha256",
        "expected_send_by",
        "queued_at",
        "pushed_at",
        "sent_at",
        "replied_at",
        "bounced_at",
        "unsubscribed_at",
        "followups_seen",
        "failure_code",
      ],
    },
    prosp_site: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: [
        "subject",
        "body",
        "status",
        "rejection_reason",
        "corrected_by_validator",
        "opened_for_review_at",
        "decided_at",
        "evidence_ids",
        "country_rule_id",
        "legal_footer_version",
      ],
    },
  },
  prosp_message_approvals: {
    prosp_worker: { SELECT: "*" },
    prosp_site: { SELECT: "*", INSERT: "*" },
  },
  prosp_message_events: {
    prosp_worker: { SELECT: "*", INSERT: "*" },
    prosp_site: { SELECT: "*" },
  },
  prosp_suppressions: {
    prosp_worker: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: ["sequencer_required", "forwarded_at"],
    },
    prosp_site: { SELECT: "*" },
  },
  prosp_suppression_inbox: {
    prosp_worker: {
      SELECT: "*",
      UPDATE: [
        "status",
        "suppression_id",
        "claimed_at",
        "processed_at",
        "forwarded_at",
        "forward_attempts",
        "next_forward_at",
        "last_forward_error",
      ],
      DELETE: "*",
    },
    prosp_site: { INSERT: "*", SELECT: { except: ["sealed_address"] } },
  },
  prosp_rights_lookups: {
    prosp_worker: {
      SELECT: "*",
      UPDATE: ["sealed_address", "processed_at", "result"],
      DELETE: "*",
    },
    prosp_site: {
      INSERT: ["reference", "sealed_address", "requested_by"],
      SELECT: { except: ["sealed_address"] },
    },
  },
  prosp_jobs: {
    prosp_worker: { SELECT: "*", INSERT: "*", UPDATE: "*", DELETE: "*" },
    prosp_site: {
      SELECT: "*",
      UPDATE: ["status", "attempts", "scheduled_for"],
    },
  },
  prosp_alerts: {
    prosp_worker: {
      SELECT: "*",
      INSERT: "*",
      UPDATE: ["occurrences", "last_seen_at", "urgent_sent_at"],
    },
    prosp_site: { SELECT: "*", UPDATE: ["resolved_at", "resolved_by"] },
  },
  prosp_reconciliation_runs: {
    prosp_worker: { SELECT: "*", INSERT: "*", UPDATE: "*" },
    prosp_site: { SELECT: "*" },
  },
  prosp_reconciliation_acks: {
    prosp_worker: { SELECT: "*" },
    prosp_site: { SELECT: "*", INSERT: "*" },
  },
  prosp_audit_logs: {
    prosp_worker: { SELECT: "*", INSERT: AUDIT_INSERT_COLUMNS },
    prosp_site: { SELECT: "*", INSERT: AUDIT_INSERT_COLUMNS },
  },
  prosp_audit_chain_head: { prosp_worker: {}, prosp_site: {} },
};

/** Fonctions exécutables par chaque groupe ; aucune par PUBLIC. */
export const FUNCTION_EXECUTE: Readonly<Record<GroupRole, readonly string[]>> =
  {
    prosp_worker: [
      "actor_class",
      "erase_contact",
      "is_robot_role",
      "new_reference",
      "reserve_ai_spend",
      "trigger_stop",
      "verify_audit_chain",
    ],
    prosp_site: [
      "actor_class",
      "close_country",
      "is_robot_role",
      "lift_stop",
      "new_reference",
      "trigger_stop",
      "verify_audit_chain",
    ],
  };

/** Séquences des numéros que chaque groupe insère (USAGE seulement). */
export const SEQUENCE_USAGE: Readonly<Record<GroupRole, readonly string[]>> = {
  prosp_worker: [
    "prosp_alerts_id_seq",
    "prosp_audit_logs_id_seq",
    "prosp_contacts_id_seq",
    "prosp_documents_id_seq",
    "prosp_establishments_id_seq",
    "prosp_evidence_id_seq",
    "prosp_jobs_id_seq",
    "prosp_message_events_id_seq",
    "prosp_reconciliation_runs_id_seq",
    "prosp_suppressions_id_seq",
  ],
  prosp_site: [
    "prosp_audit_logs_id_seq",
    "prosp_country_rules_id_seq",
    "prosp_evidence_id_seq",
    "prosp_import_files_id_seq",
    "prosp_message_approvals_id_seq",
    "prosp_messages_id_seq",
    "prosp_reconciliation_acks_id_seq",
    "prosp_rights_lookups_id_seq",
    "prosp_sources_id_seq",
    "prosp_suppression_inbox_id_seq",
  ],
};

/** Les tables du site que la connexion du robot ne peut pas lire. */
export const SITE_TABLES_DENIED_TO_ROBOT = [
  "cv_applications",
  "appointments",
  "users",
  "client_briefs",
  "candidate_accounts",
] as const;
