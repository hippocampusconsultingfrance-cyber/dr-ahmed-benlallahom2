import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useLocalNeon } from "../testing/localNeon";
import { useNoNetwork } from "../testing/noNetwork";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "../testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "../testing/robotTestDb";
import { createRobotDb, type RobotDb } from "./client";
import {
  claimJob,
  completeJob,
  enqueueJob,
  failJob,
  jobBackoffSeconds,
  recoverStaleJobs,
  releaseJob,
} from "./queue";

useNoNetwork();

/**
 * La file de travail du robot (design § 6.1) sur un vrai PostgreSQL 16, sous
 * le rôle du robot et par son pilote (Neon HTTP rejoué en local).
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

describe("délai entre deux tentatives", () => {
  it("double à chaque échec, sans dépasser une heure", () => {
    expect([1, 2, 3, 4, 7, 20].map(jobBackoffSeconds)).toEqual([
      60, 120, 240, 480, 3600, 3600,
    ]);
  });
});

describePg("file de travail sur PostgreSQL 16", { timeout: 120_000 }, () => {
  let server: TestPostgres;
  let t: RobotTestDb;
  let db: RobotDb;
  let localNeon: ReturnType<typeof useLocalNeon> | undefined;
  let counter = 0;
  const key = (label: string) => `${label}:${++counter}`;

  const job = async (id: number) =>
    (
      await t.robot.query<{
        status: string;
        attempts: number;
        last_error: string | null;
        due_in: number;
        claimed: boolean;
      }>(
        `SELECT status, attempts, last_error, extract(epoch FROM scheduled_for - now())::int AS due_in,
                claimed_at IS NOT NULL AS claimed
         FROM prospection.prosp_jobs WHERE id = $1`,
        [id]
      )
    ).rows[0];

  /** Rend toutes les tâches en attente dues tout de suite. */
  const makeDue = () =>
    t.robot.query(
      "UPDATE prospection.prosp_jobs SET scheduled_for = now() - interval '1 second' WHERE status = 'pending'"
    );

  /** Termine ce qui reste, pour que chaque test parte d'une file vide. */
  const drain = () =>
    t.robot.query(
      "UPDATE prospection.prosp_jobs SET status = 'done', finished_at = now() WHERE status IN ('pending', 'running')"
    );

  beforeAll(async () => {
    server = (await startTestPostgres(plan))!;
    t = await createRobotTestDb(server);
    localNeon = useLocalNeon();
    db = createRobotDb(t.urls.robot);
  }, 180_000);

  afterAll(async () => {
    await localNeon?.close();
    await t?.close();
    await server?.stop();
  }, 60_000);

  it("ne donne une tâche qu'à un seul des 5 travailleurs (SKIP LOCKED), et 5 tâches à 5 travailleurs distincts", async () => {
    await enqueueJob(db, { jobType: "read_site", dedupeKey: key("read") });
    const single = await Promise.all(
      Array.from({ length: 5 }, () => claimJob(db, ["read_site"]))
    );
    expect(single.filter(Boolean)).toHaveLength(1);
    await drain();

    for (let index = 0; index < 5; index++)
      await enqueueJob(db, { jobType: "extract", dedupeKey: key("extract") });
    const many = await Promise.all(
      Array.from({ length: 5 }, () => claimJob(db, ["extract"]))
    );
    const ids = many.map(claimed => claimed?.id);
    expect(ids.every(id => typeof id === "number")).toBe(true);
    expect(new Set(ids).size).toBe(5);
    expect(await claimJob(db, ["extract"])).toBeNull();
    await drain();
  });

  it("dédoublonne par clé, ne prend que les types demandés, et refuse une adresse dans la charge", async () => {
    const dedupeKey = key("import");
    expect(
      await enqueueJob(db, {
        jobType: "import_data",
        dedupeKey,
        payload: { file: "IMP-AAAAAAAAAAAA" },
      })
    ).toEqual({ enqueued: true });
    expect(await enqueueJob(db, { jobType: "import_data", dedupeKey })).toEqual(
      { enqueued: false }
    );
    expect(
      (
        await t.robot.query(
          "SELECT count(*)::int AS n FROM prospection.prosp_jobs WHERE dedupe_key = $1",
          [dedupeKey]
        )
      ).rows
    ).toEqual([{ n: 1 }]);
    expect(await claimJob(db, ["read_site"])).toBeNull();
    const claimed = await claimJob(db, ["import_data"]);
    expect(claimed).toMatchObject({
      jobType: "import_data",
      dedupeKey,
      payload: { file: "IMP-AAAAAAAAAAAA" },
      attempts: 1,
      maxAttempts: 3,
    });
    expect(await completeJob(db, claimed!)).toBe(true);
    expect((await job(claimed!.id)).status).toBe("done");
    await expect(
      enqueueJob(db, {
        jobType: "import_data",
        dedupeKey: key("import"),
        payload: { note: "x@y.test" },
      })
    ).rejects.toThrow("job_refused:address");
  });

  it("rend une tâche sans compter de tentative, et retarde une tâche en échec", async () => {
    await enqueueJob(db, { jobType: "read_site", dedupeKey: key("read") });
    const first = (await claimJob(db, ["read_site"]))!;
    expect(first.attempts).toBe(1);
    expect(await releaseJob(db, first)).toBe(true);
    expect(await job(first.id)).toMatchObject({
      status: "pending",
      attempts: 0,
      claimed: false,
    });

    const again = (await claimJob(db, ["read_site"]))!;
    expect(again.id).toBe(first.id);
    expect(again.attempts).toBe(1);
    expect(await failJob(db, again, "fetch_timeout")).toBe("retry");
    const delayed = await job(first.id);
    expect(delayed).toMatchObject({
      status: "pending",
      attempts: 1,
      last_error: "fetch_timeout",
    });
    expect(delayed.due_in).toBeGreaterThanOrEqual(58);
    expect(delayed.due_in).toBeLessThanOrEqual(60);
    // Pas encore due.
    expect(await claimJob(db, ["read_site"])).toBeNull();
    await makeDue();
    const third = (await claimJob(db, ["read_site"]))!;
    expect(third.attempts).toBe(2);
    expect(await failJob(db, third, "Pas un code")).toBe("retry");
    const second = await job(first.id);
    expect(second.last_error).toBe("error");
    expect(second.due_in).toBeGreaterThanOrEqual(118);
    await drain();
  });

  it("met en quarantaine au bout de 3 tentatives, avec l'alerte job_quarantined", async () => {
    await enqueueJob(db, { jobType: "extract", dedupeKey: key("extract") });
    let outcome: string | null = null;
    let id = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await makeDue();
      const claimed = (await claimJob(db, ["extract"]))!;
      id = claimed.id;
      expect(claimed.attempts).toBe(attempt);
      outcome = await failJob(db, claimed, "extraction_failed");
    }
    expect(outcome).toBe("quarantined");
    expect(await job(id)).toMatchObject({
      status: "quarantined",
      attempts: 3,
      last_error: "extraction_failed",
    });
    await makeDue();
    expect(await claimJob(db, ["extract"])).toBeNull();
    expect(
      (
        await t.site.query(
          "SELECT kind, severity, entity_ref, details FROM prospection.prosp_alerts WHERE dedupe_key = $1",
          [`job_quarantined:${id}`]
        )
      ).rows
    ).toEqual([
      {
        kind: "job_quarantined",
        severity: "warning",
        entity_ref: `job:${id}`,
        details: {
          job_type: "extract",
          attempts: 3,
          error: "extraction_failed",
        },
      },
    ]);
  });

  it("reprend une tâche prise depuis plus de 15 minutes, et la met en quarantaine à la dernière tentative", async () => {
    await enqueueJob(db, { jobType: "read_site", dedupeKey: key("read") });
    const stale = (await claimJob(db, ["read_site"]))!;
    await enqueueJob(db, { jobType: "read_site", dedupeKey: key("read") });
    const recent = (await claimJob(db, ["read_site"]))!;
    await t.robot.query(
      "UPDATE prospection.prosp_jobs SET claimed_at = now() - interval '16 minutes' WHERE id = $1",
      [stale.id]
    );
    expect(await recoverStaleJobs(db)).toEqual({ retried: 1, quarantined: 0 });
    expect(await job(stale.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      last_error: "stale",
    });
    expect((await job(recent.id)).status).toBe("running");

    await t.robot.query(
      "UPDATE prospection.prosp_jobs SET status = 'running', attempts = 3, claimed_at = now() - interval '20 minutes' WHERE id = $1",
      [stale.id]
    );
    expect(await recoverStaleJobs(db)).toEqual({ retried: 0, quarantined: 1 });
    expect((await job(stale.id)).status).toBe("quarantined");
    await drain();
  });
});
