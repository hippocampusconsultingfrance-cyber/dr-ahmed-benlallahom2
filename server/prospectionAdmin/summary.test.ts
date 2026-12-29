import { afterEach, describe, expect, it, vi } from "vitest";
import { STATUS_FINDING_CODES } from "../../shared/prospection/constants";
import {
  DAILY_NEVER_RUN_FINDING,
  pendingOppositionsFinding,
  ROBOT_NEVER_SEEN_FINDING,
  STATUS_UNREADABLE_FINDING,
  statusFindingLabel,
} from "../../shared/prospection/labels";

const database = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../db", () => ({ getDb: async () => database.current }));

import { prospectionFindings, readProspectionFindings } from "./summary";

/**
 * Design § 8.4 : le bilan quotidien du site lit l'état précalculé par le
 * robot et les oppositions transmises qui attendent, en une lecture bornée
 * à 2 s ; jamais une adresse ; schéma absent ou base absente : aucun
 * constat ; toute autre erreur, ou le délai dépassé : « état illisible ».
 */

const NOW = new Date("2026-12-25T08:00:00Z");
const minutesAgo = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000);
const fresh = {
  heartbeat_at: minutesAgo(1),
  daily_at: minutesAgo(60),
  findings: [] as unknown,
  chain_head: null as string | null,
};

/** Une base dont le lot rend ces lignes, ou échoue, ou ne répond pas. */
function fakeDb(batch: () => Promise<unknown>) {
  return {
    execute: (query: unknown) => query,
    select: () => ({ from: () => ({ where: () => ({}) }) }),
    batch,
  };
}

afterEach(() => {
  database.current = null;
  vi.useRealTimers();
});

describe("constats de la prospection pour le bilan quotidien", () => {
  it("traduit les codes précalculés en français, sans adresse", () => {
    const findings = prospectionFindings(
      {
        ...fresh,
        findings: [
          { code: "general_stop", since: "2026-12-24T10:00:00.000Z" },
          { code: "urgent_alert", kind: "sequencer_paused_failed", count: 1 },
          { code: "spend_80", count: 85 },
          {
            code: "approved_not_pushed",
            count: 3,
            since: "2026-12-23T09:00:00.000Z",
          },
          {
            code: "draft_waiting",
            count: 2,
            since: "2026-12-22T09:00:00.000Z",
          },
          { code: "contacts_near_deadline", count: 4 },
          { code: "chain_broken", count: 12 },
          { code: "inconnu@exemple.fr" },
        ],
        chain_head: "0123456789abcdef0123",
      },
      { pending: 0, oldest: null },
      NOW
    );
    expect(findings.length).toBeGreaterThanOrEqual(8);
    for (const finding of findings) {
      expect(finding.startsWith("Prospection :")).toBe(true);
      expect(finding).not.toContain("@");
    }
    expect(findings).toContain(
      "Prospection : tête de la chaîne du journal 0123456789abcdef."
    );
    expect(findings.some(finding => finding.includes("arrêt général"))).toBe(
      true
    );
    expect(findings.some(finding => finding.includes("silencieux"))).toBe(
      false
    );
  });

  it("signale un robot silencieux : battement de plus de 15 min ou passage quotidien de plus de 26 h", () => {
    expect(
      prospectionFindings(
        { ...fresh, heartbeat_at: minutesAgo(16) },
        undefined,
        NOW
      )
    ).toContain("Prospection : robot silencieux depuis 16 min.");
    expect(
      prospectionFindings(
        { ...fresh, heartbeat_at: minutesAgo(14) },
        undefined,
        NOW
      )
    ).toEqual([]);
    expect(
      prospectionFindings(
        { ...fresh, daily_at: minutesAgo(27 * 60) },
        undefined,
        NOW
      )
    ).toContain("Prospection : robot silencieux depuis 27 h.");
    expect(
      prospectionFindings(
        { ...fresh, heartbeat_at: minutesAgo(3 * 60 + 10) },
        undefined,
        NOW
      )
    ).toContain("Prospection : robot silencieux depuis 3 h.");
    // Une passe quotidienne sans battement : silencieux depuis cette passe, récente ou non.
    expect(
      prospectionFindings(
        { ...fresh, heartbeat_at: null, daily_at: minutesAgo(5 * 60) },
        undefined,
        NOW
      )
    ).toEqual(["Prospection : robot silencieux depuis 5 h."]);
    expect(
      prospectionFindings(
        { ...fresh, heartbeat_at: null, daily_at: minutesAgo(30 * 60) },
        undefined,
        NOW
      )
    ).toEqual(["Prospection : robot silencieux depuis 30 h."]);
  });

  it("distingue un robot jamais vu, et une passe quotidienne jamais faite", () => {
    expect(
      prospectionFindings(
        { ...fresh, heartbeat_at: null, daily_at: null },
        undefined,
        NOW
      )
    ).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    expect(
      prospectionFindings({ ...fresh, daily_at: null }, undefined, NOW)
    ).toEqual([DAILY_NEVER_RUN_FINDING]);
  });

  it("a un libellé propre pour chaque code que le robot peut écrire", () => {
    const labels = STATUS_FINDING_CODES.map(code =>
      statusFindingLabel({ code, count: 2, kind: "inbox_stale" })
    );
    for (const text of labels) {
      expect(text).toMatch(/^Prospection : /);
      expect(text).not.toContain("constat «");
    }
    expect(new Set(labels).size).toBe(STATUS_FINDING_CODES.length);
  });

  it("signale les oppositions transmises en attente depuis plus d'une heure, URGENT à partir de 7 jours", () => {
    expect(
      prospectionFindings(fresh, { pending: 2, oldest: minutesAgo(59) }, NOW)
    ).toEqual([]);
    expect(
      prospectionFindings(fresh, { pending: 2, oldest: minutesAgo(90) }, NOW)
    ).toEqual([
      "Prospection : 2 oppositions transmises par le site en attente depuis 1 heure.",
    ]);
    const week = prospectionFindings(
      fresh,
      { pending: 1, oldest: minutesAgo(7 * 24 * 60 + 5) },
      NOW
    );
    expect(week).toEqual([
      "URGENT Prospection : 1 opposition transmise par le site en attente depuis 7 jours.",
    ]);
    // Même sans état du robot (ligne absente), l'attente du site se voit, et reste URGENT à 7 jours.
    expect(
      prospectionFindings(
        undefined,
        { pending: 1, oldest: minutesAgo(120) },
        NOW
      )
    ).toHaveLength(1);
    expect(
      prospectionFindings(
        undefined,
        { pending: 1, oldest: minutesAgo(8 * 24 * 60) },
        NOW
      )
    ).toEqual([
      "URGENT Prospection : 1 opposition transmise par le site en attente depuis 8 jours.",
    ]);
    // Robot vu puis silencieux : l'attente reste URGENT, après le constat du silence.
    expect(
      prospectionFindings(
        { ...fresh, heartbeat_at: minutesAgo(3 * 60) },
        { pending: 1, oldest: minutesAgo(8 * 24 * 60) },
        NOW
      )
    ).toEqual([
      "Prospection : robot silencieux depuis 3 h.",
      "URGENT Prospection : 1 opposition transmise par le site en attente depuis 8 jours.",
    ]);
  });

  it("robot jamais vu (l'état laissé par 0007) : les oppositions transmises attendent son premier démarrage, pour information, jamais URGENT", () => {
    const neverSeen = { ...fresh, heartbeat_at: null, daily_at: null };
    const week = prospectionFindings(
      neverSeen,
      { pending: 1, oldest: minutesAgo(8 * 24 * 60) },
      NOW
    );
    expect(week).toEqual([
      ROBOT_NEVER_SEEN_FINDING,
      "Prospection : 1 opposition transmise par le site, en attente depuis 8 jours du premier démarrage du robot (non déployé) ; rien ne part d'ici là.",
    ]);
    expect(week.some(finding => finding.startsWith("URGENT"))).toBe(false);
    expect(
      prospectionFindings(
        neverSeen,
        { pending: 3, oldest: minutesAgo(90) },
        NOW
      )
    ).toEqual([
      ROBOT_NEVER_SEEN_FINDING,
      "Prospection : 3 oppositions transmises par le site, en attente depuis 1 heure du premier démarrage du robot (non déployé) ; rien ne part d'ici là.",
    ]);
    // Moins d'une heure : rien de plus que « robot jamais vu ».
    expect(
      prospectionFindings(
        neverSeen,
        { pending: 1, oldest: minutesAgo(30) },
        NOW
      )
    ).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    // Une année d'attente n'en fait pas une urgence tant que le robot n'a jamais tourné.
    expect(
      pendingOppositionsFinding(2, 365 * 24, { robotNeverSeen: true })
    ).toBe(
      "Prospection : 2 oppositions transmises par le site, en attente depuis 365 jours du premier démarrage du robot (non déployé) ; rien ne part d'ici là."
    );
  });

  it("robot jamais vu : la tête actuelle du journal (lue faute de relevé) part comme ancre", () => {
    expect(
      prospectionFindings(
        {
          ...fresh,
          heartbeat_at: null,
          daily_at: null,
          chain_head: "fedcba9876543210",
        },
        { pending: 0, oldest: null },
        NOW
      )
    ).toEqual([
      ROBOT_NEVER_SEEN_FINDING,
      "Prospection : tête de la chaîne du journal fedcba9876543210.",
    ]);
  });

  it("lit l'état et la boîte de dépôt en un lot, borné par statement_timeout", async () => {
    let statements: unknown[] = [];
    database.current = {
      ...fakeDb(async () => []),
      batch: async (queries: unknown[]) => {
        statements = queries;
        return [
          [],
          [{ ...fresh, chain_head: "abcdef0123456789" }],
          [{ pending: 0, oldest: null }],
        ];
      },
    };
    await expect(readProspectionFindings(NOW)).resolves.toEqual([
      "Prospection : tête de la chaîne du journal abcdef0123456789.",
    ]);
    expect(statements).toHaveLength(3);
    expect(JSON.stringify(statements[0])).toContain("statement_timeout");
    // Tête relevée par le robot, sinon la dernière empreinte du journal : une seule instruction du lot.
    const status = JSON.stringify(statements[1]);
    expect(status).toContain("coalesce(s.chain_head");
    expect(status).toContain("prospection.prosp_audit_logs");
    expect(status).not.toContain("prosp_audit_chain_head");
  });

  it("base absente ou schéma absent (42P01) : aucun constat", async () => {
    database.current = null;
    await expect(readProspectionFindings(NOW)).resolves.toEqual([]);
    database.current = fakeDb(async () => {
      throw Object.assign(new Error("relation does not exist"), {
        code: "42P01",
      });
    });
    await expect(readProspectionFindings(NOW)).resolves.toEqual([]);
  });

  it("toute autre erreur, ou plus de 2 s : « état illisible »", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    database.current = fakeDb(async () => {
      throw Object.assign(new Error("permission denied"), { code: "42501" });
    });
    await expect(readProspectionFindings(NOW)).resolves.toEqual([
      STATUS_UNREADABLE_FINDING,
    ]);
    vi.useFakeTimers();
    database.current = fakeDb(() => new Promise(() => undefined));
    const pending = readProspectionFindings(NOW);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual([STATUS_UNREADABLE_FINDING]);
  });
});
