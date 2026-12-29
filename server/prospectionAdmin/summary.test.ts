import { afterEach, describe, expect, it, vi } from "vitest";
import { STATUS_FINDING_CODES } from "../../shared/prospection/constants";
import {
  chainHeadFinding,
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
 * robot, l'arrêt général et les oppositions transmises qui attendent, en
 * une lecture bornée à 2 s ; jamais une adresse ; schéma absent ou base
 * absente : aucun constat ; toute autre erreur, ou le délai dépassé :
 * « état illisible ». Robot jamais vu sous l'arrêt général : pas de
 * constat « jamais vu », sauf alerte ouverte. La tête relevée par la passe
 * quotidienne est un constat (le bilan part chaque jour) ; la tête actuelle,
 * faute de relevé, est une ancre, à part.
 */

const NOW = new Date("2026-12-25T08:00:00Z");
const minutesAgo = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000);
const fresh = {
  heartbeat_at: minutesAgo(1),
  daily_at: minutesAgo(60),
  findings: [] as unknown,
  chain_head: null as string | null,
  live_head: null as string | null,
  general_stop: false as unknown,
  open_alerts: false as unknown,
};
/** prosp_status et prosp_settings tels que 0007 les pose, et que la production les garde : jamais vu, à l'arrêt. */
const installed = {
  ...fresh,
  heartbeat_at: null,
  daily_at: null,
  general_stop: true,
};
/** Les seuls constats (sans l'ancre du journal, la tête actuelle). */
const findingsOf = (...args: Parameters<typeof prospectionFindings>) =>
  prospectionFindings(...args).findings;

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
    const { findings, anchor } = prospectionFindings(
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
        live_head: "fedcba9876543210",
      },
      { pending: 0, oldest: null },
      NOW
    );
    expect(findings.length).toBeGreaterThanOrEqual(8);
    for (const finding of findings) {
      expect(finding.startsWith("Prospection :")).toBe(true);
      expect(finding).not.toContain("@");
    }
    // La tête relevée par la passe quotidienne est un constat, après ceux de l'état précalculé ; pas d'ancre.
    expect(findings.at(-1)).toBe(
      "Prospection : tête de la chaîne du journal 0123456789abcdef."
    );
    expect(anchor).toBeNull();
    expect(findings.some(finding => finding.includes("arrêt général"))).toBe(
      true
    );
    expect(findings.some(finding => finding.includes("silencieux"))).toBe(
      false
    );
  });

  it("signale un robot silencieux : battement de plus de 15 min ou passage quotidien de plus de 26 h", () => {
    expect(
      findingsOf({ ...fresh, heartbeat_at: minutesAgo(16) }, undefined, NOW)
    ).toContain("Prospection : robot silencieux depuis 16 min.");
    expect(
      findingsOf({ ...fresh, heartbeat_at: minutesAgo(14) }, undefined, NOW)
    ).toEqual([]);
    expect(
      findingsOf({ ...fresh, daily_at: minutesAgo(27 * 60) }, undefined, NOW)
    ).toContain("Prospection : robot silencieux depuis 27 h.");
    expect(
      findingsOf(
        { ...fresh, heartbeat_at: minutesAgo(3 * 60 + 10) },
        undefined,
        NOW
      )
    ).toContain("Prospection : robot silencieux depuis 3 h.");
    // Une passe quotidienne sans battement : silencieux depuis cette passe, récente ou non.
    expect(
      findingsOf(
        { ...fresh, heartbeat_at: null, daily_at: minutesAgo(5 * 60) },
        undefined,
        NOW
      )
    ).toEqual(["Prospection : robot silencieux depuis 5 h."]);
    expect(
      findingsOf(
        { ...fresh, heartbeat_at: null, daily_at: minutesAgo(30 * 60) },
        undefined,
        NOW
      )
    ).toEqual(["Prospection : robot silencieux depuis 30 h."]);
  });

  it("distingue un robot jamais vu, et une passe quotidienne jamais faite", () => {
    expect(
      findingsOf(
        { ...fresh, heartbeat_at: null, daily_at: null },
        undefined,
        NOW
      )
    ).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    expect(findingsOf({ ...fresh, daily_at: null }, undefined, NOW)).toEqual([
      DAILY_NEVER_RUN_FINDING,
    ]);
  });

  it("robot jamais vu sous l'arrêt général (l'installation, la production aujourd'hui) : aucun constat du jour", () => {
    expect(prospectionFindings(installed, undefined, NOW)).toEqual({
      findings: [],
      anchor: null,
    });
    expect(
      prospectionFindings(installed, { pending: 0, oldest: null }, NOW)
    ).toEqual({ findings: [], anchor: null });
    // Une transmission de moins d'une heure n'en fait pas un constat non plus.
    expect(
      findingsOf(installed, { pending: 1, oldest: minutesAgo(30) }, NOW)
    ).toEqual([]);
  });

  it("robot jamais vu, arrêt levé : le propriétaire attend le robot, le constat part", () => {
    expect(
      findingsOf({ ...installed, general_stop: false }, undefined, NOW)
    ).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    // Ligne des réglages absente (arrêt inconnu) : tenu pour levé, le constat part.
    expect(
      findingsOf({ ...installed, general_stop: null }, undefined, NOW)
    ).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    // Un robot déjà vu n'est jamais « jamais vu », arrêté ou non.
    expect(
      findingsOf({ ...fresh, general_stop: true }, undefined, NOW)
    ).toEqual([]);
  });

  it("robot jamais vu sous l'arrêt général, une alerte ouverte (robot déployé qui refuse de démarrer) : le constat part quand même", () => {
    expect(
      prospectionFindings(
        { ...installed, open_alerts: true, live_head: "fedcba9876543210" },
        { pending: 0, oldest: null },
        NOW
      )
    ).toEqual({
      findings: [ROBOT_NEVER_SEEN_FINDING],
      anchor: chainHeadFinding("fedcba9876543210"),
    });
    // Sans alerte ouverte, rien ; une alerte ouverte ne change rien pour un robot déjà vu.
    expect(
      findingsOf({ ...installed, open_alerts: false }, undefined, NOW)
    ).toEqual([]);
    expect(
      findingsOf(
        { ...fresh, general_stop: true, open_alerts: true },
        undefined,
        NOW
      )
    ).toEqual([]);
  });

  it("robot en service, aucun constat : la tête relevée par la passe quotidienne part seule, chaque jour (contrôle d'ancrage)", () => {
    expect(
      prospectionFindings(
        {
          ...fresh,
          chain_head: "0123456789abcdef",
          live_head: "fedcba9876543210",
        },
        { pending: 0, oldest: null },
        NOW
      )
    ).toEqual({
      findings: [chainHeadFinding("0123456789abcdef")],
      anchor: null,
    });
    // Robot silencieux : le silence, puis la tête relevée, puis l'attente (l'ordre des constats d'avant).
    expect(
      prospectionFindings(
        {
          ...fresh,
          heartbeat_at: minutesAgo(3 * 60),
          chain_head: "0123456789abcdef",
        },
        { pending: 1, oldest: minutesAgo(8 * 24 * 60) },
        NOW
      )
    ).toEqual({
      findings: [
        "Prospection : robot silencieux depuis 3 h.",
        chainHeadFinding("0123456789abcdef"),
        "URGENT Prospection : 1 opposition transmise par le site en attente depuis 8 jours.",
      ],
      anchor: null,
    });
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
      findingsOf(fresh, { pending: 2, oldest: minutesAgo(59) }, NOW)
    ).toEqual([]);
    expect(
      findingsOf(fresh, { pending: 2, oldest: minutesAgo(90) }, NOW)
    ).toEqual([
      "Prospection : 2 oppositions transmises par le site en attente depuis 1 heure.",
    ]);
    const week = findingsOf(
      fresh,
      { pending: 1, oldest: minutesAgo(7 * 24 * 60 + 5) },
      NOW
    );
    expect(week).toEqual([
      "URGENT Prospection : 1 opposition transmise par le site en attente depuis 7 jours.",
    ]);
    // Même sans état du robot (ligne absente), l'attente du site se voit, et reste URGENT à 7 jours.
    expect(
      findingsOf(undefined, { pending: 1, oldest: minutesAgo(120) }, NOW)
    ).toHaveLength(1);
    expect(
      findingsOf(
        undefined,
        { pending: 1, oldest: minutesAgo(8 * 24 * 60) },
        NOW
      )
    ).toEqual([
      "URGENT Prospection : 1 opposition transmise par le site en attente depuis 8 jours.",
    ]);
    // Robot vu puis silencieux : l'attente reste URGENT, après le constat du silence.
    expect(
      findingsOf(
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
    // Sous l'arrêt général : la seule ligne est l'information sur l'attente.
    const week = findingsOf(
      installed,
      { pending: 1, oldest: minutesAgo(8 * 24 * 60) },
      NOW
    );
    expect(week).toEqual([
      "Prospection : 1 opposition transmise par le site, en attente du premier démarrage du robot (non déployé) depuis 8 jours ; rien ne part d'ici là.",
    ]);
    expect(week.some(finding => finding.startsWith("URGENT"))).toBe(false);
    expect(
      findingsOf(installed, { pending: 3, oldest: minutesAgo(90) }, NOW)
    ).toEqual([
      "Prospection : 3 oppositions transmises par le site, en attente du premier démarrage du robot (non déployé) depuis 1 heure ; rien ne part d'ici là.",
    ]);
    // Arrêt levé : « robot jamais vu », puis la même information.
    const lifted = { ...installed, general_stop: false };
    expect(
      findingsOf(lifted, { pending: 1, oldest: minutesAgo(8 * 24 * 60) }, NOW)
    ).toEqual([
      ROBOT_NEVER_SEEN_FINDING,
      pendingOppositionsFinding(1, 8 * 24, { robotNeverSeen: true }),
    ]);
    // Moins d'une heure : rien de plus que « robot jamais vu ».
    expect(
      findingsOf(lifted, { pending: 1, oldest: minutesAgo(30) }, NOW)
    ).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    // Une année d'attente n'en fait pas une urgence tant que le robot n'a jamais tourné.
    expect(
      pendingOppositionsFinding(2, 365 * 24, { robotNeverSeen: true })
    ).toBe(
      "Prospection : 2 oppositions transmises par le site, en attente du premier démarrage du robot (non déployé) depuis 365 jours ; rien ne part d'ici là."
    );
  });

  it("robot jamais vu : la tête actuelle du journal (lue faute de relevé) est l'ancre, à part des constats", () => {
    expect(
      prospectionFindings(
        { ...installed, live_head: "fedcba9876543210" },
        { pending: 0, oldest: null },
        NOW
      )
    ).toEqual({
      findings: [],
      anchor: "Prospection : tête de la chaîne du journal fedcba9876543210.",
    });
    expect(
      prospectionFindings(
        { ...installed, general_stop: false, live_head: "fedcba9876543210" },
        { pending: 0, oldest: null },
        NOW
      )
    ).toEqual({
      findings: [ROBOT_NEVER_SEEN_FINDING],
      anchor: "Prospection : tête de la chaîne du journal fedcba9876543210.",
    });
  });

  it("lit l'état et la boîte de dépôt en un lot, borné par statement_timeout", async () => {
    let statements: unknown[] = [];
    database.current = {
      ...fakeDb(async () => []),
      batch: async (queries: unknown[]) => {
        statements = queries;
        return [
          [],
          [
            {
              ...fresh,
              chain_head: "abcdef0123456789",
              live_head: "0123456789abcdef",
            },
          ],
          [{ pending: 0, oldest: null }],
        ];
      },
    };
    await expect(readProspectionFindings(NOW)).resolves.toEqual({
      findings: [
        "Prospection : tête de la chaîne du journal abcdef0123456789.",
      ],
      anchor: null,
    });
    expect(statements).toHaveLength(3);
    expect(JSON.stringify(statements[0])).toContain("statement_timeout");
    // Tête relevée par le robot et dernière empreinte du journal à part, arrêt général et alertes ouvertes : une seule instruction du lot.
    const status = JSON.stringify(statements[1]);
    expect(status).not.toContain("coalesce(s.chain_head");
    expect(status).toContain("s.chain_head");
    expect(status).toContain("AS live_head");
    expect(status).toContain("prospection.prosp_audit_logs");
    expect(status).not.toContain("prosp_audit_chain_head");
    expect(status).toContain("general_stop");
    expect(status).toContain("prospection.prosp_settings");
    expect(status).toContain("prospection.prosp_alerts");
    expect(status).toContain("AS open_alerts");
  });

  it("robot jamais vu : l'arrêt général lu dans le même lot décide du constat", async () => {
    const answer = { status: {} as Record<string, unknown> };
    database.current = {
      ...fakeDb(async () => []),
      batch: async () => [[], [answer.status], [{ pending: 0, oldest: null }]],
    };
    answer.status = { ...installed };
    await expect(readProspectionFindings(NOW)).resolves.toEqual({
      findings: [],
      anchor: null,
    });
    answer.status = { ...installed, general_stop: false };
    await expect(readProspectionFindings(NOW)).resolves.toEqual({
      findings: [ROBOT_NEVER_SEEN_FINDING],
      anchor: null,
    });
    // Une alerte ouverte, lue dans le même lot, le fait partir sous l'arrêt aussi.
    answer.status = { ...installed, open_alerts: true };
    await expect(readProspectionFindings(NOW)).resolves.toEqual({
      findings: [ROBOT_NEVER_SEEN_FINDING],
      anchor: null,
    });
  });

  it("base absente ou schéma absent (42P01) : aucun constat", async () => {
    database.current = null;
    await expect(readProspectionFindings(NOW)).resolves.toEqual({
      findings: [],
      anchor: null,
    });
    database.current = fakeDb(async () => {
      throw Object.assign(new Error("relation does not exist"), {
        code: "42P01",
      });
    });
    await expect(readProspectionFindings(NOW)).resolves.toEqual({
      findings: [],
      anchor: null,
    });
  });

  it("toute autre erreur, ou plus de 2 s : « état illisible »", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    database.current = fakeDb(async () => {
      throw Object.assign(new Error("permission denied"), { code: "42501" });
    });
    await expect(readProspectionFindings(NOW)).resolves.toEqual({
      findings: [STATUS_UNREADABLE_FINDING],
      anchor: null,
    });
    vi.useFakeTimers();
    database.current = fakeDb(() => new Promise(() => undefined));
    const pending = readProspectionFindings(NOW);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual({
      findings: [STATUS_UNREADABLE_FINDING],
      anchor: null,
    });
  });
});
