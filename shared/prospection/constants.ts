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
