import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAuthorizedVercelCronRequest } from "../_core/cronAuth";
import {
  runMonitoredScheduledJob,
  scheduledJobMonitorVariable,
} from "../_core/scheduledJobMonitor";
import { generateHandoffKeyPair } from "../exclusionHandoff";
import { stepTimeoutMs } from "../processingDeadline";
import type { RobotPass } from "./config";
import { createRobotDb, type RobotDb } from "./db/client";
import {
  CRITICAL_STEPS,
  GATE_REFRESH_MS,
  PASS_BUDGET_MS,
  runDaily,
  runTick,
  type PassResult,
} from "./runtime";
import { useNoNetwork } from "./testing/noNetwork";
import { createMemoryUrgentChannel } from "./urgentChannel";
import * as handlersModule from "./vercel/handlers";
import { createRobotHandlers } from "./vercel/handlers";

const network = useNoNetwork();

// The real functions, watched: the handlers must go through them.
vi.mock("../_core/scheduledJobMonitor", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../_core/scheduledJobMonitor")>();
  return {
    ...actual,
    runMonitoredScheduledJob: vi.fn(actual.runMonitoredScheduledJob),
  };
});
vi.mock("../_core/cronAuth", async importOriginal => {
  const actual = await importOriginal<typeof import("../_core/cronAuth")>();
  return {
    ...actual,
    isAuthorizedVercelCronRequest: vi.fn(actual.isAuthorizedVercelCronRequest),
  };
});

const handoff = generateHandoffKeyPair();
const CRON_SECRET = `cron-${randomBytes(24).toString("hex")}`;
const STOP_TOKEN = `stop-${randomBytes(24).toString("hex")}`;
const URGENT_URL = "https://alertes.example/robot/hook-5e2a";
const PROBES: Readonly<Record<RobotPass, string>> = {
  tick: "https://sondes.example/ping/tick-91c2",
  work: "https://sondes.example/ping/work-4d8e",
  daily: "https://sondes.example/ping/daily-0b6f",
};

function productionEnv(): Record<string, string> {
  return {
    ROBOT_ENV: "production",
    ROBOT_DATABASE_URL: "postgresql://prosp_robot:mdp@db.robot.example/robot",
    ROBOT_EXCLUSION_PEPPER: randomBytes(32).toString("base64"),
    ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
    CRON_SECRET,
    ROBOT_EMERGENCY_STOP_TOKEN: STOP_TOKEN,
    ROBOT_URGENT_ALERT_URL: URGENT_URL,
    ROBOT_PROBE_URL_TICK: PROBES.tick,
    ROBOT_PROBE_URL_WORK: PROBES.work,
    ROBOT_PROBE_URL_DAILY: PROBES.daily,
  };
}

/** A fetch that answers 200 and records the method and URL of each call. */
function fakeFetch() {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(url),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function setup(
  env: Record<string, string>,
  options: Partial<Parameters<typeof createRobotHandlers>[0]> = {}
) {
  let now = Date.parse("2027-02-03T10:00:00Z");
  const fetch = fakeFetch();
  const handlers = createRobotHandlers({
    env,
    context: "test",
    now: () => now,
    fetchImpl: fetch.fetchImpl,
    handoffPublicKey: handoff.publicKeyX,
    ...options,
  });
  return {
    handlers,
    calls: fetch.calls,
    fetchImpl: fetch.fetchImpl,
    advance: (ms: number) => (now += ms),
  };
}

const request = (path: string, authorization?: string, method = "GET") =>
  new Request(`https://robot.example${path}`, {
    method,
    headers: authorization ? { authorization } : {},
  });
const bearer = (secret: string) => `Bearer ${secret}`;

async function body(response: Response) {
  return JSON.parse(await response.text()) as Record<string, unknown>;
}

const passRoutes = [
  ["tick", "tickGET"],
  ["work", "workGET"],
  ["daily", "dailyGET"],
] as const;

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("routes du robot (server/robot/vercel/handlers.ts)", () => {
  it.each(passRoutes)(
    "%s : 403 sans le secret des tâches du robot ou avec un autre, sans lancer la passe ni sa sonde",
    async (pass, route) => {
      const run = vi.fn();
      const { handlers, calls } = setup(productionEnv(), {
        passes: { [pass]: run },
      });
      for (const authorization of [
        undefined,
        "Bearer ",
        bearer("mauvais-secret"),
        bearer(STOP_TOKEN),
        CRON_SECRET,
      ]) {
        const response = await handlers[route](
          request(`/api/${pass}`, authorization)
        );
        expect(response.status, String(authorization)).toBe(403);
        expect(await body(response)).toEqual({ error: "cron-only" });
      }
      expect(run).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    }
  );

  it.each(passRoutes)(
    "%s : passe sous son délai puis appelle sa sonde par runMonitoredScheduledJob",
    async (pass, route) => {
      let budget = 0;
      const { handlers, calls, fetchImpl } = setup(productionEnv(), {
        passes: {
          [pass]: async () => {
            budget = stepTimeoutMs("test", Number.MAX_SAFE_INTEGER, {
              minimumMs: 1,
            });
            return {
              pass,
              outcome: "skipped",
              reason: "database_not_installed",
              gatedWork: true,
            };
          },
        },
      });
      const response = await handlers[route](
        request(`/api/${pass}`, bearer(CRON_SECRET))
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await body(response)).toEqual({
        pass,
        outcome: "skipped",
        reason: "database_not_installed",
        gatedWork: true,
        fullCodes: [],
      });
      expect(budget).toBe(PASS_BUDGET_MS[pass]);
      const path = `/api/${pass}`;
      expect(runMonitoredScheduledJob).toHaveBeenCalledWith(
        path,
        expect.any(Function),
        {
          environment: { [scheduledJobMonitorVariable(path)]: PROBES[pass] },
          fetchImpl,
        }
      );
      expect(calls).toEqual([{ method: "GET", url: PROBES[pass] }]);
    }
  );

  it("appelle la sonde suivie de /fail quand la passe échoue, et répond 500 sans le détail", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { handlers, calls } = setup(productionEnv(), {
      passes: {
        daily: async () => {
          throw new Error("panne simulée");
        },
      },
    });
    const response = await handlers.dailyGET(
      request("/api/daily", bearer(CRON_SECRET))
    );
    expect(response.status).toBe(500);
    expect(await body(response)).toEqual({
      error: "robot_pass_failed",
      pass: "daily",
    });
    expect(calls).toEqual([{ method: "GET", url: `${PROBES.daily}/fail` }]);
  });

  describe("pas critiques (CRITICAL_STEPS) : une passe finie dont l’un a échoué appelle /fail", () => {
    /** Une base qui refuse chaque instruction, comme PostgreSQL après un REVOKE ; la requête de drizzle échoue quand on l’attend. */
    function refusingDb(): RobotDb {
      const refused = () => {
        const query = Promise.reject(
          Object.assign(new Error("permission denied for schema prospection"), {
            code: "42501",
          })
        );
        query.catch(() => undefined);
        return query;
      };
      return { execute: refused, batch: refused } as unknown as RobotDb;
    }

    const done = (
      pass: RobotPass,
      steps: Record<string, string>
    ): PassResult => ({
      pass,
      outcome: "done",
      steps,
      gatedWork: true,
    });

    it("nomme les pas qui protègent les personnes, et aucun dans la passe de travail", () => {
      expect(CRITICAL_STEPS).toEqual({
        tick: [
          "heartbeat",
          "inbox",
          "rights",
          "staleImports",
          "imports",
          "forward",
          "urgentAlerts",
        ],
        work: [],
        daily: [
          "day28",
          "purgeContacts",
          "purgePages",
          "cleanup",
          "dailyMark",
          "status",
        ],
      });
    });

    it.each<{
      pass: "tick" | "daily";
      steps: Record<string, string>;
      failed: string[];
    }>([
      {
        pass: "tick",
        steps: { heartbeat: "ok", inbox: "failed", poll: "not_due" },
        failed: ["inbox"],
      },
      {
        pass: "tick",
        steps: {
          heartbeat: "status_row_missing",
          forward: "failed",
          urgentAlerts: "failed",
        },
        failed: ["heartbeat", "forward", "urgentAlerts"],
      },
      {
        pass: "daily",
        steps: {
          day28: "failed",
          purgeContacts: "erased:0,failed:0,complete:true",
          status: "failed",
        },
        failed: ["day28", "status"],
      },
      {
        pass: "daily",
        steps: { dailyMark: "status_row_missing" },
        failed: ["dailyMark"],
      },
    ])(
      "$pass : $failed en échec, répond 500 avec ces pas et appelle la sonde suivie de /fail",
      async ({ pass, steps, failed }) => {
        const route = passRoutes.find(([name]) => name === pass)![1];
        const error = vi
          .spyOn(console, "error")
          .mockImplementation(() => undefined);
        const result = done(pass, steps);
        const { handlers, calls } = setup(productionEnv(), {
          passes: { [pass]: async () => result },
        });
        const response = await handlers[route](
          request(`/api/${pass}`, bearer(CRON_SECRET))
        );
        expect(response.status).toBe(500);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await body(response)).toEqual({
          error: "robot_critical_steps_failed",
          failedCriticalSteps: failed,
          ...result,
          fullCodes: [],
        });
        expect(calls).toEqual([{ method: "GET", url: `${PROBES[pass]}/fail` }]);
        expect(error).toHaveBeenCalledWith(
          `[Robot] ${pass} pass: critical steps failed (${failed.join(", ")})`
        );
      }
    );

    it.each([
      [
        "tick",
        "tickGET",
        {
          heartbeat: "ok",
          inbox: "recorded:0,unreadable:0,failed:2",
          forward: "forwarded:0,failed:3",
          poll: "failed",
          requestedReconciliation: "failed",
          recoverQueued: "failed",
          silence: "failed",
          push: "failed",
          pause: "failed",
          inboxStale: "failed",
        },
      ],
      [
        "work",
        "workGET",
        {
          staleJobs: "failed",
          dataImports: "failed",
          readSite: "failed",
          extract: "failed",
        },
      ],
      [
        "daily",
        "dailyGET",
        {
          day28: "erased:0,skipped_pushed:0,failed:4,control:4",
          expireAiReservations: "failed",
          nearDeadline: "failed",
          reconcile: "failed",
          silenceReported: "failed",
          compliance: "failed",
          outdateFacts: "failed",
          dailyMark: "ok",
        },
      ],
    ] as const)(
      "%s : des pas non critiques en échec, ou des lignes refusées dans un pas, gardent 200 et la sonde sans /fail",
      async (pass, route, steps) => {
        const result = done(pass, steps);
        const { handlers, calls } = setup(productionEnv(), {
          passes: { [pass]: async () => result },
        });
        const response = await handlers[route](
          request(`/api/${pass}`, bearer(CRON_SECRET))
        );
        expect(response.status).toBe(200);
        expect(await body(response)).toEqual({ ...result, fullCodes: [] });
        expect(calls).toEqual([{ method: "GET", url: PROBES[pass] }]);
      }
    );

    it("les vraies passes du tick et du jour, sur une base qui refuse tout, échouent sur chacun de leurs pas critiques", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const now = () => Date.parse("2027-02-03T10:00:00Z");
      const { handlers, calls } = setup(productionEnv(), {
        passes: {
          tick: state =>
            runTick(
              { ...state, db: refusingDb() },
              {
                channel: () => createMemoryUrgentChannel(),
                sequencer: null,
                now,
              }
            ),
          daily: state => runDaily({ ...state, db: refusingDb() }, now),
        },
      });
      for (const [pass, route] of [
        ["tick", "tickGET"],
        ["daily", "dailyGET"],
      ] as const) {
        const response = await handlers[route](
          request(`/api/${pass}`, bearer(CRON_SECRET))
        );
        expect(response.status, pass).toBe(500);
        const answer = await body(response);
        // Chaque nom de la liste est un vrai pas de la passe : le renommer sans elle ferait échouer ce test.
        expect(answer.failedCriticalSteps, pass).toEqual(CRITICAL_STEPS[pass]);
        for (const name of CRITICAL_STEPS[pass])
          expect((answer.steps as Record<string, string>)[name], name).toBe(
            "failed"
          );
      }
      expect(calls).toEqual([
        { method: "GET", url: `${PROBES.tick}/fail` },
        { method: "GET", url: `${PROBES.daily}/fail` },
      ]);
    });
  });

  it("passe réellement les trois passes : sautées tant que la base n’existe pas", async () => {
    const { handlers } = setup(productionEnv());
    for (const [pass, route] of passRoutes) {
      const response = await handlers[route](
        request(`/api/${pass}`, bearer(CRON_SECRET))
      );
      expect(await body(response)).toMatchObject({
        pass,
        outcome: "skipped",
        reason: "database_not_installed",
      });
    }
  });

  it("répond 503 avec les codes, jamais les valeurs, quand la porte principale refuse, et envoie une alerte urgente", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const env = {
      ...productionEnv(),
      STRIPE_SECRET_KEY: "sk_live_valeur_du_site_123456",
    };
    const run = vi.fn();
    const { handlers, calls } = setup(env, { passes: { tick: run } });
    expect(
      (await handlers.tickGET(request("/api/tick", bearer("faux")))).status
    ).toBe(403);
    const response = await handlers.tickGET(
      request("/api/tick", bearer(CRON_SECRET))
    );
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      error: "robot_refused_to_start",
      codes: ["forbidden_variable_present:STRIPE_SECRET_KEY"],
    });
    for (const value of Object.values(env)) expect(text).not.toContain(value);
    expect(run).not.toHaveBeenCalled();
    // One urgent alert, no probe ping.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", url: URGENT_URL });
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      kind: "configuration_refused",
      reference: "forbidden_variable_present:STRIPE_SECRET_KEY",
      link: null,
    });
  });

  it("évalue les portes une fois par instance et de nouveau toutes les 10 minutes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const urgent = createMemoryUrgentChannel();
    const { handlers, advance } = setup(
      { ...productionEnv(), DATABASE_URL: "postgres://site@db.example/site" },
      { urgentChannel: urgent }
    );
    for (let index = 0; index < 3; index += 1)
      await handlers.healthGET(request("/api/health"));
    await handlers.tickGET(request("/api/tick", bearer(CRON_SECRET)));
    expect(urgent.sent).toHaveLength(1);
    advance(GATE_REFRESH_MS - 1);
    await handlers.healthGET(request("/api/health"));
    expect(urgent.sent).toHaveLength(1);
    advance(1);
    await handlers.healthGET(request("/api/health"));
    expect(urgent.sent).toHaveLength(2);
    expect(urgent.sent[0]).toEqual({
      kind: "configuration_refused",
      reference: "forbidden_variable_present:DATABASE_URL",
      link: null,
    });
  });

  describe("santé", () => {
    it("répond ok en public, sans aucun code", async () => {
      const { handlers } = setup(productionEnv());
      const response = await handlers.healthGET(request("/api/health"));
      expect(response.status).toBe(200);
      expect(await body(response)).toEqual({
        status: "ok",
        timestamp: "2027-02-03T10:00:00.000Z",
      });
    });

    it("répond degraded quand seule la porte complète refuse, les codes seulement avec le secret des tâches", async () => {
      const env = productionEnv();
      delete env.ROBOT_PROBE_URL_WORK;
      const { handlers } = setup(env);
      const anonymous = await handlers.healthGET(request("/api/health"));
      expect(anonymous.status).toBe(200);
      expect(await body(anonymous)).toEqual({
        status: "degraded",
        timestamp: "2027-02-03T10:00:00.000Z",
      });
      const authorized = await handlers.healthGET(
        request("/api/health", bearer(CRON_SECRET))
      );
      expect(await body(authorized)).toEqual({
        status: "degraded",
        timestamp: "2027-02-03T10:00:00.000Z",
        core: [],
        full: ["missing_variable:ROBOT_PROBE_URL_WORK"],
        warnings: [],
      });
      // The ungated lane keeps running: the tick is served.
      expect(
        (await handlers.tickGET(request("/api/tick", bearer(CRON_SECRET))))
          .status
      ).toBe(200);
    });

    it("répond 503 refused quand la porte principale refuse, sans dire pourquoi en public", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const env = productionEnv();
      delete env.ROBOT_EXCLUSION_PEPPER;
      const { handlers } = setup(env);
      const anonymous = await handlers.healthGET(request("/api/health"));
      expect(anonymous.status).toBe(503);
      expect(await body(anonymous)).toEqual({
        status: "refused",
        timestamp: "2027-02-03T10:00:00.000Z",
      });
      expect(
        await body(
          await handlers.healthGET(request("/api/health", bearer(CRON_SECRET)))
        )
      ).toMatchObject({
        status: "refused",
        core: ["missing_variable:ROBOT_EXCLUSION_PEPPER"],
      });
    });

    it("refuse aussitôt le client d’une chaîne que neon() refuserait, sans requête ni la chaîne au journal", async () => {
      const error = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      for (const [url, message] of [
        [
          // Sans base : neon() 1.1 la prenait, 1.2 la refuse à la première requête.
          "postgresql://prosp_robot:synthetic-robot-password@db.robot.example",
          "Database connection string for `neon()` must be a postgresql: or postgres: URL with a user, a host and a database.",
        ],
        [
          // Un mot de passe que neon() 1.1 ne savait pas décoder.
          "postgresql://prosp_robot:synthetic-robot%zzpassword@db.robot.example/robot",
          "Database connection string provided to `neon()` is not a valid URL.",
        ],
      ] as const) {
        error.mockClear();
        const { handlers, calls } = setup(
          { ...productionEnv(), ROBOT_DATABASE_URL: url },
          { database: createRobotDb }
        );
        expect(
          await body(
            await handlers.healthGET(
              request("/api/health", bearer(CRON_SECRET))
            )
          )
        ).toMatchObject({ status: "refused", core: ["database_unreachable"] });
        expect(
          error.mock.calls
            .map(([line]) => String(line))
            .filter(line => line.startsWith("{"))
            .map(line => JSON.parse(line) as unknown)
        ).toEqual([
          { label: "[Robot] database client refused", name: "Error", message },
        ]);
        expect(JSON.stringify(error.mock.calls)).not.toMatch(
          /synthetic-robot|prosp_robot|db\.robot\.example/
        );
        // Only the urgent alert left: no query went to the database.
        expect(calls.map(call => new URL(call.url).hostname)).toEqual([
          new URL(URGENT_URL).hostname,
        ]);
      }
    });
  });

  describe("arrêt d’urgence", () => {
    it("refuse sans le jeton d’arrêt, avec un autre jeton ou avec le secret des tâches", async () => {
      const { handlers } = setup(productionEnv());
      for (const authorization of [
        undefined,
        bearer("mauvais"),
        bearer(CRON_SECRET),
        bearer(`${STOP_TOKEN}x`),
        bearer(STOP_TOKEN.slice(0, -1)),
        STOP_TOKEN,
      ]) {
        const response = await handlers.stopPOST(
          request("/api/stop", authorization, "POST")
        );
        expect(response.status, String(authorization)).toBe(403);
        expect(await body(response)).toEqual({ error: "forbidden" });
      }
    });

    it("compare le jeton en temps constant (comparaison des routes planifiées du site)", async () => {
      const { handlers } = setup(productionEnv());
      await handlers.stopPOST(request("/api/stop", bearer(STOP_TOKEN), "POST"));
      expect(isAuthorizedVercelCronRequest).toHaveBeenCalledWith(
        bearer(STOP_TOKEN),
        STOP_TOKEN
      );
    });

    it("ne prétend pas avoir arrêté le robot tant que la base n’existe pas", async () => {
      const { handlers } = setup(productionEnv());
      const response = await handlers.stopPOST(
        request("/api/stop", bearer(STOP_TOKEN), "POST")
      );
      expect(response.status).toBe(503);
      expect(await body(response)).toEqual({
        error: "emergency_stop_unavailable",
        reason: "database_not_installed",
      });
    });

    it("refuse tout appel quand aucun jeton d’arrêt n’est configuré, et répond 503 sur un refus de la porte principale", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const env = productionEnv();
      delete env.ROBOT_EMERGENCY_STOP_TOKEN;
      const unconfigured = setup(env).handlers;
      expect(
        (await unconfigured.stopPOST(request("/api/stop", "Bearer ", "POST")))
          .status
      ).toBe(403);
      expect(
        (
          await unconfigured.stopPOST(
            request("/api/stop", bearer("undefined"), "POST")
          )
        ).status
      ).toBe(403);
      const refused = setup({
        ...productionEnv(),
        PGHOST: "db.example",
      }).handlers;
      const response = await refused.stopPOST(
        request("/api/stop", bearer(STOP_TOKEN), "POST")
      );
      expect(response.status).toBe(503);
      expect(await body(response)).toEqual({
        error: "robot_refused_to_start",
        codes: ["forbidden_variable_present:PGHOST"],
      });
    });
  });

  describe("aucun repli sur le CRON_SECRET de process.env (celui du projet sur Vercel)", () => {
    it("refuse le secret des tâches sur l’arrêt quand le jeton d’arrêt manque, est trop court ou le réutilise", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.stubEnv("CRON_SECRET", CRON_SECRET);
      for (const token of [undefined, CRON_SECRET, "court"]) {
        const env = productionEnv();
        if (token === undefined) delete env.ROBOT_EMERGENCY_STOP_TOKEN;
        else env.ROBOT_EMERGENCY_STOP_TOKEN = token;
        const { handlers } = setup(env);
        for (const authorization of [
          bearer(CRON_SECRET),
          ...(token ? [bearer(token)] : []),
        ]) {
          const response = await handlers.stopPOST(
            request("/api/stop", authorization, "POST")
          );
          expect(response.status, `${String(token)} ${authorization}`).toBe(
            403
          );
          expect(await body(response)).toEqual({ error: "forbidden" });
        }
      }
    });

    it("refuse sur les passes et la santé un CRON_SECRET que la configuration a refusé comme trop court", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.stubEnv("CRON_SECRET", "secret-court");
      const run = vi.fn();
      const { handlers } = setup(
        { ...productionEnv(), CRON_SECRET: "secret-court" },
        { passes: { tick: run, work: run, daily: run } }
      );
      for (const [pass, route] of passRoutes) {
        const response = await handlers[route](
          request(`/api/${pass}`, bearer("secret-court"))
        );
        expect(response.status, pass).toBe(403);
        expect(await body(response)).toEqual({ error: "cron-only" });
      }
      expect(run).not.toHaveBeenCalled();
      const health = await handlers.healthGET(
        request("/api/health", bearer("secret-court"))
      );
      expect(health.status).toBe(503);
      expect(await body(health)).toEqual({
        status: "refused",
        timestamp: "2027-02-03T10:00:00.000Z",
      });
    });
  });

  it("répond 404 au webhook du séquenceur tant qu’aucun adaptateur ne vérifie de webhook", async () => {
    const { handlers } = setup(productionEnv());
    const response = await handlers.webhookPOST(
      request("/api/sequencer-webhook", undefined, "POST")
    );
    expect(response.status).toBe(404);
  });

  it("exporte les six gestionnaires que re-exportent les fonctions de deploy/robot/api", () => {
    for (const name of [
      "tickGET",
      "workGET",
      "dailyGET",
      "healthGET",
      "webhookPOST",
      "stopPOST",
    ] as const)
      expect(typeof handlersModule[name], name).toBe("function");
  });

  it("n’a tenté aucune connexion réseau réelle", () => {
    expect(network.refused).toEqual([]);
  });
});
