import { randomBytes } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { generateHandoffKeyPair } from "../exclusionHandoff";
import type { RobotPass } from "./config";
import { createRobotDb } from "./db/client";
import { useLocalNeon, type LocalNeon } from "./testing/localNeon";
import { useNoNetwork } from "./testing/noNetwork";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "./testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "./testing/robotTestDb";
import { createMemoryUrgentChannel } from "./urgentChannel";
import { createRobotHandlers } from "./vercel/handlers";

useNoNetwork();

/**
 * Les sondes des passes sur un vrai PostgreSQL (CRITICAL_STEPS, runtime.ts) :
 * une base saine laisse chaque sonde au vert ; un droit retiré au robot après
 * la porte principale (une migration, un GRANT changé) fait échouer un pas
 * critique, et la route répond 500 et appelle la sonde suivie de /fail au
 * lieu de rester au vert jusqu'au bilan quotidien du site.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const handoff = generateHandoffKeyPair();
const pepper = randomBytes(32);
const CRON_SECRET = `cron-${randomBytes(24).toString("hex")}`;
const PROBES: Readonly<Record<"tick" | "daily", string>> = {
  tick: "https://sondes.example/ping/tick-7a31",
  daily: "https://sondes.example/ping/daily-c90e",
};

describePg(
  "pas critiques et sondes des passes sur PostgreSQL",
  { timeout: 120_000 },
  () => {
    let server: TestPostgres;
    let t: RobotTestDb;
    let localNeon: LocalNeon;
    const calls: string[] = [];
    let handlers: ReturnType<typeof createRobotHandlers>;

    beforeAll(async () => {
      server = (await startTestPostgres(plan))!;
      t = await createRobotTestDb(server);
      localNeon = useLocalNeon();
      // La seule porte principale, l'adaptateur `none` du séquenceur, et les sondes du tick et du jour.
      handlers = createRobotHandlers({
        env: {
          ROBOT_ENV: "production",
          ROBOT_DATABASE_URL: t.urls.robot,
          ROBOT_EXCLUSION_PEPPER: pepper.toString("base64"),
          ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
          CRON_SECRET,
          ROBOT_PROBE_URL_TICK: PROBES.tick,
          ROBOT_PROBE_URL_DAILY: PROBES.daily,
        },
        context: "test",
        handoffPublicKey: handoff.publicKeyX,
        urgentChannel: createMemoryUrgentChannel(),
        database: createRobotDb,
        fetchImpl: (async (url: URL | string) => {
          calls.push(String(url));
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      });
    }, 180_000);

    afterAll(async () => {
      await localNeon?.close();
      await t?.close();
      await server?.stop();
    }, 60_000);

    beforeEach(() => {
      calls.length = 0;
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function pass(name: Extract<RobotPass, "tick" | "daily">) {
      const response = await handlers[name === "tick" ? "tickGET" : "dailyGET"](
        new Request(`https://robot.test/api/${name}`, {
          headers: { authorization: `Bearer ${CRON_SECRET}` },
        })
      );
      return {
        status: response.status,
        body: (await response.json()) as {
          outcome?: string;
          steps?: Record<string, string>;
          failedCriticalSteps?: string[];
        },
      };
    }

    it("une base saine : le tick et la passe quotidienne répondent 200 et appellent leur sonde, sans /fail", async () => {
      for (const name of ["tick", "daily"] as const) {
        const { status, body } = await pass(name);
        expect(status, JSON.stringify(body)).toBe(200);
        expect(body.outcome).toBe("done");
        expect(body.failedCriticalSteps).toBeUndefined();
      }
      expect(calls).toEqual([PROBES.tick, PROBES.daily]);
    });

    it("la boîte de dépôt retirée au robot : le tick répond 500 (boîte et transmission) et appelle /fail", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await t.owner.query(
        "REVOKE UPDATE ON prospection.prosp_suppression_inbox FROM prosp_worker"
      );
      const { status, body } = await pass("tick");
      expect(status).toBe(500);
      expect(body).toMatchObject({
        error: "robot_critical_steps_failed",
        failedCriticalSteps: ["inbox", "forward"],
        outcome: "done",
      });
      // Les autres pas tournent quand même : le battement est écrit.
      expect(body.steps?.heartbeat).toBe("ok");
      expect(calls).toEqual([`${PROBES.tick}/fail`]);
    });

    it("l'état retiré au robot : la passe quotidienne répond 500 (marque et état) et appelle /fail", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      await t.owner.query(
        "REVOKE UPDATE ON prospection.prosp_status FROM prosp_worker"
      );
      const { status, body } = await pass("daily");
      expect(status).toBe(500);
      expect(body).toMatchObject({
        error: "robot_critical_steps_failed",
        failedCriticalSteps: ["dailyMark", "status"],
        outcome: "done",
      });
      expect(body.steps?.day28).toMatch(/^erased:0,/);
      expect(calls).toEqual([`${PROBES.daily}/fail`]);
    });
  }
);
