import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { TRPCError } from "@trpc/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  liftProspectionStop,
  resolveAlert,
  stopProspection,
} from "../prospectionAdmin/control";
import type { ProspectionDb } from "../prospectionAdmin/journal";
import { useLocalNeon, type LocalNeon } from "./testing/localNeon";
import { useNoNetwork } from "./testing/noNetwork";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "./testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "./testing/robotTestDb";

useNoNetwork();

/**
 * Clore une alerte de la prospection sur un vrai PostgreSQL, sous le rôle
 * du site et sous le rôle propriétaire (celui du site en production) : le
 * journal chaîné, preuve en ajout seul, ne garde qu'une ligne
 * alert_resolved par alerte, celle du compte qui l'a vraiment close, même
 * quand deux comptes la closent en même temps ; l'autre apprend qu'elle
 * était déjà close.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const OWNER = "user_owner";

describePg(
  "clore une alerte de la prospection sur PostgreSQL",
  { timeout: 120_000 },
  () => {
    let server: TestPostgres;
    let localNeon: LocalNeon;
    let t: RobotTestDb;

    beforeAll(async () => {
      server = (await startTestPostgres(plan))!;
      localNeon = useLocalNeon();
      t = await createRobotTestDb(server);
    }, 180_000);

    afterAll(async () => {
      await localNeon?.close();
      await t?.close();
      await server?.stop();
    }, 60_000);

    /** Lever puis reposer l'arrêt : trigger_stop ouvre une alerte general_stop, dont voici la référence. */
    async function openAlert(db: ProspectionDb): Promise<string> {
      await liftProspectionStop(db, {
        openId: OWNER,
        reason: "Levée pour l'essai",
      });
      await stopProspection(db, {
        openId: OWNER,
        reason: "Arrêt pour l'essai",
      });
      const { rows } = await t.superuser.query<{ reference: string }>(
        "SELECT reference FROM prospection.prosp_alerts WHERE kind = 'general_stop' AND resolved_at IS NULL"
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.reference;
    }

    /** Attendre qu'une condition lue en base devienne vraie (10 s au plus). */
    async function until(check: () => Promise<boolean>) {
      const deadline = Date.now() + 10_000;
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error("condition jamais vraie");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    it.each(["site", "owner"] as const)(
      "deux résolutions simultanées : une seule ligne de journal, l'autre répond « déjà close » (%s)",
      async role => {
        const db = drizzle({
          client: neon(t.urls[role]),
        }) as unknown as ProspectionDb;
        const reference = await openAlert(db);
        // La ligne de l'alerte verrouillée ailleurs : les deux appels passent leur lecture
        // (l'alerte est ouverte pour l'un comme pour l'autre), puis leurs lots attendent le verrou.
        const holder = await t.superuser.connect();
        try {
          await holder.query("BEGIN");
          await holder.query(
            "SELECT 1 FROM prospection.prosp_alerts WHERE reference = $1 FOR UPDATE",
            [reference]
          );
          const calls = ["user_admin_a", "user_admin_b"].map(openId =>
            resolveAlert(db, { openId, reference })
          );
          await until(
            async () =>
              (
                await t.superuser.query<{ waiting: number }>(
                  "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'",
                  [t.database]
                )
              ).rows[0]!.waiting === 2
          );
          await holder.query("COMMIT");
          const results = await Promise.allSettled(calls);
          expect(
            results.filter(result => result.status === "fulfilled")
          ).toEqual([{ status: "fulfilled", value: { ok: true } }]);
          const refused = results.find(result => result.status === "rejected");
          expect(refused?.reason).toBeInstanceOf(TRPCError);
          expect(refused?.reason).toMatchObject({
            code: "NOT_FOUND",
            message: "Alerte introuvable ou déjà close.",
          });
        } finally {
          await holder.query("ROLLBACK").catch(() => undefined);
          holder.release();
        }
        const lines = (
          await t.superuser.query<{ actor_ref: string }>(
            "SELECT actor_ref FROM prospection.prosp_audit_logs WHERE action = 'alert_resolved' AND entity_ref = $1",
            [reference]
          )
        ).rows;
        expect(lines).toHaveLength(1);
        const { rows } = await t.superuser.query<{ resolved_by: string }>(
          "SELECT resolved_by FROM prospection.prosp_alerts WHERE reference = $1",
          [reference]
        );
        // La ligne de journal nomme le compte qui a clos l'alerte, et lui seul.
        expect(rows[0]!.resolved_by).toBe(`admin:${lines[0]!.actor_ref}`);
        expect(
          (
            await t.superuser.query<{ broken: string | null }>(
              "SELECT prospection.verify_audit_chain() AS broken"
            )
          ).rows[0]!.broken
        ).toBeNull();
        // Une fois close, une nouvelle résolution est refusée dès la lecture, sans ligne de plus.
        await expect(
          resolveAlert(db, { openId: "user_admin_c", reference })
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
    );
  }
);
