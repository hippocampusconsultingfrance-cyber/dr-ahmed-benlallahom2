import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  CONTACT_STATUSES,
  MESSAGE_STATUSES,
  SEND_REFUSAL_CODES,
  URGENT_ALERT_KINDS,
} from "../shared/prospection/constants";
import {
  ALERT_KIND_LABELS,
  ALERT_SEVERITY_LABELS,
  CONTACT_STATUS_LABELS,
  DATABASE_REFUSAL_LABELS,
  GATE_CODE_LABELS,
  MESSAGE_STATUS_LABELS,
  SEND_REFUSAL_LABELS,
  STATUS_UNREADABLE_FINDING,
  chainHeadFinding,
  databaseRefusalLabel,
  gateCodeLabel,
  generalStopFinding,
  pendingOppositionsFinding,
  robotSilentFinding,
} from "../shared/prospection/labels";
import {
  MESSAGE_ACTORS,
  MESSAGE_TRANSITIONS,
  isAllowedTransition,
  transitionKey,
} from "../shared/prospection/transitions";

/**
 * shared/prospection/labels.ts et transitions.ts : les libellés français des
 * codes du robot et de sa base, et les changements d'état d'un message par
 * acteur, tels que la migration 0007 les applique (design § 5.5, § 8).
 */

const migration = readFileSync(
  new URL("../drizzle/pg/0007_prospection_roles_rules.sql", import.meta.url),
  "utf8"
);

describe("libellés du robot de prospection (shared/prospection/labels.ts)", () => {
  it("nomme chaque alerte et chaque refus d'envoi, en français, sans adresse", () => {
    expect(Object.keys(ALERT_KIND_LABELS).sort()).toEqual(
      [...ALERT_KINDS].sort()
    );
    expect(Object.keys(SEND_REFUSAL_LABELS).sort()).toEqual(
      [...SEND_REFUSAL_CODES].sort()
    );
    expect(Object.keys(ALERT_SEVERITY_LABELS).sort()).toEqual(
      [...ALERT_SEVERITIES].sort()
    );
    expect(Object.keys(MESSAGE_STATUS_LABELS).sort()).toEqual(
      [...MESSAGE_STATUSES].sort()
    );
    expect(Object.keys(CONTACT_STATUS_LABELS).sort()).toEqual(
      [...CONTACT_STATUSES].sort()
    );
    const labels = [
      ...Object.values(ALERT_KIND_LABELS),
      ...Object.values(ALERT_SEVERITY_LABELS),
      ...Object.values(MESSAGE_STATUS_LABELS),
      ...Object.values(CONTACT_STATUS_LABELS),
      ...Object.values(SEND_REFUSAL_LABELS),
      ...Object.values(DATABASE_REFUSAL_LABELS),
      ...Object.values(GATE_CODE_LABELS),
    ];
    for (const label of labels) {
      expect(label).toMatch(/^[A-ZÀ-Ý]/);
      expect(label).not.toMatch(/@|\b(?:the|refused|failed)\b/i);
    }
    expect(URGENT_ALERT_KINDS.every(kind => kind in ALERT_KIND_LABELS)).toBe(
      true
    );
  });

  it("a un libellé pour chaque refus que la migration 0007 peut lever", () => {
    const raised = new Set(
      [...migration.matchAll(/'([a-z_]+(?::[a-z0-9_]+)?)'/g)]
        .map(match => match[1]!)
        .filter(code => /_refused:/.test(code))
    );
    expect(raised.size).toBeGreaterThan(40);
    const unlabelled = [...raised].filter(
      code => databaseRefusalLabel(code) === "Refus de la base de prospection"
    );
    expect(unlabelled).toEqual([]);
    // Les refus d'envoi de send_allowed() sont exactement SEND_REFUSAL_CODES.
    const sendAllowed = migration.slice(
      migration.indexOf("CREATE FUNCTION prospection.send_allowed("),
      migration.indexOf(
        "$$;",
        migration.indexOf("CREATE FUNCTION prospection.send_allowed(")
      )
    );
    expect(
      [
        ...new Set(
          [...sendAllowed.matchAll(/send_refused:([a-z_]+)/g)].map(
            match => match[1]
          )
        ),
      ].sort()
    ).toEqual([...SEND_REFUSAL_CODES].sort());
  });

  it("traduit un code de la base par son libellé exact, puis par sa famille", () => {
    expect(databaseRefusalLabel("send_refused:general_stop")).toBe(
      "Arrêt général en cours"
    );
    expect(databaseRefusalLabel("recipient_locked")).toMatch(
      /^L'adresse ne peut plus changer/
    );
    expect(databaseRefusalLabel("transition_refused:draft>approved")).toBe(
      "Ce changement d'état n'est pas permis"
    );
    expect(databaseRefusalLabel("append_only:prosp_audit_logs")).toBe(
      "Cette donnée ne se modifie ni ne se supprime"
    );
    expect(databaseRefusalLabel("inconnu")).toBe(
      "Refus de la base de prospection"
    );
    expect(gateCodeLabel("role_check_failed:foreign_privilege")).toMatch(
      /hors du schéma prospection/
    );
    expect(gateCodeLabel("missing_variable:ROBOT_ENV")).toBe(
      "missing_variable:ROBOT_ENV"
    );
    // Une clé héritée d'Object n'est jamais un libellé : toujours du texte.
    for (const key of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
    ]) {
      expect(databaseRefusalLabel(`send_refused:${key}`)).toBe(
        "Refus de la base de prospection"
      );
      expect(databaseRefusalLabel(key)).toBe("Refus de la base de prospection");
      expect(databaseRefusalLabel(`${key}:x`)).toBe(
        "Refus de la base de prospection"
      );
      expect(gateCodeLabel(key)).toBe(key);
    }
  });

  it("écrit les constats du résumé quotidien sans donnée personnelle", () => {
    expect(STATUS_UNREADABLE_FINDING).toBe(
      "Prospection : état illisible, ouvrez l'onglet Prospection."
    );
    expect(robotSilentFinding(3.7)).toBe(
      "Prospection : robot silencieux depuis 3 h."
    );
    expect(pendingOppositionsFinding(1, 2.5)).toBe(
      "Prospection : 1 opposition transmise par le site en attente depuis 2 heures."
    );
    expect(pendingOppositionsFinding(3, 72)).toBe(
      "Prospection : 3 oppositions transmises par le site en attente depuis 3 jours."
    );
    expect(pendingOppositionsFinding(2, 7 * 24)).toMatch(
      /^URGENT Prospection : 2 /
    );
    expect(chainHeadFinding("a".repeat(64))).toBe(
      `Prospection : tête de la chaîne du journal ${"a".repeat(16)}.`
    );
    expect(generalStopFinding(new Date("2026-03-01T08:05:00Z"))).toBe(
      "Prospection : arrêt général depuis le 2026-03-01 à 08:05 UTC."
    );
  });
});

describe("changements d'état d'un message (shared/prospection/transitions.ts)", () => {
  it("réserve l'approbation et le refus au site, la file et l'envoi au robot", () => {
    expect(isAllowedTransition("draft", "approved", "site")).toBe(true);
    expect(isAllowedTransition("draft", "approved", "robot")).toBe(false);
    expect(isAllowedTransition("draft", "rejected", "robot")).toBe(false);
    expect(isAllowedTransition("approved", "queued", "robot")).toBe(true);
    expect(isAllowedTransition("approved", "queued", "site")).toBe(false);
    for (const to of ["pushed", "sent", "failed"] as const)
      expect(
        MESSAGE_STATUSES.some(from => isAllowedTransition(from, to, "site")),
        to
      ).toBe(false);
    // Rien ne sort d'un état clos ou envoyé.
    for (const from of ["sent", "rejected", "cancelled", "failed"] as const)
      for (const actor of MESSAGE_ACTORS)
        expect(
          MESSAGE_STATUSES.some(to => isAllowedTransition(from, to, actor)),
          `${actor} ${from}`
        ).toBe(false);
  });

  it("a des transitions uniques, chacune écrite telle quelle dans messages_guard (0007)", () => {
    const keys = MESSAGE_TRANSITIONS.map(transitionKey);
    expect(new Set(keys).size).toBe(keys.length);
    const marker = "v_transitions constant text[] := ARRAY[";
    const guard = migration.slice(migration.indexOf(marker) + marker.length);
    const listed = guard.slice(0, guard.indexOf("]"));
    expect(
      [...listed.matchAll(/'([^']+)'/g)].map(match => match[1]).sort()
    ).toEqual([...keys].sort());
  });
});
