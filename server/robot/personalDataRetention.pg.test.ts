import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { gdprRequests, medicalQuestions } from "../../drizzle/schema";
import { generateHandoffKeyPair } from "../exclusionHandoff";
import {
  GDPR_REQUEST_RETENTION_YEARS,
  runPersonalDataRetention,
} from "../personalDataRetention";
import type { ProspectionDb } from "../prospectionAdmin/journal";
import {
  handOffGdprRequest,
  pendingSiteOppositions,
} from "../prospectionAdmin/siteOppositions";
import { useLocalNeon, type LocalNeon } from "./testing/localNeon";
import { useNoNetwork } from "./testing/noNetwork";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "./testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "./testing/robotTestDb";

useNoNetwork();

// La conservation du site lit la base par getDb : ici, la base de test sous le rôle propriétaire, comme en production.
const siteDb: { current: unknown } = { current: null };
vi.mock("../db", () => ({ getDb: async () => siteDb.current }));

/**
 * La conservation des demandes RGPD du site (D2-01) sur un vrai
 * PostgreSQL, migrations 0006 et 0007 passées : une demande d'opposition
 * close depuis plus d'un an, que rien n'a transmise au robot, reste, et la
 * liste « Oppositions reçues par le site » la montre encore ; une fois
 * transmise, elle part. Celle d'une adresse connue comme patient, que rien
 * ne transmet d'office, ou d'une adresse que le robot refuserait part au
 * bout de son année, comme l'annonce la politique de confidentialité. Sans
 * le schéma prospection (42P01), toutes les demandes closes échues
 * partent, comme avant le module.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const handoff = generateHandoffKeyPair();
const OWNER = "user_owner";
const NOW = new Date();
/** Close depuis un an et un mois : au-delà de la durée de conservation. */
const closedLongAgo = new Date(NOW);
closedLongAgo.setFullYear(
  closedLongAgo.getFullYear() - GDPR_REQUEST_RETENTION_YEARS
);
closedLongAgo.setMonth(closedLongAgo.getMonth() - 1);

describePg(
  "conservation des demandes RGPD sur PostgreSQL (D2-01)",
  { timeout: 180_000 },
  () => {
    let server: TestPostgres;
    let localNeon: LocalNeon;
    const databases: RobotTestDb[] = [];

    beforeAll(async () => {
      server = (await startTestPostgres(plan))!;
      localNeon = useLocalNeon();
    }, 180_000);

    afterAll(async () => {
      await localNeon?.close();
      for (const database of databases) await database.close();
      await server?.stop();
    }, 60_000);

    async function freshDatabase() {
      const t = await createRobotTestDb(server);
      databases.push(t);
      const owner = drizzle({
        client: neon(t.urls.owner),
      }) as unknown as ProspectionDb;
      siteDb.current = owner;
      return { t, owner };
    }

    /**
     * Des demandes closes depuis plus d'un an, une récente et une ouverte ;
     * l'adresse de G4 est aussi celle d'un patient, celle de G8 est refusée
     * par le robot (deux points de suite).
     */
    async function seedRequests(owner: ProspectionDb) {
      const closed = (
        trackingId: string,
        requestType: (typeof gdprRequests.$inferInsert)["requestType"],
        status: "completed" | "rejected" = "completed"
      ) => ({
        trackingId,
        name: "Demandeur",
        email: `${trackingId.toLowerCase()}@clinique-site.fr`,
        requestType,
        status,
        responseDate: closedLongAgo,
        createdAt: closedLongAgo,
        updatedAt: closedLongAgo,
      });
      await owner.insert(gdprRequests).values([
        closed("G1KEPT", "objection"),
        closed("G2HANDED", "objection"),
        closed("G3ACCESS", "access"),
        closed("G4PATIENT", "deletion"),
        closed("G5REFUSED", "restriction", "rejected"),
        {
          ...closed("G6RECENT", "consent_withdrawal"),
          responseDate: NOW,
          updatedAt: NOW,
        },
        { ...closed("G7OPEN", "objection"), status: "in_progress" },
        {
          ...closed("G8BADADDRESS", "objection"),
          email: "g8..rh@clinique-site.fr",
        },
      ]);
      await owner.insert(medicalQuestions).values({
        trackingId: "QRETENTION1",
        firstName: "P",
        lastName: "Test",
        email: "g4patient@clinique-site.fr",
        phone: "+33611111111",
        question: "Question santé",
      });
    }

    async function trackingIds(t: RobotTestDb) {
      const { rows } = await t.superuser.query<{ tracking_id: string }>(
        "SELECT tracking_id FROM gdpr_requests ORDER BY tracking_id"
      );
      return rows.map(row => row.tracking_id);
    }

    it("garde, sous le rôle propriétaire, l'opposition close que rien n'a transmise, et supprime celle transmise, la refusée, la demande d'accès, celle d'une adresse patient et celle d'une adresse que le robot refuserait", async () => {
      const { t, owner } = await freshDatabase();
      await seedRequests(owner);
      await expect(
        handOffGdprRequest(owner, {
          openId: OWNER,
          trackingId: "G2HANDED",
          handoffPublicKey: handoff.publicKeyX,
        })
      ).resolves.toEqual({ handedOff: true, sourceRef: "G2HANDED" });
      vi.spyOn(console, "info").mockImplementation(() => undefined);

      await expect(
        runPersonalDataRetention({ now: NOW })
      ).resolves.toMatchObject({
        gdprRequests: 5,
        gdprRequestsKeptUnforwarded: 1,
        complete: true,
      });
      expect(await trackingIds(t)).toEqual(["G1KEPT", "G6RECENT", "G7OPEN"]);
      // Toujours listées à transmettre : le propriétaire peut encore les transmettre.
      const pending = await pendingSiteOppositions(owner);
      expect(pending.items.map(item => item.trackingId).sort()).toEqual([
        "G1KEPT",
        "G6RECENT",
        "G7OPEN",
      ]);
      expect(pending.patient.items).toEqual([]);

      // Transmise, G1 part au passage suivant.
      await handOffGdprRequest(owner, {
        openId: OWNER,
        trackingId: "G1KEPT",
        handoffPublicKey: handoff.publicKeyX,
      });
      await expect(
        runPersonalDataRetention({ now: NOW })
      ).resolves.toMatchObject({
        gdprRequests: 1,
        gdprRequestsKeptUnforwarded: 0,
      });
      expect(await trackingIds(t)).toEqual(["G6RECENT", "G7OPEN"]);
    });

    it("sans le schéma prospection (42P01), supprime toutes les demandes closes depuis plus d'un an, comme avant", async () => {
      const { t, owner } = await freshDatabase();
      await t.superuser.query("DROP SCHEMA prospection CASCADE");
      await seedRequests(owner);
      vi.spyOn(console, "info").mockImplementation(() => undefined);

      await expect(
        runPersonalDataRetention({ now: NOW })
      ).resolves.toMatchObject({
        gdprRequests: 6,
        gdprRequestsKeptUnforwarded: 0,
        complete: true,
      });
      expect(await trackingIds(t)).toEqual(["G6RECENT", "G7OPEN"]);
    });
  }
);
