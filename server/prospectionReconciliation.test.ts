import { describe, expect, it } from "vitest";
import {
  ACKABLE_GAP_KINDS,
  GAP_KEY_MAX_LENGTH,
  GAP_KINDS,
  gapKey,
  isAckableGapKind,
  reconciliationGap,
  type GapKind,
} from "../shared/prospection/reconciliation";

/**
 * shared/prospection/reconciliation.ts : les écarts du rapprochement
 * quotidien avec le séquenceur (design § 7.6.3, § 9.1). La clé d'un écart
 * reste la même d'un rapprochement à l'autre, et seuls les écarts
 * historiques, par entité, s'acquittent.
 */

describe("écarts du rapprochement (shared/prospection/reconciliation.ts)", () => {
  it("donne à chaque écart une clé stable : son type et son entité", () => {
    expect(gapKey("sends_to_suppressed", "MSG-ABCDEFGHJKLM")).toBe(
      "sends_to_suppressed:MSG-ABCDEFGHJKLM"
    );
    expect(gapKey("count_mismatch", "2027-02-03")).toBe(
      "count_mismatch:2027-02-03"
    );
    expect(gapKey("foreign_campaigns", "campagne_2027.02")).toBe(
      "foreign_campaigns:campagne_2027.02"
    );
    // La même entité donne la même clé d'un rapprochement à l'autre.
    expect(gapKey("text_mismatch", "MSG-ABCDEFGHJKLM")).toBe(
      gapKey("text_mismatch", "MSG-ABCDEFGHJKLM")
    );
    // Aucune clé ne dépasse la colonne gap_key.
    const longest = Math.max(...GAP_KINDS.map(kind => kind.length));
    expect(
      gapKey(
        GAP_KINDS.find(kind => kind.length === longest)!,
        "A".repeat(40)
      ).length
    ).toBeLessThanOrEqual(GAP_KEY_MAX_LENGTH);
  });

  it("refuse un type inconnu et une entité qui n'est pas une référence, une campagne ou un jour", () => {
    expect(() => gapKey("inconnu" as GapKind, "MSG-ABCDEFGHJKLM")).toThrow(
      "unknown_gap_kind"
    );
    for (const entity of [
      "",
      "a".repeat(41),
      "-MSG",
      "prenom.nom@etab.test",
      "MSG ABC",
      "MSG/ABC",
    ])
      expect(() => gapKey("missing_at_sequencer", entity), entity).toThrow(
        "invalid_gap_entity"
      );
  });

  it("range un écart comme un rapprochement l'enregistre, clé comprise", () => {
    expect(
      reconciliationGap("missing_at_sequencer", "MSG-ABCDEFGHJKLM")
    ).toEqual({
      kind: "missing_at_sequencer",
      entity_ref: "MSG-ABCDEFGHJKLM",
      gap_key: "missing_at_sequencer:MSG-ABCDEFGHJKLM",
    });
    expect(() => reconciliationGap("tracking_on", "")).toThrow(
      "invalid_gap_entity"
    );
  });

  it("n'acquitte que les écarts historiques, par entité", () => {
    for (const kind of ACKABLE_GAP_KINDS)
      expect(isAckableGapKind(kind)).toBe(true);
    for (const kind of [
      "tracking_on",
      "foreign_campaigns",
      "suppressions_missing_at_sequencer",
      "inconnu",
      "",
    ])
      expect(isAckableGapKind(kind), kind).toBe(false);
    // Les types acquittables sont tous des types d'écart.
    expect(
      ACKABLE_GAP_KINDS.every(kind =>
        (GAP_KINDS as readonly string[]).includes(kind)
      )
    ).toBe(true);
    expect(new Set(GAP_KINDS).size).toBe(GAP_KINDS.length);
  });
});
