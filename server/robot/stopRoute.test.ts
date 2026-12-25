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
import { createRobotDb, type RobotDb } from "./db/client";
import { createFakeSequencer, type FakeSequencer } from "./sequencer/fake";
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
 * POST /api/stop (design § 6.5, § 7.6.3) : le jeton d'arrêt d'urgence,
 * comparé en temps constant, pose l'arrêt général dans la base
 * (trigger_stop, journal stop_triggered) et met le séquenceur en pause
 * aussitôt ; il ne le lève jamais. Une base qui ne répond pas donne 503 ;
 * une pause en échec n'empêche pas l'arrêt, lève une alerte urgente, et le
 * tick la reprend.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const handoff = generateHandoffKeyPair();
const pepper = randomBytes(32);
const STOP_TOKEN = `stop-${randomBytes(24).toString("hex")}`;

describePg("POST /api/stop sur PostgreSQL 16", { timeout: 120_000 }, () => {
  let server: TestPostgres;
  let t: RobotTestDb;
  let localNeon: LocalNeon;
  let outage = false;

  beforeAll(async () => {
    server = (await startTestPostgres(plan))!;
    t = await createRobotTestDb(server);
    localNeon = useLocalNeon();
  }, 180_000);

  afterAll(async () => {
    await localNeon?.close();
    await t?.close();
    await server?.stop();
  }, 60_000);

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    outage = false;
  });

  function handlersWith(sequencer?: FakeSequencer) {
    return createRobotHandlers({
      env: {
        ROBOT_ENV: "production",
        ROBOT_DATABASE_URL: t.urls.robot,
        ROBOT_EXCLUSION_PEPPER: pepper.toString("base64"),
        ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
        CRON_SECRET: `cron-${randomBytes(24).toString("hex")}`,
        ROBOT_EMERGENCY_STOP_TOKEN: STOP_TOKEN,
      },
      context: "test",
      handoffPublicKey: handoff.publicKeyX,
      urgentChannel: createMemoryUrgentChannel(),
      database: url => {
        const db = createRobotDb(url);
        return new Proxy(db, {
          get(target, property, receiver) {
            if (outage && (property === "execute" || property === "batch"))
              return () => Promise.reject(new Error("connexion interrompue"));
            return Reflect.get(target, property, receiver);
          },
        }) as RobotDb;
      },
      sequencer,
    });
  }

  const stop = (
    handlers: ReturnType<typeof createRobotHandlers>,
    authorization?: string
  ) =>
    handlers.stopPOST(
      new Request("https://robot.test/api/stop", {
        method: "POST",
        headers: authorization ? { authorization } : {},
      })
    );

  async function settings() {
    return (
      await t.site.query<{
        general_stop: boolean;
        stopped_by: string;
        lifted_at: Date | null;
      }>(
        "SELECT general_stop, stopped_by, lifted_at FROM prospection.prosp_settings WHERE id = 1"
      )
    ).rows[0]!;
  }

  async function lift() {
    if ((await settings()).general_stop)
      await t.site.query(
        "SELECT prospection.lift_stop('test', 'Levée pour le test')"
      );
  }

  it("refuse sans le jeton ou avec un autre (403), sans rien écrire", async () => {
    await lift();
    const handlers = handlersWith(createFakeSequencer());
    for (const authorization of [
      undefined,
      "Bearer ",
      `Bearer ${STOP_TOKEN}x`,
      `Basic ${STOP_TOKEN}`,
    ]) {
      const response = await stop(handlers, authorization);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
    }
    expect((await settings()).general_stop).toBe(false);
  });

  it("pose l'arrêt et met en pause ; rappelée, ne change rien ; ne lève jamais", async () => {
    await lift();
    const fake = createFakeSequencer();
    const handlers = handlersWith(fake);
    const first = await stop(handlers, `Bearer ${STOP_TOKEN}`);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      stopped: true,
      changed: true,
      sequencer: "paused",
    });
    expect(await settings()).toEqual({
      general_stop: true,
      stopped_by: "system:robot:emergency_stop",
      lifted_at: null,
    });
    expect(fake.paused()).toBe(true);
    const second = await stop(handlers, `Bearer ${STOP_TOKEN}`);
    expect(await second.json()).toEqual({
      stopped: true,
      changed: false,
      sequencer: "already_paused",
    });
    expect((await settings()).general_stop).toBe(true);
    expect(fake.calls.pauseAll).toBe(1);
    // Levée par le propriétaire depuis le site, l'arrêt d'urgence le repose.
    await lift();
    const third = await stop(handlers, `Bearer ${STOP_TOKEN}`);
    expect(await third.json()).toMatchObject({ changed: true });
    expect((await settings()).general_stop).toBe(true);
    const journal = (
      await t.site.query<{ action: string; actor_ref: string }>(
        "SELECT action, actor_ref FROM prospection.prosp_audit_logs WHERE action IN ('stop_triggered', 'stop_lifted') ORDER BY chain_seq"
      )
    ).rows.filter(row => row.actor_ref !== "test");
    expect(journal.filter(row => row.action === "stop_lifted")).toEqual([]);
    expect(
      journal.filter(row => row.actor_ref === "robot:emergency_stop")
    ).toHaveLength(2);
  });

  it("l'adaptateur none : l'arrêt est posé, la pause est inscrite sans appel", async () => {
    await lift();
    const response = await stop(handlersWith(), `Bearer ${STOP_TOKEN}`);
    expect(await response.json()).toEqual({
      stopped: true,
      changed: true,
      sequencer: "paused",
    });
  });

  it("une pause en échec n'empêche pas l'arrêt ; une base muette donne 503", async () => {
    await lift();
    const fake = createFakeSequencer();
    fake.failNext("pauseAll");
    const handlers = handlersWith(fake);
    const response = await stop(handlers, `Bearer ${STOP_TOKEN}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      stopped: true,
      changed: true,
      sequencer: "failed",
    });
    expect((await settings()).general_stop).toBe(true);
    expect(fake.paused()).toBe(false);
    // Le séquenceur peut encore envoyer : alerte urgente, pour cet épisode d'arrêt.
    expect(
      (
        await t.site.query(
          "SELECT severity, details FROM prospection.prosp_alerts WHERE kind = 'general_stop' AND dedupe_key LIKE 'general_stop:pause_failed:%'"
        )
      ).rows
    ).toEqual([
      {
        severity: "urgent",
        details: {
          sequencer: "pause_failed",
          adapter: "fake",
          error: "sequencer_unavailable",
        },
      },
    ]);

    await lift();
    outage = true;
    const down = await stop(handlers, `Bearer ${STOP_TOKEN}`);
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({
      error: "emergency_stop_unavailable",
      reason: "database_error",
    });
    outage = false;
    expect((await settings()).general_stop).toBe(false);
  });
});
