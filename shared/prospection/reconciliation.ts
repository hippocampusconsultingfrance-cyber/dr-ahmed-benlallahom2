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
/** The state seen for that entity: a short digest or a count (`n4`, `5-4`, `3f9a…`). */
const GAP_STATE = /^[a-z0-9-]{1,32}$/;

export const GAP_KEY_MAX_LENGTH = 160;

/** Whether the owner may acknowledge a gap of this kind. */
export function isAckableGapKind(kind: string): kind is AckableGapKind {
  return (ACKABLE_GAP_KINDS as readonly string[]).includes(kind);
}

/**
 * The key of a gap: its kind, its entity and, for the kinds whose state can
 * change later, the state that was seen (the digest of the lead's text, the
 * number of sends, the two daily counts). The key is the same from one run
 * to the next while that state holds, so an acknowledgement excludes it
 * from every later run; a new change (the lead's text edited again, one
 * more send) makes a new key, which the acknowledgement does not cover:
 * `missing_at_sequencer:MSG-…`, `text_mismatch:MSG-…:3f9a…`,
 * `sends_to_suppressed:MSG-…:n2`, `count_mismatch:2027-02-03:5-4`.
 */
export function gapKey(
  kind: GapKind,
  entityRef: string,
  state?: string
): string {
  if (!(GAP_KINDS as readonly string[]).includes(kind))
    throw new Error("unknown_gap_kind");
  if (!ENTITY_REF.test(entityRef)) throw new Error("invalid_gap_entity");
  if (state === undefined) return `${kind}:${entityRef}`;
  if (!GAP_STATE.test(state)) throw new Error("invalid_gap_state");
  return `${kind}:${entityRef}:${state}`;
}

export type ReconciliationGap = {
  kind: GapKind;
  entity_ref: string;
  gap_key: string;
};

/** A gap as a run stores it (prosp_reconciliation_runs.gaps). */
export function reconciliationGap(
  kind: GapKind,
  entityRef: string,
  state?: string
): ReconciliationGap {
  return {
    kind,
    entity_ref: entityRef,
    gap_key: gapKey(kind, entityRef, state),
  };
}
