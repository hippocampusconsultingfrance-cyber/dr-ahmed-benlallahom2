/**
 * The gaps the daily reconciliation with the sequencer can find (design
 * § 7.6.3). Each gap of a run is `{ kind, entity_ref, gap_key }`, and the
 * owner may acknowledge only the historical, per-entity kinds, with a
 * written reason (prosp_reconciliation_acks, whose CHECK lists
 * ACKABLE_GAP_KINDS). The others are fixed at their source: tracking turned
 * off, the foreign campaign allowlisted or deleted, the opposition
 * forwarded again by the robot.
 */
export const ACKABLE_GAP_KINDS = [
  "unknown_at_sequencer",
  "missing_at_sequencer",
  "text_mismatch",
  "count_mismatch",
  "sends_to_suppressed",
  "followups_over_limit",
  "sends_after_reply_or_unsubscribe",
] as const;
export type AckableGapKind = (typeof ACKABLE_GAP_KINDS)[number];

export const GAP_KINDS = [
  ...ACKABLE_GAP_KINDS,
  "tracking_on",
  "foreign_campaigns",
  "suppressions_missing_at_sequencer",
] as const;
export type GapKind = (typeof GAP_KINDS)[number];

/** A gap's entity: a reference (`MSG-…`, `OPP-…`), a campaign or a Paris day (`2027-02-03`). */
const ENTITY_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/;

export const GAP_KEY_MAX_LENGTH = 160;

/** Whether the owner may acknowledge a gap of this kind. */
export function isAckableGapKind(kind: string): kind is AckableGapKind {
  return (ACKABLE_GAP_KINDS as readonly string[]).includes(kind);
}

/**
 * The stable key of a gap, the same from one run to the next, so that an
 * acknowledgement excludes it from every later run:
 * `sends_to_suppressed:MSG-…`, `count_mismatch:2027-02-03`.
 */
export function gapKey(kind: GapKind, entityRef: string): string {
  if (!(GAP_KINDS as readonly string[]).includes(kind))
    throw new Error("unknown_gap_kind");
  if (!ENTITY_REF.test(entityRef)) throw new Error("invalid_gap_entity");
  return `${kind}:${entityRef}`;
}

export type ReconciliationGap = {
  kind: GapKind;
  entity_ref: string;
  gap_key: string;
};

/** A gap as a run stores it (prosp_reconciliation_runs.gaps). */
export function reconciliationGap(
  kind: GapKind,
  entityRef: string
): ReconciliationGap {
  return { kind, entity_ref: entityRef, gap_key: gapKey(kind, entityRef) };
}
