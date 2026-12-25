import { createHash, randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  generateHandoffKeyPair,
  parseHandoffPrivateKey,
  sealForRobot,
} from "../exclusionHandoff";
import { erasePersonalData } from "../personalDataAdmin";
import {
  prospectionHandOffInsert,
  sealForHandOff,
} from "../prospectionAdmin/handoff";
import { createRobotDb } from "./db/client";
import { readGuard } from "./db/guard";
import { reserveSpend } from "./db/spend";
import { claimJob } from "./db/queue";
import { drainSuppressionInbox, fingerprint } from "./exclusion";
import {
  enqueueOppositionImports,
  processOppositionImport,
  recoverStaleImports,
  RESIDUE_HEADER,
  runOppositionImports,
} from "./imports";
import { createRobotRuntime } from "./runtime";
import { createFakeSequencer, type FakeSequencer } from "./sequencer/fake";
import type { SequencerPort } from "./sequencer/port";
import { useLocalNeon, type LocalNeon } from "./testing/localNeon";
import { useNoNetwork } from "./testing/noNetwork";
import {
  oppositionFixtures,
  type OppositionFixtures,
} from "./testing/oppositionFixtures";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "./testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "./testing/robotTestDb";
import { createMemoryUrgentChannel } from "./urgentChannel";
import { createRobotHandlers } from "./vercel/handlers";

useNoNetwork();

// Les vraies fonctions, observées : les chemins des oppositions ne lisent
// jamais l'arrêt et ne réservent jamais de dépense IA.
vi.mock("./db/guard", async importOriginal => {
  const actual = await importOriginal<typeof import("./db/guard")>();
  return { ...actual, readGuard: vi.fn(actual.readGuard) };
});
vi.mock("./db/spend", async importOriginal => {
  const actual = await importOriginal<typeof import("./db/spend")>();
  return { ...actual, reserveSpend: vi.fn(actual.reserveSpend) };
});
// L'effacement RGPD du site sur la base de test, sous le rôle propriétaire.
const siteDb: { current: unknown } = { current: null };
vi.mock("../db", () => ({ getDb: async () => siteDb.current }));

/**
 * La voie des oppositions sur un vrai PostgreSQL 16 (design § 7.5, § 7.6,
 * décision 21) : désinscription reçue du séquenceur, transmission scellée
 * du site (rôle du site et rôle propriétaire), boîte de dépôt vidée,
 * contacts effacés, transmission au séquenceur avec délais et escalade,
 * ligne illisible, pause du séquenceur, arrêt d'urgence, imports
 * d'oppositions et de sauvegarde — l'arrêt posé, les plafonds à 0, le pays
 * fermé et aucune variable de la porte complète.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const handoff = generateHandoffKeyPair();
const privateKey = parseHandoffPrivateKey(handoff.privateKeyPkcs8);
const pepper = randomBytes(32);
const WEBHOOK_SECRET = `whsec-${randomBytes(16).toString("hex")}`;
const STOP_TOKEN = `stop-${randomBytes(24).toString("hex")}`;

/** La seule porte principale : ni sonde, ni canal urgent, ni jeton d'arrêt, ni variable du séquenceur. */
function coreEnv(databaseUrl: string, extra: Record<string, string> = {}) {
  return {
    ROBOT_ENV: "production",
    ROBOT_DATABASE_URL: databaseUrl,
    ROBOT_EXCLUSION_PEPPER: pepper.toString("base64"),
    ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
    CRON_SECRET: `cron-${randomBytes(24).toString("hex")}`,
    ...extra,
  };
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

describePg(
  "voie des oppositions sur PostgreSQL 16",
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

    /** Une base neuve et migrée par groupe de cas : les états des uns ne gênent pas les autres. */
    async function freshDatabase() {
      const t = await createRobotTestDb(server);
      databases.push(t);
      const fx = oppositionFixtures({
        superuser: t.superuser,
        robot: t.robot,
        site: t.site,
        pepper,
      });
      await fx.countryRule("FR");
      return { t, fx };
    }

    /** Le robot (passes et routes) sur une base, avec une horloge simulée et le séquenceur factice. */
    function robotOn(
      t: RobotTestDb,
      options: { env?: Record<string, string>; start?: number } = {}
    ) {
      let clock = options.start ?? Date.now();
      const urgent = createMemoryUrgentChannel();
      const fake: FakeSequencer = createFakeSequencer({
        webhookSecret: WEBHOOK_SECRET,
        now: () => clock,
      });
      const shared = {
        env: options.env ?? coreEnv(t.urls.robot),
        context: "test" as const,
        handoffPublicKey: handoff.publicKeyX,
        urgentChannel: urgent,
        now: () => clock,
        database: createRobotDb,
        sequencer: fake,
      };
      const runtime = createRobotRuntime(shared);
      const handlers = createRobotHandlers(shared);
      return {
        runtime,
        handlers,
        fake,
        urgent,
        now: () => clock,
        advance(ms: number) {
          clock += ms;
        },
        async tick() {
          return runtime.runPass("tick", await runtime.gates());
        },
        /** Les étapes d'un tick, qui doit avoir tourné. */
        async steps() {
          const result = await runtime.runPass("tick", await runtime.gates());
          if (result.outcome !== "done")
            throw new Error(`tick skipped: ${result.reason}`);
          return result.steps;
        },
        webhook(body: { headers: Headers; body: string }) {
          return handlers.webhookPOST(
            new Request("https://robot.test/api/sequencer-webhook", {
              method: "POST",
              headers: body.headers,
              body: body.body,
            })
          );
        },
      };
    }

    /** La transmission du site, sous le rôle donné : la ligne scellée, dans un lot. */
    async function siteHandOff(
      databaseUrl: string,
      value: string,
      options: { scope?: "email" | "domain"; sealed?: string } = {}
    ) {
      const scope = options.scope ?? "email";
      const db = drizzle({ client: neon(databaseUrl) });
      const sealed =
        options.sealed ?? sealForHandOff(scope, value, handoff.publicKeyX);
      expect(sealed).toMatch(/^v1\./);
      await db.batch([
        prospectionHandOffInsert(
          db as unknown as Parameters<typeof prospectionHandOffInsert>[0],
          {
            sealed: sealed!,
            scope,
            reason: "opposition",
            origin: "admin_exclude",
            sourceRef: null,
            requestedBy: "admin:test",
          }
        ) as unknown as Parameters<typeof db.batch>[0][0],
      ]);
    }

    const settings = (fx: OppositionFixtures, t: RobotTestDb) =>
      fx.one<{
        general_stop: boolean;
        stopped_by: string;
        stop_reason: string;
        lifted_at: string | null;
      }>(
        t.site,
        "SELECT general_stop, stopped_by, stop_reason, lifted_at FROM prospection.prosp_settings WHERE id = 1"
      );

    async function setStop(
      t: RobotTestDb,
      fx: OppositionFixtures,
      on: boolean
    ) {
      if ((await settings(fx, t)).general_stop === on) return;
      await t.site.query(
        on
          ? "SELECT prospection.trigger_stop('admin', 'test', 'Arrêt pour le test')"
          : "SELECT prospection.lift_stop('test', 'Levée pour le test')"
      );
    }

    const journal = (fx: OppositionFixtures, t: RobotTestDb, action: string) =>
      fx.rows<{
        actor_ref: string;
        entity_ref: string | null;
        metadata: Record<string, unknown>;
      }>(
        t.site,
        "SELECT actor_ref, entity_ref, metadata FROM prospection.prosp_audit_logs WHERE action = $1 ORDER BY chain_seq",
        [action]
      );

    describe("décision 21 : tout s'inscrit et se transmet en un tick, arrêté, sans budget ni configuration complète", () => {
      let t: RobotTestDb;
      let fx: OppositionFixtures;

      beforeAll(async () => {
        ({ t, fx } = await freshDatabase());
      });

      it("désinscription signée, transmission du site (rôle du site et rôle propriétaire), puis un tick", async () => {
        // Le séquenceur connaît A et C (messages poussés) ; B n'a jamais reçu de message.
        const a = await fx.contact();
        const messageA = await fx.pushedMessage(a);
        const b = await fx.contact();
        const c = await fx.contact();
        await fx.pushedMessage(c);
        // Arrêt posé, plafonds à 0, pays fermé.
        await setStop(t, fx, true);
        await fx.asReplica(
          "UPDATE prospection.prosp_settings SET daily_push_cap = 0, monthly_cap_cents = 0, daily_cap_cents = 0, establishment_cap_cents = 0"
        );
        await fx.countryRule("FR", "blocked");
        expect(
          await fx.one(
            t.site,
            "SELECT status FROM prospection.prosp_country_rules WHERE jurisdiction = 'FR' ORDER BY version DESC LIMIT 1"
          )
        ).toEqual({ status: "blocked" });

        const robot = robotOn(t);
        const state = await robot.runtime.gates();
        expect(state.core).toEqual({ ok: true, codes: [] });
        expect(state.full.ok).toBe(false);
        // Les portes de la route aussi sont évaluées avant d'observer les chemins.
        expect(
          (await robot.webhook({ headers: new Headers(), body: "{}" })).status
        ).toBe(401);
        vi.mocked(readGuard).mockClear();
        vi.mocked(reserveSpend).mockClear();
        const queriesBefore = localNeon.queries.length;

        // 1. Désinscription signée du séquenceur factice.
        const signed = robot.fake.signWebhook(
          [
            {
              id: "evt-unsub-1",
              type: "unsubscribed",
              ref: messageA.leadRef,
              occurredAt: new Date(robot.now() - 1_000),
              email: a.email.toUpperCase(),
            },
          ],
          new Date(robot.now())
        );
        const response = await robot.webhook(signed);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          applied: 1,
          duplicates: 0,
          skipped: 0,
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT scope, fingerprint, reason, origin, source_ref, sequencer_required FROM prospection.prosp_suppressions"
          )
        ).toEqual([
          {
            scope: "email",
            fingerprint: fingerprint(pepper, "email", a.email),
            reason: "unsubscribe",
            origin: "sequencer",
            source_ref: messageA.reference,
            sequencer_required: false,
          },
        ]);
        expect(
          await fx.one(
            t.site,
            "SELECT m.status, m.unsubscribed_at IS NOT NULL AS unsubscribed, c.status AS contact, c.email FROM prospection.prosp_messages m JOIN prospection.prosp_contacts c ON c.id = m.contact_id WHERE m.id = $1",
            [messageA.id]
          )
        ).toEqual({
          status: "sent",
          unsubscribed: true,
          contact: "erased",
          email: null,
        });
        // L'adresse n'a été qu'en mémoire : aucune table ne la garde.
        expect(await fx.tablesHolding(a.email)).toEqual([]);

        // 2. Transmission du site : rôle du site seul, puis l'effacement RGPD complet sous le rôle propriétaire.
        await siteHandOff(t.urls.site, b.email);
        const brief = `BRIEF-${randomBytes(4).toString("hex").toUpperCase()}`;
        await t.owner.query(
          `INSERT INTO public.client_briefs (brief_id, organization_name, contact_name, email, target_environment, specialty_needed, country)
         VALUES ($1, 'Clinique du Golfe', 'Contact RH', $2, 'Clinique privée', 'Anesthésie', 'France')`,
          [brief, c.email]
        );
        siteDb.current = drizzle({ client: neon(t.urls.owner) });
        const erased = await erasePersonalData({
          email: c.email,
          actorOpenId: "owner-test",
          handoffPublicKey: handoff.publicKeyX,
        });
        expect(erased).toMatchObject({ prospectionHandOff: "queued" });
        expect(
          await fx.rows(
            t.superuser,
            "SELECT status, origin, reason, source_ref, requested_by, sealed_address ~ '^v1\\.' AS sealed FROM prospection.prosp_suppression_inbox ORDER BY id"
          )
        ).toEqual([
          {
            status: "pending",
            origin: "admin_exclude",
            reason: "opposition",
            source_ref: null,
            requested_by: "admin:test",
            sealed: true,
          },
          {
            status: "pending",
            origin: "site_erasure",
            reason: "erasure",
            source_ref: brief,
            requested_by: "admin:owner-test",
            sealed: true,
          },
        ]);
        // Avant le tick, seule la fiche du contact porte encore l'adresse ; la ligne scellée, jamais.
        expect(await fx.tablesHolding(b.email)).toEqual(["prosp_contacts"]);
        expect(await fx.tablesHolding(c.email)).toEqual(["prosp_contacts"]);

        // 3. Le tick suivant : empreintes, effacements, transmission, ligne marquée.
        robot.advance(60_000);
        const tick = await robot.tick();
        expect(tick).toMatchObject({
          outcome: "done",
          gatedWork: false,
          steps: {
            inbox: "recorded:2,unreadable:0,failed:0",
            forward: "forwarded:1,failed:0",
            pause: "paused",
          },
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT fingerprint, origin, reason, sequencer_required, forwarded_at IS NOT NULL AS forwarded FROM prospection.prosp_suppressions WHERE origin <> 'sequencer' ORDER BY id"
          )
        ).toEqual([
          {
            fingerprint: fingerprint(pepper, "email", b.email),
            origin: "admin_exclude",
            reason: "opposition",
            sequencer_required: false,
            forwarded: false,
          },
          {
            fingerprint: fingerprint(pepper, "email", c.email),
            origin: "site_erasure",
            reason: "erasure",
            sequencer_required: true,
            forwarded: true,
          },
        ]);
        expect(
          robot.fake.hasSuppression({ scope: "email", value: c.email })
        ).toBe(true);
        expect(
          robot.fake.hasSuppression({ scope: "email", value: b.email })
        ).toBe(false);
        // B n'avait rien à transmettre : sa ligne est supprimée ; celle de C est « forwarded ».
        expect(
          await fx.rows(
            t.superuser,
            "SELECT status, origin, forwarded_at IS NOT NULL AS forwarded, forward_attempts FROM prospection.prosp_suppression_inbox"
          )
        ).toEqual([
          {
            status: "forwarded",
            origin: "site_erasure",
            forwarded: true,
            forward_attempts: 0,
          },
        ]);
        expect(
          await fx.rows(
            t.site,
            "SELECT status, email IS NULL AS erased FROM prospection.prosp_contacts WHERE id IN ($1, $2) ORDER BY id",
            [b.id, c.id]
          )
        ).toEqual([
          { status: "erased", erased: true },
          { status: "erased", erased: true },
        ]);
        expect(await fx.tablesHolding(b.email)).toEqual([]);
        expect(await fx.tablesHolding(c.email)).toEqual([]);
        // Chaque origine a sa ligne : la désinscription du séquenceur, puis les deux lignes scellées.
        expect(
          (await journal(fx, t, "opposition_recorded")).map(row => row.metadata)
        ).toEqual([
          { origin: "sequencer", reason: "unsubscribe", scope: "email" },
          { origin: "admin_exclude", reason: "opposition", scope: "email" },
          { origin: "site_erasure", reason: "erasure", scope: "email" },
        ]);
        expect(await journal(fx, t, "opposition_forwarded")).toHaveLength(1);
        expect(
          (await journal(fx, t, "contact_erased")).map(
            row => row.metadata.reason
          )
        ).toEqual(["unsubscribe", "opposition", "erasure"]);
        expect(await journal(fx, t, "message_event")).toEqual([
          {
            actor_ref: "robot:sequencer",
            entity_ref: messageA.reference,
            metadata: { type: "unsubscribed", via: "webhook", matched: true },
          },
        ]);

        // Ni l'arrêt lu, ni une dépense réservée, sur aucun de ces chemins.
        expect(readGuard).not.toHaveBeenCalled();
        expect(reserveSpend).not.toHaveBeenCalled();
        expect(
          localNeon.queries
            .slice(queriesBefore)
            .some(query => query.includes("reserve_ai_spend"))
        ).toBe(false);
      });

      it("la règle patient sur le pilote réel : question santé ou rendez-vous annulé bloquent ; message de contact et demande RGPD non", async () => {
        siteDb.current = drizzle({ client: neon(t.urls.owner) });
        const tag = randomBytes(4).toString("hex");
        const brief = async (email: string) => {
          const reference = `BRIEF-${randomBytes(4).toString("hex").toUpperCase()}`;
          await t.owner.query(
            `INSERT INTO public.client_briefs (brief_id, organization_name, contact_name, email, target_environment, specialty_needed, country)
           VALUES ($1, 'Clinique Patient', 'Contact RH', $2, 'Clinique privée', 'Anesthésie', 'France')`,
            [reference, email]
          );
          return reference;
        };
        const inboxRows = async (reference: string) =>
          fx.rows(
            t.superuser,
            "SELECT id FROM prospection.prosp_suppression_inbox WHERE source_ref = $1",
            [reference]
          );

        const question = `question.${tag}@clinique-patient.test`;
        const questionBrief = await brief(question);
        await t.owner.query(
          `INSERT INTO public.medical_questions (tracking_id, first_name, last_name, email, phone, question)
         VALUES ($1, 'Patient', 'Test', $2, '+33611111111', 'Question santé')`,
          [`QM-${tag}`, question.toUpperCase()]
        );
        const cancelled = `rdv.${tag}@clinique-patient.test`;
        const cancelledBrief = await brief(cancelled);
        await t.owner.query(
          `INSERT INTO public.appointments (tracking_id, customer_name, customer_email, customer_phone, request_details,
             appointment_date, base_price, final_price, payment_status, appointment_status)
         VALUES ($1, 'Patient Test', $2, '+33622222222', 'Consultation', now() - interval '40 days', '100.00', '100.00',
             'refunded', 'cancelled')`,
          [`AP${tag}`, cancelled]
        );
        for (const [email, reference] of [
          [question, questionBrief],
          [cancelled, cancelledBrief],
        ] as const) {
          expect(
            await erasePersonalData({
              email,
              actorOpenId: "owner-test",
              handoffPublicKey: handoff.publicKeyX,
            })
          ).toMatchObject({
            clientBriefsAnonymised: 1,
            prospectionHandOff: "patient_address_manual",
          });
          expect(await inboxRows(reference)).toEqual([]);
        }

        const professional = `rh.${tag}@clinique-patient.test`;
        const professionalBrief = await brief(professional);
        await t.owner.query(
          "INSERT INTO public.contact_messages (tracking_id, name, email, message) VALUES ($1, 'Service RH', $2, 'Ne plus nous écrire.')",
          [`C${tag}`, professional]
        );
        await t.owner.query(
          "INSERT INTO public.gdpr_requests (tracking_id, name, email, request_type) VALUES ($1, 'Service RH', $2, 'objection')",
          [`G${tag}`, professional]
        );
        expect(
          await erasePersonalData({
            email: professional,
            actorOpenId: "owner-test",
            handoffPublicKey: handoff.publicKeyX,
          })
        ).toMatchObject({
          contactMessagesDeleted: 1,
          clientBriefsAnonymised: 1,
          prospectionHandOff: "queued",
        });
        expect(await inboxRows(professionalBrief)).toHaveLength(1);
      });

      it("un effacement RGPD n'échoue jamais faute du schéma du robot (42P01, pilote réel)", async () => {
        const brief = `BRIEF-${randomBytes(4).toString("hex").toUpperCase()}`;
        await t.owner.query(
          `INSERT INTO public.client_briefs (brief_id, organization_name, contact_name, email, target_environment, specialty_needed, country)
         VALUES ($1, 'Clinique Sans Schéma', 'Contact RH', 'rh.sans-schema@clinique.test', 'Clinique privée', 'Anesthésie', 'France')`,
          [brief]
        );
        siteDb.current = drizzle({ client: neon(t.urls.owner) });
        const warn = vi
          .spyOn(console, "warn")
          .mockImplementation(() => undefined);
        await t.owner.query(
          "ALTER SCHEMA prospection RENAME TO prospection_absent"
        );
        try {
          const result = await erasePersonalData({
            email: "rh.sans-schema@clinique.test",
            actorOpenId: "owner-test",
            handoffPublicKey: handoff.publicKeyX,
          });
          expect(result).toMatchObject({
            prospectionHandOff: "schema_missing",
          });
        } finally {
          await t.owner.query(
            "ALTER SCHEMA prospection_absent RENAME TO prospection"
          );
          warn.mockRestore();
        }
        // L'effacement a eu lieu, sans la transmission.
        expect(
          await fx.rows(
            t.owner,
            "SELECT brief_id FROM public.client_briefs WHERE lower(email) = 'rh.sans-schema@clinique.test'"
          )
        ).toEqual([]);
        expect(
          await fx.rows(
            t.superuser,
            "SELECT id FROM prospection.prosp_suppression_inbox WHERE source_ref = $1",
            [brief]
          )
        ).toEqual([]);
      });
    });

    describe("transmission au séquenceur : délais, escalade, essais continués", () => {
      let t: RobotTestDb;
      let fx: OppositionFixtures;

      beforeAll(async () => {
        ({ t, fx } = await freshDatabase());
      });

      it("les échecs espacent les essais ; le 5e lève opposition_forward_failed et arrête le robot, les essais continuent", async () => {
        await setStop(t, fx, false);
        const d = await fx.contact();
        await fx.pushedMessage(d);
        const robot = robotOn(t);
        robot.fake.failNext("addSuppression", {
          code: "sequencer_unavailable",
          times: 7,
        });
        await siteHandOff(t.urls.site, d.email);

        const inbox = () =>
          fx.one<{
            status: string;
            forward_attempts: number;
            last_forward_error: string | null;
            next_forward_at: Date | null;
          }>(
            t.superuser,
            "SELECT status, forward_attempts, last_forward_error, next_forward_at FROM prospection.prosp_suppression_inbox"
          );
        const delays: number[] = [];
        let stoppedAfter: number | null = null;
        expect(await robot.steps()).toMatchObject({
          inbox: "recorded:1,unreadable:0,failed:0",
          forward: "forwarded:0,failed:1",
        });
        for (let attempt = 1; attempt <= 7; attempt += 1) {
          const row = await inbox();
          expect(row).toMatchObject({
            status: "registered",
            forward_attempts: attempt,
            last_forward_error: "sequencer_unavailable",
          });
          const due = new Date(row.next_forward_at!).getTime();
          delays.push(due - robot.now());
          if (stoppedAfter === null && (await settings(fx, t)).general_stop)
            stoppedAfter = attempt;
          // Avant l'échéance, rien n'est tenté.
          robot.advance(due - robot.now() - 1_000);
          expect(await robot.steps()).toMatchObject({
            forward: "forwarded:0,failed:0",
          });
          expect(robot.fake.calls.addSuppression).toBe(attempt);
          robot.advance(1_000);
          expect(await robot.steps()).toMatchObject({
            forward:
              attempt < 7 ? "forwarded:0,failed:1" : "forwarded:1,failed:0",
          });
        }
        expect(delays).toEqual([
          30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000,
        ]);
        expect(stoppedAfter).toBe(5);
        expect(await settings(fx, t)).toMatchObject({
          general_stop: true,
          stopped_by: "system:robot:opposition_forward",
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT severity, occurrences, entity_ref FROM prospection.prosp_alerts WHERE kind = 'opposition_forward_failed'"
          )
        ).toEqual([
          expect.objectContaining({ severity: "urgent", occurrences: 3 }),
        ]);
        expect(robot.urgent.sent.map(alert => alert.kind)).toEqual(
          expect.arrayContaining(["opposition_forward_failed", "general_stop"])
        );
        // Arrêté, le 8e essai a réussi.
        expect(await inbox()).toMatchObject({
          status: "forwarded",
          forward_attempts: 7,
          last_forward_error: null,
          next_forward_at: null,
        });
        expect(
          robot.fake.hasSuppression({ scope: "email", value: d.email })
        ).toBe(true);
      });

      it("20 essais simulés : de la boîte de dépôt à la transmission en moins de 5 minutes", async () => {
        const robot = robotOn(t);
        const elapsed: number[] = [];
        for (let trial = 0; trial < 20; trial += 1) {
          const target = await fx.contact();
          await fx.pushedMessage(target);
          const failures = trial % 4;
          if (failures > 0)
            robot.fake.failNext("addSuppression", { times: failures });
          await siteHandOff(t.urls.site, target.email);
          const handedOffAt = robot.now();
          // Le premier tick arrive à un instant quelconque de la minute.
          robot.advance(1_000 + ((trial * 13_000) % 58_000));
          let forwardedAt: number | null = null;
          for (let tick = 0; tick < 10 && forwardedAt === null; tick += 1) {
            await robot.tick();
            const [row] = await fx.rows<{ forwarded_at: Date | null }>(
              t.superuser,
              "SELECT i.forwarded_at FROM prospection.prosp_suppression_inbox i JOIN prospection.prosp_suppressions s ON s.id = i.suppression_id WHERE s.fingerprint = $1",
              [fingerprint(pepper, "email", target.email)]
            );
            if (row?.forwarded_at)
              forwardedAt = new Date(row.forwarded_at).getTime();
            else robot.advance(60_000);
          }
          expect(forwardedAt, `essai ${trial}`).not.toBeNull();
          elapsed.push(forwardedAt! - handedOffAt);
          expect(
            robot.fake.hasSuppression({ scope: "email", value: target.email })
          ).toBe(true);
          robot.advance(60_000);
        }
        expect(Math.max(...elapsed)).toBeLessThan(5 * 60_000);
      });
    });

    describe("ligne illisible, pause du séquenceur, arrêt d'urgence", () => {
      let t: RobotTestDb;
      let fx: OppositionFixtures;

      beforeEach(async () => {
        ({ t, fx } = await freshDatabase());
      });

      it("une ligne scellée illisible lève handoff_unreadable (urgente) et reste en place ; les autres passent", async () => {
        const other = generateHandoffKeyPair();
        const readable = await fx.contact();
        await siteHandOff(t.urls.site, "inconnu@ailleurs.test", {
          sealed: sealForRobot(
            { scope: "email", value: "inconnu@ailleurs.test" },
            other.publicKeyX
          ),
        });
        await siteHandOff(t.urls.site, readable.email);
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          inbox: "recorded:1,unreadable:1,failed:0",
        });
        const [unreadable] = await fx.rows<{
          id: number;
          status: string;
          claimed: boolean;
        }>(
          t.superuser,
          "SELECT id, status, claimed_at IS NOT NULL AS claimed FROM prospection.prosp_suppression_inbox WHERE suppression_id IS NULL"
        );
        expect(unreadable).toMatchObject({ status: "pending", claimed: true });
        expect(
          await fx.rows(
            t.site,
            "SELECT severity, entity_ref, details, occurrences FROM prospection.prosp_alerts WHERE kind = 'handoff_unreadable'"
          )
        ).toEqual([
          {
            severity: "urgent",
            entity_ref: `inbox:${unreadable!.id}`,
            details: { code: "handoff_unreadable", origin: "admin_exclude" },
            occurrences: 1,
          },
        ]);
        expect(robot.urgent.sent.map(alert => alert.kind)).toContain(
          "handoff_unreadable"
        );
        // Reprise au bout de 5 minutes, jamais supprimée.
        robot.advance(60_000);
        expect(await robot.steps()).toMatchObject({
          inbox: "recorded:0,unreadable:0,failed:0",
        });
        robot.advance(5 * 60_000);
        expect(await robot.steps()).toMatchObject({
          inbox: "recorded:0,unreadable:1,failed:0",
        });
        expect(
          await fx.one(
            t.site,
            "SELECT occurrences FROM prospection.prosp_alerts WHERE kind = 'handoff_unreadable'"
          )
        ).toEqual({ occurrences: 2 });
        expect(
          await fx.rows(
            t.superuser,
            "SELECT status FROM prospection.prosp_suppression_inbox WHERE id = $1",
            [unreadable!.id]
          )
        ).toEqual([{ status: "pending" }]);
        // Au-delà de 15 minutes sans transmission : inbox_stale.
        await fx.asReplica(
          "UPDATE prospection.prosp_suppression_inbox SET created_at = now() - interval '20 minutes' WHERE id = $1",
          [unreadable!.id]
        );
        expect(await robot.steps()).toMatchObject({ inboxStale: "1" });
        expect(
          await fx.rows(
            t.site,
            "SELECT details FROM prospection.prosp_alerts WHERE kind = 'inbox_stale'"
          )
        ).toEqual([{ details: { count: 1 } }]);
      });

      it("pauseAll une seule fois par épisode d'arrêt ; lever l'arrêt ne relance rien", async () => {
        await setStop(t, fx, true);
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({ pause: "paused" });
        expect(await robot.steps()).toMatchObject({
          pause: "already_paused",
        });
        expect(robot.fake.calls.pauseAll).toBe(1);
        await setStop(t, fx, false);
        expect(await robot.steps()).toMatchObject({
          pause: "not_stopped",
        });
        expect(robot.fake.paused()).toBe(true);
        await setStop(t, fx, true);
        expect(await robot.steps()).toMatchObject({ pause: "paused" });
        expect(await robot.steps()).toMatchObject({
          pause: "already_paused",
        });
        expect(robot.fake.calls.pauseAll).toBe(2);
        expect(
          (await journal(fx, t, "sequencer_paused")).map(row => [
            row.actor_ref,
            row.metadata,
          ])
        ).toEqual([
          ["robot:pause", { adapter: "fake" }],
          ["robot:pause", { adapter: "fake" }],
        ]);
      });

      it("une pause du séquenceur en échec lève une alerte urgente, une par épisode d'arrêt ; le tick suivant la retente", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await setStop(t, fx, true);
        const robot = robotOn(t);
        robot.fake.failNext("pauseAll", { times: 2 });
        expect(await robot.steps()).toMatchObject({ pause: "failed" });
        expect(await robot.steps()).toMatchObject({ pause: "failed" });
        const alerts = await fx.rows<{
          severity: string;
          dedupe_key: string;
          details: Record<string, unknown>;
          occurrences: number;
        }>(
          t.site,
          "SELECT severity, dedupe_key, details, occurrences FROM prospection.prosp_alerts WHERE kind = 'general_stop' AND dedupe_key <> 'general_stop'"
        );
        expect(alerts).toEqual([
          {
            severity: "urgent",
            dedupe_key: expect.stringMatching(
              /^general_stop:pause_failed:\d+$/
            ),
            details: {
              sequencer: "pause_failed",
              adapter: "fake",
              error: "sequencer_unavailable",
            },
            occurrences: 2,
          },
        ]);
        expect(await robot.steps()).toMatchObject({ pause: "paused" });
        expect(robot.fake.paused()).toBe(true);
      });

      it("perte de la clé : une ligne « registered » qui ne s'ouvre plus se clôt dès que son exclusion est transmise par un autre chemin", async () => {
        const target = await fx.contact();
        await fx.pushedMessage(target);
        const old = generateHandoffKeyPair();
        await siteHandOff(t.urls.site, target.email, {
          sealed: sealForRobot(
            { scope: "email", value: target.email },
            old.publicKeyX
          ),
        });
        // Inscrite avec l'ancienne clé ; la clé est perdue avant la transmission.
        expect(
          await drainSuppressionInbox(createRobotDb(t.urls.robot), {
            pepper,
            privateKey: parseHandoffPrivateKey(old.privateKeyPkcs8),
            now: Date.now,
          })
        ).toEqual({ recorded: 1, unreadable: 0, failed: 0 });
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          forward: "forwarded:0,failed:1",
        });
        // Réinscrite depuis le site avec la clé actuelle : transmise.
        await siteHandOff(t.urls.site, target.email);
        expect(await robot.steps()).toMatchObject({
          inbox: "recorded:1,unreadable:0,failed:0",
          forward: "forwarded:1,failed:0",
        });
        // La ligne illisible est close, sans être ouverte ; plus aucun échec compté.
        robot.advance(10 * 60_000);
        expect(await robot.steps()).toMatchObject({
          forward: "forwarded:0,failed:0",
        });
        expect(
          await fx.rows(
            t.superuser,
            "SELECT status, forward_attempts FROM prospection.prosp_suppression_inbox ORDER BY id"
          )
        ).toEqual([
          { status: "forwarded", forward_attempts: 1 },
          { status: "forwarded", forward_attempts: 0 },
        ]);
      });

      it("POST /api/stop pose l'arrêt et met le séquenceur en pause, sans jamais le lever", async () => {
        await setStop(t, fx, false);
        const liftsBefore = (await journal(fx, t, "stop_lifted")).length;
        const robot = robotOn(t, {
          env: coreEnv(t.urls.robot, {
            ROBOT_EMERGENCY_STOP_TOKEN: STOP_TOKEN,
          }),
        });
        const stop = (token: string, body?: string) =>
          robot.handlers.stopPOST(
            new Request("https://robot.test/api/stop", {
              method: "POST",
              headers: { authorization: `Bearer ${token}` },
              body,
            })
          );
        expect((await stop("mauvais-jeton")).status).toBe(403);
        expect((await settings(fx, t)).general_stop).toBe(false);
        vi.mocked(readGuard).mockClear();

        const first = await stop(STOP_TOKEN);
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual({
          stopped: true,
          changed: true,
          sequencer: "paused",
        });
        expect(await settings(fx, t)).toEqual({
          general_stop: true,
          stopped_by: "system:robot:emergency_stop",
          stop_reason: "Arrêt d'urgence (POST /api/stop)",
          lifted_at: null,
        });
        expect(robot.fake.calls.pauseAll).toBe(1);
        // Rappelée, même avec une demande de levée dans le corps : l'arrêt reste.
        const again = await stop(STOP_TOKEN, JSON.stringify({ lift: true }));
        expect(await again.json()).toEqual({
          stopped: true,
          changed: false,
          sequencer: "already_paused",
        });
        expect(await settings(fx, t)).toMatchObject({
          general_stop: true,
          lifted_at: null,
        });
        expect(await journal(fx, t, "stop_lifted")).toHaveLength(liftsBefore);
        expect(
          (await journal(fx, t, "stop_triggered")).map(row => row.actor_ref)
        ).toContain("robot:emergency_stop");
        expect(readGuard).not.toHaveBeenCalled();
      });
    });

    describe("imports d'oppositions et de sauvegarde de la liste", () => {
      let t: RobotTestDb;
      let fx: OppositionFixtures;

      beforeAll(async () => {
        ({ t, fx } = await freshDatabase());
      });

      async function upload(
        kind: "oppositions" | "exclusion_backup",
        csv: string
      ): Promise<string> {
        const sourceId = kind === "oppositions" ? await fx.source() : null;
        return (
          await fx.one<{ reference: string }>(
            t.site,
            `INSERT INTO prospection.prosp_import_files (reference, kind, source_id, file_sha256, csv_text, uploaded_by)
           VALUES (prospection.new_reference('IMP-'), $1, $2, $3, $4, 'admin:test') RETURNING reference`,
            [kind, sourceId, sha256(csv), csv]
          )
        ).reference;
      }

      const file = (reference: string) =>
        fx.one(
          t.site,
          "SELECT status, csv_text, row_count, accepted_count, refused_count, refusal_summary FROM prospection.prosp_import_files WHERE reference = $1",
          [reference]
        );

      it("un fichier d'oppositions : empreintes, contacts effacés, transmission, texte effacé, refus comptés", async () => {
        const e = await fx.contact();
        await fx.pushedMessage(e);
        const f = await fx.contact();
        const reference = await upload(
          "oppositions",
          [
            "Adresse;Portée;Motif",
            `${e.email.toUpperCase()};;refus`,
            `${f.domain};domaine;`,
            "gmail.com;domaine;",
            "=CMD();;",
            "pas-une-adresse;email;",
            `${e.email};;`,
          ].join("\r\n")
        );
        const robot = robotOn(t);
        await setStop(t, fx, true);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:1,refused:0,pending:0,failed:0",
        });
        expect(await file(reference)).toEqual({
          status: "done",
          csv_text: null,
          row_count: 6,
          accepted_count: 3,
          refused_count: 3,
          // « =CMD() » : l'adresse n'est jamais réécrite dans un tableur, refusée comme domaine mal formé.
          refusal_summary: {
            domain_webmail: 1,
            domain_invalid: 1,
            email_invalid: 1,
          },
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT scope, fingerprint, domain, reason, origin, source_ref, sequencer_required, forwarded_at IS NOT NULL AS forwarded FROM prospection.prosp_suppressions ORDER BY scope DESC"
          )
        ).toEqual([
          {
            scope: "email",
            fingerprint: fingerprint(pepper, "email", e.email),
            domain: null,
            reason: "refusal",
            origin: "import",
            source_ref: reference,
            sequencer_required: true,
            forwarded: true,
          },
          {
            scope: "domain",
            fingerprint: fingerprint(pepper, "domain", f.domain),
            domain: f.domain,
            reason: "opposition",
            origin: "import",
            source_ref: reference,
            sequencer_required: false,
            forwarded: false,
          },
        ]);
        expect(
          robot.fake.hasSuppression({ scope: "email", value: e.email })
        ).toBe(true);
        expect(
          await fx.rows(
            t.site,
            "SELECT status FROM prospection.prosp_contacts WHERE id IN ($1, $2)",
            [e.id, f.id]
          )
        ).toEqual([{ status: "erased" }, { status: "erased" }]);
        expect(await fx.tablesHolding(e.email)).toEqual([]);
        // Le journal est écrit avec le reste scellé, avant la transmission : une était à faire.
        expect(
          (await journal(fx, t, "import_processed")).map(row => row.metadata)
        ).toEqual([
          {
            kind: "oppositions",
            rows: 6,
            accepted: 3,
            refused: 3,
            inserted: 2,
            forward_pending: 1,
          },
        ]);
      });

      it("une transmission d'import en échec : reste scellé sans adresse en clair, délais de 5 min au plus, 5e échec alerte et arrêt, essais continués", async () => {
        await setStop(t, fx, false);
        const first = await fx.contact();
        await fx.pushedMessage(first);
        const second = await fx.contact();
        await fx.pushedMessage(second);
        // Mis en file puis échoué avant d'atteindre le séquenceur : rien à lui transmettre.
        const failed = await fx.contact();
        const draft = await fx.pushedMessage(failed, "draft");
        await fx.asReplica(
          "UPDATE prospection.prosp_messages SET status = 'failed', queued_at = now(), failure_code = 'push_failed' WHERE id = $1",
          [draft.id]
        );
        const reference = await upload(
          "oppositions",
          ["adresse", first.email, second.email, failed.email].join("\n")
        );
        const robot = robotOn(t);
        robot.fake.failNext("addSuppression", {
          code: "sequencer_unavailable",
          times: 6,
        });
        const job = () =>
          fx.one<{
            status: string;
            attempts: number;
            last_error: string | null;
            failures: string | null;
            delay: string;
          }>(
            t.superuser,
            "SELECT status, attempts, last_error, payload->>'forward_failures' AS failures, extract(epoch FROM scheduled_for - now()) AS delay FROM prospection.prosp_jobs WHERE dedupe_key = $1",
            [`import:${reference}`]
          );

        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:0,refused:0,pending:1,failed:0",
        });
        // Tout est inscrit et effacé ; le fichier ne garde que le reste scellé.
        const pending = await fx.one<{
          status: string;
          csv_text: string;
          row_count: number;
          accepted_count: number;
        }>(
          t.site,
          "SELECT status, csv_text, row_count, accepted_count FROM prospection.prosp_import_files WHERE reference = $1",
          [reference]
        );
        expect(pending).toMatchObject({
          status: "processing",
          row_count: 3,
          accepted_count: 3,
        });
        const [header, ...lines] = pending.csv_text.split("\n");
        expect(header).toBe(RESIDUE_HEADER);
        expect(lines).toHaveLength(2);
        for (const line of lines)
          expect(line).toMatch(/^email:[0-9a-f]{64}:v1\./);
        expect(lines.map(line => line.split(":")[1])).toEqual([
          fingerprint(pepper, "email", first.email),
          fingerprint(pepper, "email", second.email),
        ]);
        for (const contact of [first, second, failed])
          expect(await fx.tablesHolding(contact.email)).toEqual([]);
        expect(
          await fx.rows(
            t.site,
            "SELECT status FROM prospection.prosp_contacts WHERE id IN ($1, $2, $3)",
            [first.id, second.id, failed.id]
          )
        ).toEqual([
          { status: "erased" },
          { status: "erased" },
          { status: "erased" },
        ]);
        expect(
          await fx.rows(
            t.site,
            "SELECT fingerprint, sequencer_required FROM prospection.prosp_suppressions WHERE source_ref = $1 ORDER BY id",
            [reference]
          )
        ).toEqual([
          {
            fingerprint: fingerprint(pepper, "email", first.email),
            sequencer_required: true,
          },
          {
            fingerprint: fingerprint(pepper, "email", second.email),
            sequencer_required: true,
          },
          {
            fingerprint: fingerprint(pepper, "email", failed.email),
            sequencer_required: false,
          },
        ]);
        expect(
          (await journal(fx, t, "opposition_recorded"))
            .filter(row => row.entity_ref === reference)
            .map(row => row.metadata)
        ).toEqual([{ origin: "import", kind: "oppositions", recorded: 3 }]);

        // Chaque échec : la tâche revient après le délai de transmission, sans tentative comptée.
        const delays: number[] = [];
        let stoppedAfter: number | null = null;
        for (let failure = 1; failure <= 6; failure += 1) {
          const row = await job();
          expect(row).toMatchObject({
            status: "pending",
            attempts: 0,
            last_error: "sequencer_unavailable",
            failures: String(failure),
          });
          delays.push(Math.round(Number(row.delay) / 30) * 30);
          if (stoppedAfter === null && (await settings(fx, t)).general_stop)
            stoppedAfter = failure;
          expect(robot.fake.calls.addSuppression).toBe(failure);
          // Pas encore due : rien n'est tenté.
          expect(await robot.steps()).toMatchObject({
            imports: "enqueued:0,done:0,refused:0,pending:0,failed:0",
          });
          await t.superuser.query(
            "UPDATE prospection.prosp_jobs SET scheduled_for = now() WHERE dedupe_key = $1",
            [`import:${reference}`]
          );
          expect(await robot.steps()).toMatchObject({
            imports:
              failure < 6
                ? "enqueued:0,done:0,refused:0,pending:1,failed:0"
                : "enqueued:0,done:1,refused:0,pending:0,failed:0",
          });
        }
        expect(delays).toEqual([30, 60, 120, 240, 300, 300]);
        expect(stoppedAfter).toBe(5);
        expect(await settings(fx, t)).toMatchObject({
          general_stop: true,
          stopped_by: "system:robot:opposition_forward",
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT severity, entity_ref FROM prospection.prosp_alerts WHERE kind = 'opposition_forward_failed'"
          )
        ).toEqual([{ severity: "urgent", entity_ref: reference }]);
        expect(robot.urgent.sent.map(alert => alert.kind)).toEqual(
          expect.arrayContaining(["opposition_forward_failed", "general_stop"])
        );
        // Arrêté, le 7e essai a tout transmis : le fichier est fini, son texte effacé.
        expect(await job()).toMatchObject({ status: "done" });
        expect(await file(reference)).toMatchObject({
          status: "done",
          csv_text: null,
          row_count: 3,
        });
        for (const contact of [first, second])
          expect(
            robot.fake.hasSuppression({ scope: "email", value: contact.email })
          ).toBe(true);
        expect(
          robot.fake.hasSuppression({ scope: "email", value: failed.email })
        ).toBe(false);
        expect(
          await fx.rows(
            t.site,
            "SELECT forwarded_at IS NOT NULL AS forwarded FROM prospection.prosp_suppressions WHERE source_ref = $1 ORDER BY id",
            [reference]
          )
        ).toEqual([
          { forwarded: true },
          { forwarded: true },
          { forwarded: false },
        ]);
        expect(
          (await journal(fx, t, "opposition_forwarded")).slice(-2)
        ).toEqual([
          expect.objectContaining({
            metadata: { adapter: "fake", attempts: 7 },
          }),
          expect.objectContaining({
            metadata: { adapter: "fake", attempts: 7 },
          }),
        ]);
        await setStop(t, fx, false);
      });

      it("une tâche d'import restée « running » est reprise par le tick, même arrêté", async () => {
        const reference = await upload(
          "oppositions",
          "adresse\nreprise@clinique-reprise.test\n"
        );
        await t.superuser.query(
          `INSERT INTO prospection.prosp_jobs (job_type, dedupe_key, payload, status, attempts, claimed_at)
           VALUES ('import_oppositions', $1, $2::jsonb, 'running', 1, now() - interval '20 minutes')`,
          [`import:${reference}`, JSON.stringify({ reference })]
        );
        await setStop(t, fx, true);
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          staleImports: "recovered:1",
          imports: "enqueued:0,done:0,refused:0,pending:0,failed:0",
        });
        expect(
          await fx.one(
            t.superuser,
            "SELECT status, attempts, last_error, payload->>'import_failures' AS failures FROM prospection.prosp_jobs WHERE dedupe_key = $1",
            [`import:${reference}`]
          )
        ).toEqual({
          status: "pending",
          attempts: 0,
          last_error: "stale",
          failures: "1",
        });
        await t.superuser.query(
          "UPDATE prospection.prosp_jobs SET scheduled_for = now() WHERE dedupe_key = $1",
          [`import:${reference}`]
        );
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:0,done:1,refused:0,pending:0,failed:0",
        });
        expect(await file(reference)).toMatchObject({
          status: "done",
          csv_text: null,
        });
      });

      it("un fichier sans la colonne de l'adresse est refusé entier, texte effacé, alerte et journal", async () => {
        const reference = await upload("oppositions", "nom;motif\nx;refus\n");
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:0,refused:1,pending:0,failed:0",
        });
        expect(await file(reference)).toMatchObject({
          status: "refused",
          csv_text: null,
          refusal_summary: { "csv_header_missing:address": 1 },
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT severity, entity_ref FROM prospection.prosp_alerts WHERE kind = 'import_refused'"
          )
        ).toEqual([{ severity: "warning", entity_ref: reference }]);
        expect(
          (await journal(fx, t, "import_refused")).map(row => row.entity_ref)
        ).toEqual([reference]);
      });

      it("la sauvegarde : domaine normalisé, domaine de messagerie publique refusé, référence en double renommée", async () => {
        const fpA = fingerprint(pepper, "email", "a@clinique-doublon.test");
        const fpB = fingerprint(pepper, "email", "b@clinique-doublon.test");
        const fpC = fingerprint(pepper, "domain", "autre-clinique.test");
        const fpGmail = randomBytes(32).toString("hex");
        const reference = await upload(
          "exclusion_backup",
          [
            "reference,scope,fingerprint,domain,reason,origin,source_ref",
            `OPP-DUPLEXE23456,email,${fpA},,opposition,admin_manual,`,
            `OPP-DUPLEXE23456,email,${fpB},,refusal,import,`,
            `,domain,${fpC},Autre-Clinique.TEST,opposition,import,`,
            `,domain,${fpGmail},GMAIL.COM,opposition,import,`,
          ].join("\n")
        );
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:1,refused:0,pending:0,failed:0",
        });
        expect(await file(reference)).toMatchObject({
          status: "done",
          csv_text: null,
          accepted_count: 3,
          refused_count: 1,
          refusal_summary: { domain_webmail: 1 },
        });
        const restored = await fx.rows<{
          reference: string;
          fingerprint: string;
          domain: string | null;
        }>(
          t.site,
          "SELECT reference, fingerprint, domain FROM prospection.prosp_suppressions WHERE fingerprint = ANY($1::text[]) ORDER BY id",
          [[fpA, fpB, fpC, fpGmail]]
        );
        expect(restored.map(row => row.fingerprint)).toEqual([fpA, fpB, fpC]);
        expect(restored[0]!.reference).toBe("OPP-DUPLEXE23456");
        expect(restored[1]!.reference).toMatch(/^OPP-[A-HJ-NP-Z2-9]{12}$/);
        expect(restored[1]!.reference).not.toBe("OPP-DUPLEXE23456");
        expect(restored[2]!.domain).toBe("autre-clinique.test");
      });

      it("la sauvegarde de la liste se restaure sans doublon, rejouée ou envoyée de nouveau", async () => {
        const db = createRobotDb(t.urls.robot);
        const count = async () =>
          Number(
            (
              await fx.one<{ n: string }>(
                t.site,
                "SELECT count(*) AS n FROM prospection.prosp_suppressions"
              )
            ).n
          );
        const known = await count();
        const first = fingerprint(
          pepper,
          "email",
          "ancien.refus@clinique-restauree.test"
        );
        const second = fingerprint(pepper, "domain", "clinique-restauree.test");
        const third = fingerprint(
          pepper,
          "email",
          "autre@clinique-restauree.test"
        );
        const header =
          "reference,scope,fingerprint,domain,reason,origin,source_ref";
        const lines = [
          `OPP-RESTAURE2345,email,${first},,opposition,admin_manual,`,
          `,domain,${second},clinique-restauree.test,refusal,import,IMP-ABCDEFGHJKLM`,
          `,email,pas-une-empreinte,,opposition,import,`,
        ];
        const reference = await upload(
          "exclusion_backup",
          [header, ...lines].join("\n")
        );
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:1,refused:0,pending:0,failed:0",
        });
        expect(await count()).toBe(known + 2);
        expect(
          await fx.one(
            t.site,
            "SELECT reference, reason, origin FROM prospection.prosp_suppressions WHERE fingerprint = $1",
            [first]
          )
        ).toEqual({
          reference: "OPP-RESTAURE2345",
          reason: "opposition",
          origin: "admin_manual",
        });
        expect(await file(reference)).toMatchObject({
          status: "done",
          accepted_count: 2,
          refused_count: 1,
          refusal_summary: { fingerprint_invalid: 1 },
        });

        // Rejouée : le fichier est traité, rien ne change.
        expect(
          await processOppositionImport(db, reference, {
            pepper,
            privateKey,
            sequencer: null,
          })
        ).toEqual({ outcome: "missing", forwardError: null });
        // Reprise après une coupure en plein traitement : aucun doublon.
        await fx.asReplica(
          "UPDATE prospection.prosp_import_files SET status = 'processing', csv_text = $2 WHERE reference = $1",
          [reference, [header, ...lines].join("\n")]
        );
        expect(
          await processOppositionImport(db, reference, {
            pepper,
            privateKey,
            sequencer: null,
          })
        ).toEqual({ outcome: "done", forwardError: null });
        expect(await count()).toBe(known + 2);
        // Une autre sauvegarde qui reprend les mêmes lignes : seule la nouvelle s'ajoute.
        const again = await upload(
          "exclusion_backup",
          [
            header,
            ...lines.slice(0, 2),
            `OPP-RESTAURE2345,email,${third},,manual,admin_manual,`,
          ].join("\n")
        );
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:1,refused:0,pending:0,failed:0",
        });
        expect(await count()).toBe(known + 3);
        // La référence déjà prise par une autre empreinte : une neuve.
        const { reference: renamed } = await fx.one<{ reference: string }>(
          t.site,
          "SELECT reference FROM prospection.prosp_suppressions WHERE fingerprint = $1",
          [third]
        );
        expect(renamed).toMatch(/^OPP-[A-HJ-NP-Z2-9]{12}$/);
        expect(renamed).not.toBe("OPP-RESTAURE2345");
        expect(await file(again)).toMatchObject({
          status: "done",
          csv_text: null,
        });
      });

      it("un fichier envoyé avec ses comptes ou déjà « processing » se lit comme un fichier neuf ; seul le robot écrit un reste", async () => {
        await setStop(t, fx, false);
        const target = await fx.contact();
        await fx.pushedMessage(target);
        const csv = `adresse\n${target.email}\n`;
        // Le site peut poser comptes et statut à l'envoi : sans effet sur la lecture.
        const { reference } = await fx.one<{ reference: string }>(
          t.site,
          `INSERT INTO prospection.prosp_import_files
             (reference, kind, source_id, file_sha256, csv_text, uploaded_by, status, row_count, accepted_count, refused_count)
           VALUES (prospection.new_reference('IMP-'), 'oppositions', $1, $2, $3, 'admin:test', 'processing', 1, 1, 0)
           RETURNING reference`,
          [await fx.source(), sha256(csv), csv]
        );
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:1,refused:0,pending:0,failed:0",
        });
        expect(await file(reference)).toMatchObject({
          status: "done",
          csv_text: null,
          row_count: 1,
          accepted_count: 1,
        });
        expect(
          robot.fake.hasSuppression({ scope: "email", value: target.email })
        ).toBe(true);
        expect(
          await fx.rows(
            t.site,
            "SELECT status FROM prospection.prosp_contacts WHERE id = $1",
            [target.id]
          )
        ).toEqual([{ status: "erased" }]);
        expect(await fx.tablesHolding(target.email)).toEqual([]);

        // Un texte qui imite un reste, envoyé « uploaded » : lu comme un CSV, refusé entier.
        const forged = await upload(
          "oppositions",
          `${RESIDUE_HEADER}\nemail:${"0".repeat(64)}:v1.imitation`
        );
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:0,refused:1,pending:0,failed:0",
        });
        expect(await file(forged)).toMatchObject({
          status: "refused",
          csv_text: null,
          refusal_summary: { "csv_header_missing:address": 1 },
        });
      });

      it("une adresse qui commence par « - » est une opposition comme une autre", async () => {
        await setStop(t, fx, false);
        const domain = `clinique-tiret-${randomBytes(3).toString("hex")}.test`;
        const target = await fx.contact({
          email: `-direction@${domain}`,
          domain,
        });
        await fx.pushedMessage(target);
        const reference = await upload(
          "oppositions",
          `adresse\n${target.email}\n`
        );
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:1,refused:0,pending:0,failed:0",
        });
        expect(await file(reference)).toMatchObject({
          status: "done",
          accepted_count: 1,
          refused_count: 0,
          refusal_summary: {},
        });
        expect(
          robot.fake.hasSuppression({ scope: "email", value: target.email })
        ).toBe(true);
        expect(
          await fx.rows(
            t.site,
            "SELECT status FROM prospection.prosp_contacts WHERE id = $1",
            [target.id]
          )
        ).toEqual([{ status: "erased" }]);
      });

      it("une tâche d'import coupée trois fois n'est jamais en quarantaine : alerte urgente et arrêt au 3e échec, puis elle finit", async () => {
        await setStop(t, fx, false);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const target = await fx.contact();
        await fx.pushedMessage(target);
        const reference = await upload(
          "oppositions",
          `adresse\n${target.email}\n`
        );
        const db = createRobotDb(t.urls.robot);
        const key = `import:${reference}`;
        expect(await enqueueOppositionImports(db)).toBe(1);
        const job = () =>
          fx.one<Record<string, unknown>>(
            t.superuser,
            "SELECT status, attempts, last_error, payload->>'import_failures' AS failures FROM prospection.prosp_jobs WHERE dedupe_key = $1",
            [key]
          );
        for (let kill = 1; kill <= 3; kill += 1) {
          await t.superuser.query(
            "UPDATE prospection.prosp_jobs SET scheduled_for = now() WHERE dedupe_key = $1",
            [key]
          );
          expect(await claimJob(db, ["import_oppositions"])).toMatchObject({
            dedupeKey: key,
          });
          // Le tick meurt en plein traitement : la tâche reste « running ».
          await t.superuser.query(
            "UPDATE prospection.prosp_jobs SET claimed_at = now() - interval '6 minutes' WHERE dedupe_key = $1",
            [key]
          );
          expect(await recoverStaleImports(db, null)).toBe(1);
          expect(await job()).toEqual({
            status: "pending",
            attempts: 0,
            last_error: "stale",
            failures: String(kill),
          });
          expect((await settings(fx, t)).general_stop).toBe(kill === 3);
        }
        expect(
          await fx.rows(
            t.site,
            "SELECT severity, entity_ref, details FROM prospection.prosp_alerts WHERE kind = 'opposition_forward_failed' AND entity_ref = $1",
            [reference]
          )
        ).toEqual([
          {
            severity: "urgent",
            entity_ref: reference,
            details: { attempts: 3, error: "stale" },
          },
        ]);
        expect(await settings(fx, t)).toMatchObject({
          stopped_by: "system:robot:opposition_forward",
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT 1 FROM prospection.prosp_alerts WHERE kind = 'job_quarantined'"
          )
        ).toEqual([]);
        // Une tâche mise en quarantaine malgré tout (à la main) revient tant que son fichier n'est pas fini.
        await t.superuser.query(
          "UPDATE prospection.prosp_jobs SET status = 'quarantined', finished_at = now(), attempts = 3 WHERE dedupe_key = $1",
          [key]
        );
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:1,done:1,refused:0,pending:0,failed:0",
        });
        expect(await job()).toMatchObject({ status: "done" });
        expect(await file(reference)).toMatchObject({
          status: "done",
          csv_text: null,
        });
        expect(
          robot.fake.hasSuppression({ scope: "email", value: target.email })
        ).toBe(true);
        await setStop(t, fx, false);
      });

      it("le reste est scellé avant tout appel au séquenceur ; à l'échéance du tick, l'import s'interrompt et reprend là où il en était", async () => {
        await setStop(t, fx, false);
        const known = [
          await fx.contact(),
          await fx.contact(),
          await fx.contact(),
        ];
        for (const target of known) await fx.pushedMessage(target);
        const others = Array.from(
          { length: 247 },
          (_, index) => `autre.${index}@clinique-echeance-${index}.test`
        );
        const reference = await upload(
          "oppositions",
          ["adresse", ...others, ...known.map(target => target.email)].join(
            "\n"
          )
        );
        const db = createRobotDb(t.urls.robot);
        const fake = createFakeSequencer();
        // Chaque transmission relit le fichier : plus aucune adresse en clair à ce moment-là.
        const seen: string[] = [];
        const watched: SequencerPort = {
          ...fake,
          adapter: fake.adapter,
          webhook: fake.webhook,
          async addSuppression(entry) {
            seen.push(
              (
                await fx.one<{ csv_text: string }>(
                  t.site,
                  "SELECT csv_text FROM prospection.prosp_import_files WHERE reference = $1",
                  [reference]
                )
              ).csv_text
            );
            await fake.addSuppression(entry);
          },
        };
        // Échéance déjà passée : un paquet, ou une transmission, par tour.
        const run = () =>
          runOppositionImports(db, {
            pepper,
            privateKey,
            sequencer: watched,
            deadline: 0,
          });
        const job = () =>
          fx.one<Record<string, unknown>>(
            t.superuser,
            "SELECT status, attempts, payload->>'recorded' AS recorded, payload->>'inserted' AS inserted, scheduled_for <= now() AS due FROM prospection.prosp_jobs WHERE dedupe_key = $1",
            [`import:${reference}`]
          );
        expect(await run()).toMatchObject({ enqueued: 1, done: 0, pending: 1 });
        expect(await job()).toEqual({
          status: "pending",
          attempts: 0,
          recorded: "100",
          inserted: "100",
          due: true,
        });
        expect(await run()).toMatchObject({ enqueued: 0, done: 0, pending: 1 });
        expect(await job()).toMatchObject({ recorded: "200", inserted: "200" });
        expect(seen).toEqual([]);
        // Fin de l'inscription, reste scellé, une transmission, puis l'échéance.
        expect(await run()).toMatchObject({ done: 0, pending: 1 });
        const residue = (await file(reference)) as { csv_text: string };
        expect(residue.csv_text.split("\n")).toHaveLength(3);
        expect(await run()).toMatchObject({ done: 0, pending: 1 });
        expect(await run()).toMatchObject({ done: 1, pending: 0, failed: 0 });
        expect(seen).toHaveLength(3);
        for (const text of seen) {
          expect(text.startsWith(`${RESIDUE_HEADER}\n`)).toBe(true);
          for (const target of known) expect(text).not.toContain(target.email);
        }
        for (const target of known)
          expect(
            fake.hasSuppression({ scope: "email", value: target.email })
          ).toBe(true);
        expect(await file(reference)).toMatchObject({
          status: "done",
          csv_text: null,
          row_count: 250,
          accepted_count: 250,
        });
        expect(
          (await journal(fx, t, "import_processed"))
            .filter(row => row.entity_ref === reference)
            .map(row => row.metadata)
        ).toEqual([
          {
            kind: "oppositions",
            rows: 250,
            accepted: 250,
            refused: 0,
            inserted: 250,
            forward_pending: 3,
          },
        ]);
      });

      it("perte de la clé : une ligne du reste qui ne s'ouvre plus se clôt dès que son opposition, réinscrite, est transmise", async () => {
        await setStop(t, fx, false);
        const lost = await fx.contact();
        await fx.pushedMessage(lost);
        const reference = await upload(
          "oppositions",
          `adresse\n${lost.email}\n`
        );
        const db = createRobotDb(t.urls.robot);
        const old = generateHandoffKeyPair();
        const failing = createFakeSequencer();
        failing.failNext("addSuppression");
        // Le reste est scellé avec une clé que le robot n'a plus.
        expect(
          await runOppositionImports(db, {
            pepper,
            privateKey: parseHandoffPrivateKey(old.privateKeyPkcs8),
            sequencer: failing,
          })
        ).toMatchObject({ enqueued: 1, pending: 1 });
        const due = () =>
          t.superuser.query(
            "UPDATE prospection.prosp_jobs SET scheduled_for = now() WHERE dedupe_key = $1",
            [`import:${reference}`]
          );
        await due();
        const robot = robotOn(t);
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:0,done:0,refused:0,pending:1,failed:0",
        });
        expect(
          await fx.rows(
            t.site,
            "SELECT severity, details FROM prospection.prosp_alerts WHERE kind = 'handoff_unreadable' AND entity_ref = $1",
            [reference]
          )
        ).toEqual([
          {
            severity: "urgent",
            details: { code: "handoff_unreadable", count: 1 },
          },
        ]);
        // L'opposition est réinscrite depuis le site, scellée avec la clé actuelle, et transmise.
        await siteHandOff(t.urls.site, lost.email);
        expect(await robot.steps()).toMatchObject({
          inbox: "recorded:1,unreadable:0,failed:0",
          forward: "forwarded:1,failed:0",
        });
        await due();
        expect(await robot.steps()).toMatchObject({
          imports: "enqueued:0,done:1,refused:0,pending:0,failed:0",
        });
        expect(await file(reference)).toMatchObject({
          status: "done",
          csv_text: null,
        });
      });
    });
  }
);
