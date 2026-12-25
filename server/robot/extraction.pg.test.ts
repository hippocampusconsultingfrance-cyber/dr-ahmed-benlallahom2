import { randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AI_COST_SOURCES } from "../../shared/prospection/constants";
import { generateHandoffKeyPair } from "../exclusionHandoff";
import {
  liftProspectionStop,
  stopProspection,
} from "../prospectionAdmin/control";
import { listFactsToVerify } from "../prospectionAdmin/facts";
import type { ProspectionDb } from "../prospectionAdmin/journal";
import { databaseAiPorts, runAiCall, type AiCallConfig } from "./ai/gateway";
import { createRobotDb, type RobotDb } from "./db/client";
import { claimJob, enqueueJob } from "./db/queue";
import { reserveSpend } from "./db/spend";
import { computeStatus } from "./db/status";
import { fingerprint } from "./exclusion";
import {
  enqueueExtractJobs,
  EXTRACT_ENQUEUE_PER_PASS,
  EXTRACT_JOB_TYPE,
  extractEstablishment,
  EXTRACTION_MAX_OUTPUT_TOKENS,
  EXTRACTION_PROMPT_VERSION,
  extractionOutputSchema,
  runExtraction,
  type ExtractionDeps,
} from "./extract";
import { expireAiReservations } from "./retention";
import {
  createRobotRuntime,
  PASS_BUDGET_MS,
  runWork,
  type GateState,
} from "./runtime";
import { createFakeSequencer } from "./sequencer/fake";
import {
  fictitiousModel,
  fictitiousProvider,
  readAiFixture,
  recordedModel,
  type AiFixture,
  type RecordedResponse,
} from "./testing/aiModels";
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

const network = useNoNetwork();

/**
 * L'extraction par l'IA sur un vrai PostgreSQL 16 (design § 6.5, décisions
 * 11 et 12 ; EX-M1-03, EX-M4-01 à 04, EX-M3-04, ENF-21, ENF-30) : la
 * réservation en centimes existe avant l'appel ; une réservation refusée
 * (plafond, 80 %, arrêt, plafonds à 0, réglages illisibles) n'appelle rien
 * et rend la tâche ; l'appel soldé porte sa génération, son modèle servi,
 * ses jetons et son coût ; faits, journal et état en un seul lot ; chaque
 * fait du robot retrouvé à sa place dans le texte stocké ; une page piégée
 * ne change rien hors des faits. Modèle simulé (MockLanguageModelV4) et
 * réponses enregistrées : aucun réseau, aucun identifiant de modèle réel.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const handoff = generateHandoffKeyPair();
const pepper = randomBytes(32);
const OWNER = "user_owner";

const primary = fictitiousModel("modele-principal");
const fallback = fictitiousModel("modele-secours");
const AI: AiCallConfig = {
  extractionModel: primary,
  fallbackModels: [fallback],
  providerAllowlist: [fictitiousProvider("a"), fictitiousProvider("b")],
  // Centimes par million de jetons : une extraction coûte quelques centimes.
  prices: {
    [primary]: { input: 100, output: 500 },
    [fallback]: { input: 50, output: 250 },
  },
  zeroDataRetention: true,
};

function coreEnv(databaseUrl: string) {
  return {
    ROBOT_ENV: "production",
    ROBOT_DATABASE_URL: databaseUrl,
    ROBOT_EXCLUSION_PEPPER: pepper.toString("base64"),
    ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
    CRON_SECRET: `cron-${randomBytes(24).toString("hex")}`,
  };
}

type AiCallRow = {
  id: number;
  reference: string;
  establishment_id: number | null;
  purpose: string;
  model: string;
  reserved_cents: number;
  status: string;
  cost_cents: number | null;
  cost_source: string | null;
  cost_micro_usd: number | null;
  generation_id: string | null;
  served_provider: string | null;
  model_served: string | null;
  region_verified: boolean | null;
  prompt_version: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  error_code: string | null;
  completed_at: Date | null;
};

describePg(
  "extraction par l'IA sur PostgreSQL 16",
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

    type Env = {
      t: RobotTestDb;
      fx: OppositionFixtures;
      owner: ProspectionDb;
      robotDb: RobotDb;
    };

    async function freshDatabase(
      caps = { monthly: 10_000, daily: 2_000, establishment: 500 }
    ): Promise<Env> {
      for (const previous of databases.splice(0)) await previous.close();
      const t = await createRobotTestDb(server);
      databases.push(t);
      const fx = oppositionFixtures({
        superuser: t.superuser,
        robot: t.robot,
        site: t.site,
        pepper,
      });
      const owner = drizzle({
        client: neon(t.urls.owner),
      }) as unknown as ProspectionDb;
      await liftProspectionStop(owner, {
        openId: OWNER,
        reason: "Levée pour les essais de l'extraction",
      });
      // La base s'installe avec des plafonds à 0 : ceux des essais, sauf mention contraire.
      await t.site.query(
        "UPDATE prospection.prosp_settings SET monthly_cap_cents = $1, daily_cap_cents = $2, establishment_cap_cents = $3",
        [caps.monthly, caps.daily, caps.establishment]
      );
      return {
        t,
        fx,
        owner,
        robotDb: createRobotDb(t.urls.robot) as RobotDb,
      };
    }

    /** Un établissement lu, avec les pages stockées de la réponse enregistrée (sous un autre domaine si `domain` est donné). */
    async function readEstablishment(
      env: Env,
      fixture: AiFixture,
      domain = fixture.establishment.domain
    ) {
      const { name } = fixture.establishment;
      const row = await env.fx.one<{ id: number; reference: string }>(
        env.t.robot,
        `INSERT INTO prospection.prosp_establishments
           (reference, name, establishment_type, jurisdiction, website_url, primary_domain, domain_fingerprint,
            dedupe_key, source_id)
         VALUES (prospection.new_reference('ETAB-'), $1, 'clinic', 'MA', $2, $3, $4, $5, $6)
         RETURNING id, reference`,
        [
          name,
          `https://${domain}/`,
          domain,
          fingerprint(pepper, "domain", domain),
          `MA:${domain}`,
          await env.fx.source(),
        ]
      );
      const documents: { id: number; url: string; fetched_at: Date }[] = [];
      for (const page of fixture.pages)
        documents.push(
          await env.fx.one(
            env.t.robot,
            `INSERT INTO prospection.prosp_documents
               (establishment_id, url, final_url, domain, access_decision, outcome, text_stored, text,
                fetched_at, text_purge_at)
             VALUES ($1, $2, $3, $4, 'allowed', 'stored', true, $5, now() - interval '1 hour',
                     now() + interval '89 days')
             RETURNING id, url, fetched_at`,
            [row.id, page.url, page.finalUrl ?? null, domain, page.text]
          )
        );
      await env.t.robot.query(
        "UPDATE prospection.prosp_establishments SET pipeline_state = 'read' WHERE id = $1",
        [row.id]
      );
      return { ...row, documents };
    }

    const deps = (
      model: ExtractionDeps["model"],
      extra: Partial<ExtractionDeps> = {}
    ): ExtractionDeps => ({
      ai: AI,
      model,
      now: Date.now,
      deadline: Date.now() + PASS_BUDGET_MS.work,
      ...extra,
    });

    const aiCalls = (env: Env) =>
      env.fx.rows<AiCallRow>(
        env.t.superuser,
        `SELECT id, reference, establishment_id, purpose, model, reserved_cents, status, cost_cents, cost_source,
              cost_micro_usd, generation_id, served_provider, model_served, region_verified, prompt_version,
              input_tokens, output_tokens, error_code, completed_at
         FROM prospection.prosp_ai_calls ORDER BY id`
      );
    const jobs = (env: Env) =>
      env.fx.rows<{
        status: string;
        attempts: number;
        last_error: string | null;
        later: boolean;
      }>(
        env.t.superuser,
        `SELECT status, attempts, last_error, scheduled_for > now() + interval '30 minutes' AS later
         FROM prospection.prosp_jobs WHERE job_type = $1 ORDER BY id`,
        [EXTRACT_JOB_TYPE]
      );
    const evidence = (env: Env) =>
      env.fx.rows<{
        field: string;
        value: string;
        excerpt: string;
        excerpt_start: number;
        document_id: number;
        extractor: string;
        ai_call_id: number | null;
        prompt_version: string | null;
        confidence: number | null;
        status: string;
        captured_at: Date;
      }>(
        env.t.superuser,
        `SELECT field, value, excerpt, excerpt_start, document_id, extractor, ai_call_id, prompt_version,
              confidence, status, captured_at
         FROM prospection.prosp_evidence ORDER BY id`
      );
    const pipelineState = async (env: Env, id: number) =>
      (
        await env.fx.one<{ pipeline_state: string }>(
          env.t.superuser,
          "SELECT pipeline_state FROM prospection.prosp_establishments WHERE id = $1",
          [id]
        )
      ).pipeline_state;
    const journal = (env: Env) =>
      env.fx.rows<{ entity_ref: string; metadata: Record<string, unknown> }>(
        env.t.superuser,
        "SELECT entity_ref, metadata FROM prospection.prosp_audit_logs WHERE action = 'facts_extracted' ORDER BY chain_seq"
      );
    const alerts = (env: Env) =>
      env.fx.rows<{
        kind: string;
        dedupe_key: string;
        entity_ref: string | null;
        details: Record<string, unknown>;
      }>(
        env.t.superuser,
        "SELECT kind, dedupe_key, entity_ref, details FROM prospection.prosp_alerts ORDER BY id"
      );

    /** Fait vieillir des réservations (l'échéance est immuable : la garde est suspendue pour l'essai seul). */
    const age = (env: Env, where: string) =>
      env.t.superuser.query(
        `BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE prospection.prosp_ai_calls
          SET reserved_at = reserved_at - interval '20 minutes', expires_at = expires_at - interval '20 minutes'
        WHERE ${where};
       COMMIT;`
      );

    /** La preuve d'EX-M4-02 : chaque fait du robot est à excerpt_start dans le texte stocké de sa page. */
    const located = (env: Env) =>
      env.fx.one<{ total: number; located: number; complete: number }>(
        env.t.superuser,
        `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE substr(d.text, e.excerpt_start + 1, char_length(e.excerpt)) = e.excerpt)::int
                AS located,
              count(*) FILTER (WHERE d.url IS NOT NULL AND e.captured_at IS NOT NULL AND e.confidence IS NOT NULL
                                 AND e.ai_call_id IS NOT NULL AND e.prompt_version IS NOT NULL)::int AS complete
         FROM prospection.prosp_evidence e
         JOIN prospection.prosp_documents d ON d.id = e.document_id
        WHERE e.extractor = 'robot'`
      );

    const clinique = readAiFixture("clinique");

    describe("appel réservé, soldé, faits gardés", () => {
      it("la réservation existe avant l'appel ; le solde, les faits, le journal et l'état suivent", async () => {
        const env = await freshDatabase();
        const site = await readEstablishment(env, clinique);
        const seen: AiCallRow[][] = [];
        const mock = recordedModel(clinique.response, {
          before: async () => {
            seen.push(await aiCalls(env));
          },
        });
        const summary = await runExtraction(env.robotDb, deps(mock.factory));
        expect(summary).toEqual({
          enqueued: 1,
          extracted: 1,
          insufficient: 0,
          refused: 0,
          skipped: 0,
          failed: 0,
          stopped: false,
        });

        // Au moment de l'appel : une ligne réservée, rien de soldé.
        expect(seen).toHaveLength(1);
        expect(seen[0]).toEqual([
          expect.objectContaining({
            establishment_id: site.id,
            purpose: "extraction",
            model: primary,
            status: "reserved",
            cost_cents: null,
            generation_id: null,
            completed_at: null,
          }),
        ]);
        const reserved = seen[0]![0]!.reserved_cents;
        expect(reserved).toBeGreaterThan(0);
        expect(mock.requested).toEqual([primary]);
        expect(mock.model.doGenerateCalls[0]!.tools).toBeUndefined();

        // Soldé : génération, modèle et fournisseur servis, jetons, coût et sa source.
        const [call] = await aiCalls(env);
        expect(call).toEqual({
          ...seen[0]![0]!,
          status: "completed",
          cost_cents: Math.ceil((4210 * 50 + 380 * 250) / 1_000_000),
          cost_source: "prices",
          cost_micro_usd: 12_300,
          generation_id: "gen-clinique-1",
          served_provider: fictitiousProvider("a"),
          model_served: fallback,
          region_verified: true,
          prompt_version: EXTRACTION_PROMPT_VERSION,
          input_tokens: 4210,
          output_tokens: 380,
          error_code: null,
          completed_at: expect.any(Date),
        });

        // Les faits : chacun avec sa page, sa citation située, sa date et sa confiance.
        const facts = await evidence(env);
        expect(facts).toHaveLength(11);
        expect(new Set(facts.map(f => f.field)).size).toBe(9);
        expect(facts.some(f => f.field === "website")).toBe(false);
        // Aucune adresse électronique hors des pages stockées (purgées à 90 jours, effacées avec elles).
        expect(
          await env.fx.tablesHolding("contact@clinique-amal.test")
        ).toEqual(["prosp_documents"]);
        for (const fact of facts) {
          expect(fact).toMatchObject({
            extractor: "robot",
            ai_call_id: call!.id,
            prompt_version: EXTRACTION_PROMPT_VERSION,
            status: "extracted",
          });
          expect(fact.confidence).toBeGreaterThanOrEqual(70);
          const page = site.documents.find(d => d.id === fact.document_id)!;
          expect(fact.captured_at).toEqual(page.fetched_at);
        }
        expect(await located(env)).toEqual({
          total: 11,
          located: 11,
          complete: 11,
        });

        expect(await pipelineState(env, site.id)).toBe("extracted");
        expect(await journal(env)).toEqual([
          {
            entity_ref: site.reference,
            metadata: {
              outcome: "extracted",
              facts: 11,
              rejected: 1,
              rejections: "unknown_value:1",
              fill_percent: 90,
              documents: 2,
              ai_call: call!.reference,
              region_verified: true,
              cost_cents: call!.cost_cents,
            },
          },
        ]);
        expect(await jobs(env)).toEqual([
          { status: "done", attempts: 1, last_error: null, later: false },
        ]);
        expect(await alerts(env)).toEqual([]);

        // Les mêmes pages ne sont pas extraites deux fois.
        const again = recordedModel(clinique.response);
        expect(
          await runExtraction(env.robotDb, deps(again.factory))
        ).toMatchObject({ enqueued: 0, extracted: 0 });
        expect(again.model.doGenerateCalls).toHaveLength(0);
        expect(network.refused).toEqual([]);
      });

      it("faits, journal et état en un seul lot : un refus au milieu n'en laisse rien", async () => {
        const env = await freshDatabase();
        const site = await readEstablishment(env, clinique);
        await env.t.superuser.query(`
        CREATE FUNCTION prospection.essai_refuse_etat() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'essai:lot_refuse'; END $$;
        CREATE TRIGGER essai_refuse_etat BEFORE UPDATE OF pipeline_state ON prospection.prosp_establishments
          FOR EACH ROW WHEN (NEW.pipeline_state = 'extracted') EXECUTE FUNCTION prospection.essai_refuse_etat();
      `);
        const summary = await runExtraction(
          env.robotDb,
          deps(recordedModel(clinique.response).factory)
        );
        expect(summary).toMatchObject({ extracted: 0, failed: 1 });
        expect(await evidence(env)).toEqual([]);
        expect(await journal(env)).toEqual([]);
        expect(await pipelineState(env, site.id)).toBe("read");
        // L'appel, lui, est parti : il reste soldé et compté.
        expect((await aiCalls(env)).map(call => call.status)).toEqual([
          "completed",
        ]);
        expect(await jobs(env)).toEqual([
          expect.objectContaining({
            status: "pending",
            last_error: "essai:lot_refuse",
          }),
        ]);
      });

      it("moins de 3 faits : « insufficient », les faits gardés restent, l'établissement reste lu, remplissage bas signalé", async () => {
        const env = await freshDatabase();
        const site = await readEstablishment(env, clinique);
        const facts = (clinique.response.output as { facts: unknown[] }).facts;
        const response: RecordedResponse = {
          ...clinique.response,
          output: { facts: facts.slice(0, 2) },
        };
        const summary = await runExtraction(
          env.robotDb,
          deps(recordedModel(response).factory)
        );
        expect(summary).toMatchObject({ extracted: 0, insufficient: 1 });
        expect((await evidence(env)).map(f => f.field)).toEqual([
          "establishment_name",
          "establishment_type",
        ]);
        expect(await pipelineState(env, site.id)).toBe("read");
        expect((await journal(env))[0]!.metadata).toMatchObject({
          outcome: "insufficient",
          facts: 2,
          fill_percent: 20,
        });
        expect(await alerts(env)).toEqual([
          {
            kind: "fill_rate_low",
            dedupe_key: `fill_rate_low:${site.reference}`,
            entity_ref: site.reference,
            details: { fill_percent: 20, min_percent: 30, facts: 2 },
          },
        ]);
        expect(await jobs(env)).toEqual([
          expect.objectContaining({ status: "done" }),
        ]);
        // Une extraction insuffisante ne se répète pas sur les mêmes pages.
        const again = recordedModel(response);
        expect(
          await runExtraction(env.robotDb, deps(again.factory))
        ).toMatchObject({ enqueued: 0 });
        expect(again.model.doGenerateCalls).toHaveLength(0);
        expect(await located(env)).toEqual({
          total: 2,
          located: 2,
          complete: 2,
        });
      });

      it("un remplissage sous extraction_min_fill_percent des réglages lève fill_rate_low", async () => {
        const env = await freshDatabase();
        await env.t.site.query(
          "UPDATE prospection.prosp_settings SET extraction_min_fill_percent = 95"
        );
        const site = await readEstablishment(env, clinique);
        await runExtraction(
          env.robotDb,
          deps(recordedModel(clinique.response).factory)
        );
        expect(await pipelineState(env, site.id)).toBe("extracted");
        expect(await alerts(env)).toEqual([
          expect.objectContaining({
            kind: "fill_rate_low",
            details: { fill_percent: 90, min_percent: 95, facts: 11 },
          }),
        ]);
      });
    });

    describe("réservation refusée : aucun appel, tâche rendue", () => {
      /** Une dépense de 79 centimes déjà réservée aujourd'hui, hors établissement. */
      async function spent(env: Env, cents: number) {
        const decision = await reserveSpend(env.robotDb, {
          establishmentId: null,
          purpose: "extraction",
          model: primary,
          cents,
        });
        expect(decision.ok).toBe(true);
      }
      async function unreadableSettings(env: Env) {
        await env.t.superuser.query(
          "ALTER TABLE prospection.prosp_settings ENABLE ROW LEVEL SECURITY; ALTER TABLE prospection.prosp_settings FORCE ROW LEVEL SECURITY"
        );
      }

      it.each([
        [
          "seuil de 80 % du plafond du jour",
          { monthly: 100, daily: 100, establishment: 100 },
          (env: Env) => spent(env, 79),
          "spend_80",
          "refused",
        ],
        [
          "plafonds à 0 (installation)",
          { monthly: 0, daily: 0, establishment: 0 },
          async () => {},
          "spend_100",
          "refused",
        ],
        [
          "arrêt général",
          undefined,
          (env: Env) =>
            stopProspection(env.owner, {
              openId: OWNER,
              reason: "Arrêt pour l'essai de l'extraction",
            }).then(() => undefined),
          null,
          "stopped",
        ],
        ["réglages illisibles", undefined, unreadableSettings, null, "refused"],
      ] as const)("%s", async (_label, caps, setup, alertKind, outcome) => {
        const env = await freshDatabase(caps);
        await readEstablishment(env, clinique);
        expect(await enqueueExtractJobs(env.robotDb)).toBe(1);
        await setup(env);
        const calls = (await aiCalls(env)).length;
        const raised = (await alerts(env)).length;
        const job = await claimJob(env.robotDb, [EXTRACT_JOB_TYPE]);
        expect(job).not.toBeNull();
        const mock = recordedModel(clinique.response);
        // L'établissement pris directement, sans relire l'arrêt avant : la réservation refuse seule.
        expect(
          await extractEstablishment(env.robotDb, job!, deps(mock.factory))
        ).toBe(outcome);
        expect(mock.model.doGenerateCalls).toHaveLength(0);
        expect(mock.requested).toEqual([]);
        if (setup === unreadableSettings)
          await env.t.superuser.query(
            "ALTER TABLE prospection.prosp_settings NO FORCE ROW LEVEL SECURITY; ALTER TABLE prospection.prosp_settings DISABLE ROW LEVEL SECURITY"
          );
        // Aucune réservation de plus, aucun fait ; la tâche rendue sans tentative comptée.
        expect(await aiCalls(env)).toHaveLength(calls);
        expect(await evidence(env)).toEqual([]);
        expect(await jobs(env)).toEqual([
          {
            status: "pending",
            attempts: 0,
            last_error: null,
            // Plafond, 80 % ou réglages illisibles : plus tard ; arrêt : dès la levée.
            later: outcome === "refused",
          },
        ]);
        expect(
          (await alerts(env)).slice(raised).map(alert => alert.kind)
        ).toEqual(alertKind ? [alertKind] : []);
      });

      it("plafond du jour seul atteint (mois et établissement loin) : spend_100, aucun appel", async () => {
        const env = await freshDatabase();
        // 98 centimes dépensés aujourd'hui hors établissement, puis un plafond du jour de 100 : le jour seul est plein.
        await spent(env, 98);
        await env.t.site.query(
          "UPDATE prospection.prosp_settings SET daily_cap_cents = 100, establishment_cap_cents = 100"
        );
        await readEstablishment(env, clinique);
        const mock = recordedModel(clinique.response);
        const summary = await runExtraction(env.robotDb, deps(mock.factory));
        expect(summary).toMatchObject({ refused: 1, extracted: 0 });
        expect(mock.model.doGenerateCalls).toHaveLength(0);
        expect(await aiCalls(env)).toHaveLength(1);
        expect((await alerts(env)).map(alert => alert.kind)).toEqual([
          "spend_100",
        ]);
      });

      it("plafond du mois seul atteint (dépense d'un autre jour du mois) : spend_100, aucun appel", async ({
        skip,
      }) => {
        const env = await freshDatabase();
        const firstOfMonth = await env.fx.one<{ first: boolean }>(
          env.t.superuser,
          "SELECT extract(day FROM now() AT TIME ZONE 'Europe/Paris') = 1 AS first"
        );
        // Le 1er du mois, aucun autre jour du mois n'est passé : le jour et le mois se confondent.
        if (firstOfMonth.first) skip();
        await spent(env, 99);
        // La dépense date du 1er du mois à 1 h (heure de Paris) : hors du jour, dans le mois.
        await env.t.superuser.query(
          `BEGIN; SET LOCAL session_replication_role = replica;
           UPDATE prospection.prosp_ai_calls
              SET reserved_at = (date_trunc('month', now() AT TIME ZONE 'Europe/Paris') + interval '1 hour')
                                  AT TIME ZONE 'Europe/Paris',
                  expires_at = (date_trunc('month', now() AT TIME ZONE 'Europe/Paris') + interval '1 hour 15 minutes')
                                  AT TIME ZONE 'Europe/Paris';
           COMMIT;`
        );
        await env.t.site.query(
          "UPDATE prospection.prosp_settings SET monthly_cap_cents = 100, daily_cap_cents = 100, establishment_cap_cents = 100"
        );
        await readEstablishment(env, clinique);
        const mock = recordedModel(clinique.response);
        const summary = await runExtraction(env.robotDb, deps(mock.factory));
        expect(summary).toMatchObject({ refused: 1, extracted: 0 });
        expect(mock.model.doGenerateCalls).toHaveLength(0);
        expect(await aiCalls(env)).toHaveLength(1);
        expect((await alerts(env)).map(alert => alert.kind)).toEqual([
          "spend_100",
        ]);
      });

      it("plafond d'un établissement dépensé : lui seul s'arrête (over_budget), sans alerte, les autres continuent", async () => {
        const env = await freshDatabase({
          monthly: 10_000,
          daily: 2_000,
          establishment: 100,
        });
        const first = await readEstablishment(env, clinique);
        const second = await readEstablishment(
          env,
          clinique,
          "autre-clinique.test"
        );
        // Le premier a déjà réservé 79 des 80 centimes de son seuil (80 % de 100) : il ne peut plus payer un appel.
        const decision = await reserveSpend(env.robotDb, {
          establishmentId: first.id,
          purpose: "extraction",
          model: primary,
          cents: 79,
        });
        expect(decision.ok).toBe(true);
        const mock = recordedModel(clinique.response);
        const summary = await runExtraction(env.robotDb, deps(mock.factory));
        // Refusé par son propre plafond, sans rien appeler ; la passe ne s'arrête pas pour autant.
        expect(summary).toMatchObject({
          enqueued: 2,
          skipped: 1,
          refused: 0,
          extracted: 1,
        });
        expect(mock.model.doGenerateCalls).toHaveLength(1);
        expect(
          (await aiCalls(env)).map(call => [call.establishment_id, call.status])
        ).toEqual([
          [first.id, "reserved"],
          [second.id, "completed"],
        ]);
        expect(await alerts(env)).toEqual([]);
        expect(await jobs(env)).toEqual([
          { status: "done", attempts: 1, last_error: null, later: false },
          { status: "done", attempts: 1, last_error: null, later: false },
        ]);
        expect(
          (await journal(env)).map(entry => [
            entry.entity_ref,
            entry.metadata.outcome,
          ])
        ).toEqual([
          [first.reference, "over_budget"],
          [second.reference, "extracted"],
        ]);
        expect(await pipelineState(env, first.id)).toBe("read");
        expect(await pipelineState(env, second.id)).toBe("extracted");
      });

      it("plafond d'un établissement qui ne paie pas même l'appel le plus petit : alerte de réglage, tâche rendue, reprise une fois le plafond relevé", async () => {
        const env = await freshDatabase({
          monthly: 10_000,
          daily: 2_000,
          establishment: 1,
        });
        const first = await readEstablishment(env, clinique);
        const second = await readEstablishment(
          env,
          clinique,
          "autre-clinique.test"
        );
        const mock = recordedModel(clinique.response);
        const summary = await runExtraction(env.robotDb, deps(mock.factory));
        expect(summary).toMatchObject({
          enqueued: 2,
          refused: 2,
          skipped: 0,
          extracted: 0,
        });
        expect(mock.model.doGenerateCalls).toHaveLength(0);
        expect(await aiCalls(env)).toEqual([]);
        // Une alerte de réglage, une seule (dédoublonnée), qui nomme le plafond de l'établissement.
        expect(await alerts(env)).toEqual([
          expect.objectContaining({
            kind: "configuration_incomplete",
            dedupe_key: "configuration_incomplete:establishment_cap",
            details: expect.objectContaining({
              setting: "establishment_cap_cents",
              establishment_cap_cents: 1,
              purpose: "extraction",
            }),
          }),
        ]);
        // Les tâches reviennent plus tard, sans tentative comptée ; aucune issue au journal.
        expect(await jobs(env)).toEqual([
          { status: "pending", attempts: 0, last_error: null, later: true },
          { status: "pending", attempts: 0, last_error: null, later: true },
        ]);
        expect(await journal(env)).toEqual([]);
        // Le plafond relevé : les mêmes établissements sont extraits à leur tour.
        await env.t.site.query(
          "UPDATE prospection.prosp_settings SET establishment_cap_cents = 500"
        );
        await env.t.superuser.query(
          "UPDATE prospection.prosp_jobs SET scheduled_for = now() WHERE job_type = $1",
          [EXTRACT_JOB_TYPE]
        );
        // Une génération par appel, comme la passerelle les numérote.
        const later = await runExtraction(
          env.robotDb,
          deps(
            recordedModel(call => ({
              ...clinique.response,
              gateway: {
                ...clinique.response.gateway,
                generationId: `gen-clinique-reprise-${call}`,
              },
            })).factory
          )
        );
        expect(later).toMatchObject({ enqueued: 0, extracted: 2 });
        expect(await pipelineState(env, first.id)).toBe("extracted");
        expect(await pipelineState(env, second.id)).toBe("extracted");
      });

      it("le texte des pages est raccourci pour tenir dans ce que l'établissement peut encore dépenser", async () => {
        const env = await freshDatabase({
          monthly: 10_000,
          daily: 2_000,
          establishment: 20,
        });
        const site = await readEstablishment(env, clinique);
        // Une longue page de plus, lue avant les autres : la requête entière coûterait plus que le seuil (16 centimes).
        await env.t.robot.query(
          `INSERT INTO prospection.prosp_documents
             (establishment_id, url, domain, access_decision, outcome, text_stored, text, fetched_at, text_purge_at)
           VALUES ($1, $2, $3, 'allowed', 'stored', true, $4, now() - interval '2 hours', now() + interval '89 days')`,
          [
            site.id,
            "https://clinique-amal.test/archives",
            clinique.establishment.domain,
            "Archives de la clinique. ".repeat(1_500),
          ]
        );
        const dear: AiCallConfig = {
          ...AI,
          prices: {
            [primary]: { input: 1_000, output: 100 },
            [fallback]: { input: 1_000, output: 100 },
          },
        };
        const mock = recordedModel(clinique.response);
        const summary = await runExtraction(
          env.robotDb,
          deps(mock.factory, { ai: dear })
        );
        expect(summary).toMatchObject({ extracted: 1, skipped: 0 });
        expect(mock.model.doGenerateCalls).toHaveLength(1);
        const [call] = await aiCalls(env);
        expect(call).toMatchObject({ status: "completed" });
        expect(call!.reserved_cents).toBeLessThanOrEqual(16);
        // La longue page n'est donnée que par son début.
        const sent = JSON.stringify(mock.model.doGenerateCalls[0]!.prompt);
        expect(sent).toContain("Archives de la clinique.");
        expect(sent.split("Archives de la clinique.").length - 1).toBeLessThan(
          1_500
        );
        expect(await pipelineState(env, site.id)).toBe("extracted");
      });

      it("réglages illisibles : la base refuse la réservation, aucun appel", async () => {
        const env = await freshDatabase();
        await unreadableSettings(env);
        const mock = recordedModel(clinique.response);
        expect(
          await runAiCall(databaseAiPorts(env.robotDb), {
            config: AI,
            model: mock.factory,
            purpose: "extraction",
            promptVersion: EXTRACTION_PROMPT_VERSION,
            establishmentId: null,
            system: "Consigne.",
            prompt: "Texte.",
            schema: extractionOutputSchema,
            maxOutputTokens: EXTRACTION_MAX_OUTPUT_TOKENS,
            timeoutMs: 5_000,
          })
        ).toEqual({ status: "refused", refusal: "settings_unreadable" });
        expect(mock.model.doGenerateCalls).toHaveLength(0);
      });

      it("à l'arrêt, la passe rend la tâche sans rien appeler", async () => {
        const env = await freshDatabase();
        await readEstablishment(env, clinique);
        await stopProspection(env.owner, {
          openId: OWNER,
          reason: "Arrêt pour l'essai de la passe",
        });
        const mock = recordedModel(clinique.response);
        expect(
          await runExtraction(env.robotDb, deps(mock.factory))
        ).toMatchObject({ enqueued: 1, stopped: true, extracted: 0 });
        expect(mock.model.doGenerateCalls).toHaveLength(0);
        expect(await aiCalls(env)).toEqual([]);
        expect(await jobs(env)).toEqual([
          expect.objectContaining({ status: "pending" }),
        ]);
      });

      it("un fournisseur servi hors de la liste : rien n'est gardé, le robot s'arrête", async () => {
        const env = await freshDatabase();
        const site = await readEstablishment(env, clinique);
        const summary = await runExtraction(
          env.robotDb,
          deps(
            recordedModel({
              ...clinique.response,
              gateway: { ...clinique.response.gateway, provider: "hors-liste" },
            }).factory
          )
        );
        expect(summary).toMatchObject({ extracted: 0, stopped: true });
        expect(await evidence(env)).toEqual([]);
        expect(await pipelineState(env, site.id)).toBe("read");
        // L'alerte nomme le fournisseur hors de la liste ; le constat « sans fournisseur rapporté » ne la compte pas.
        expect(
          (await alerts(env)).find(alert => alert.kind === "region_violation")
            ?.details
        ).toMatchObject({ provider: fictitiousProvider("hors-liste") });
        expect(
          (await computeStatus(env.robotDb)).some(
            finding => finding.code === "ai_region_unverified"
          )
        ).toBe(false);
        expect(await aiCalls(env)).toEqual([
          expect.objectContaining({
            status: "failed",
            error_code: "region_violation",
            region_verified: false,
            served_provider: fictitiousProvider("hors-liste"),
          }),
        ]);
        // L'arrêt d'abord, puis l'alerte de la violation.
        expect((await alerts(env)).map(alert => alert.kind)).toEqual([
          "general_stop",
          "region_violation",
        ]);
        expect(
          await env.fx.one(
            env.t.superuser,
            "SELECT general_stop, stopped_by, stop_reason FROM prospection.prosp_settings"
          )
        ).toEqual({
          general_stop: true,
          stopped_by: "system:robot:ai",
          stop_reason: "region_violation",
        });
      });
    });

    describe("mise en file", () => {
      it("des établissements bloqués (tâche en quarantaine ou faite) n'occupent jamais les places de la passe", async () => {
        const env = await freshDatabase();
        const stuck: number[] = [];
        for (let i = 0; i < EXTRACT_ENQUEUE_PER_PASS; i++)
          stuck.push(
            (await readEstablishment(env, clinique, `bloquee-${i}.test`)).id
          );
        expect(await enqueueExtractJobs(env.robotDb)).toBe(
          EXTRACT_ENQUEUE_PER_PASS
        );
        // Mises en quarantaine (trois tentatives échouées) ou faites sans appel soldé (trop cher).
        await env.t.superuser.query(
          `UPDATE prospection.prosp_jobs
              SET status = CASE WHEN id % 2 = 0 THEN 'quarantined' ELSE 'done' END
            WHERE job_type = $1`,
          [EXTRACT_JOB_TYPE]
        );
        expect(await enqueueExtractJobs(env.robotDb)).toBe(0);
        // Un établissement lu après eux, d'identifiant plus grand : il passe quand même.
        const fresh = await readEstablishment(env, clinique, "nouvelle.test");
        expect(await enqueueExtractJobs(env.robotDb)).toBe(1);
        const queued = await env.fx.rows<{ establishment_id: number }>(
          env.t.superuser,
          "SELECT (payload->>'establishment_id')::int AS establishment_id FROM prospection.prosp_jobs WHERE status = 'pending'"
        );
        expect(queued).toEqual([{ establishment_id: fresh.id }]);
        // La clé est celle que la base calcule sur les pages : une nouvelle page, une nouvelle tâche.
        await env.t.robot.query(
          `INSERT INTO prospection.prosp_documents
             (establishment_id, url, domain, access_decision, outcome, text_stored, text, fetched_at, text_purge_at)
           VALUES ($1, 'https://bloquee-0.test/nouvelle', 'bloquee-0.test', 'allowed', 'stored', true, 'Nouvelle page.',
                   now(), now() + interval '89 days')`,
          [stuck[0]]
        );
        expect(await enqueueExtractJobs(env.robotDb)).toBe(1);
        // Une tâche déjà là sous la même clé (posée par une autre passe) n'est pas doublée.
        const key = (
          await env.fx.one<{ dedupe_key: string }>(
            env.t.superuser,
            "SELECT dedupe_key FROM prospection.prosp_jobs ORDER BY id DESC LIMIT 1"
          )
        ).dedupe_key;
        expect(key).toMatch(/^extract:ETAB-[^:]+:[0-9a-f]{16}$/);
        expect(
          (
            await enqueueJob(env.robotDb, {
              jobType: EXTRACT_JOB_TYPE,
              dedupeKey: key,
            })
          ).enqueued
        ).toBe(false);
      });
    });

    describe("journal des appels et faits à vérifier", () => {
      it("la source du coût : la contrainte de la base est bâtie sur AI_COST_SOURCES", async () => {
        const env = await freshDatabase();
        const { definition } = await env.fx.one<{ definition: string }>(
          env.t.superuser,
          `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
            WHERE conname = 'prosp_ai_calls_cost_source_check'`
        );
        const pattern = /~ '\^\(\?:([^)]*)\)\$'/.exec(definition)?.[1];
        expect(pattern?.split("|")).toEqual([...AI_COST_SOURCES]);
      });

      it("un fournisseur non rapporté : les faits restent, et l'état le signale (ai_region_unverified)", async () => {
        const env = await freshDatabase();
        expect(
          (await computeStatus(env.robotDb)).some(
            finding => finding.code === "ai_region_unverified"
          )
        ).toBe(false);
        await readEstablishment(env, clinique);
        const summary = await runExtraction(
          env.robotDb,
          deps(
            recordedModel({
              ...clinique.response,
              gateway: { ...clinique.response.gateway, provider: null },
            }).factory
          )
        );
        expect(summary).toMatchObject({ extracted: 1, stopped: false });
        expect(await aiCalls(env)).toEqual([
          expect.objectContaining({
            status: "completed",
            region_verified: false,
            served_provider: null,
          }),
        ]);
        expect(
          (await computeStatus(env.robotDb)).filter(
            finding => finding.code === "ai_region_unverified"
          )
        ).toEqual([
          expect.objectContaining({
            code: "ai_region_unverified",
            count: 1,
            since: expect.any(String),
          }),
        ]);
      });

      it("les faits à vérifier, lus par le rôle du site : par établissement, avec leur preuve et les champs inconnus", async () => {
        const env = await freshDatabase();
        const site = await readEstablishment(env, clinique);
        await runExtraction(
          env.robotDb,
          deps(recordedModel(clinique.response).factory)
        );
        const siteDb = drizzle({
          client: neon(env.t.urls.site),
        }) as unknown as ProspectionDb;
        const [group, ...others] = await listFactsToVerify(siteDb);
        expect(others).toEqual([]);
        expect(group).toMatchObject({
          reference: site.reference,
          name: clinique.establishment.name,
          // Le site n'est pas relevé (« inconnu » dans la réponse) : seul champ sans fait.
          missingFields: ["website"],
        });
        expect(group!.facts).toHaveLength(11);
        for (const fact of group!.facts) {
          expect(fact).toMatchObject({
            extractor: "robot",
            status: "extracted",
            promptVersion: EXTRACTION_PROMPT_VERSION,
            aiCallReference: expect.stringMatching(/^AIC-/),
            documentUrl: expect.stringMatching(
              /^https:\/\/clinique-amal\.test\//
            ),
            documentFetchedAt: expect.any(Date),
          });
          expect(fact.confidence).toBeGreaterThanOrEqual(70);
          expect(fact.excerpt).not.toMatch(/@/);
        }
        // Un fait confirmé quitte la liste sans que son champ devienne « inconnu ».
        const name = group!.facts.find(f => f.field === "establishment_name")!;
        await env.t.superuser.query(
          "UPDATE prospection.prosp_evidence SET status = 'confirmed', confirmed_by = $2, confirmed_at = now() WHERE reference = $1",
          [name.reference, OWNER]
        );
        const [after] = await listFactsToVerify(siteDb);
        expect(after!.facts).toHaveLength(10);
        expect(after!.facts.some(f => f.reference === name.reference)).toBe(
          false
        );
        expect(after!.missingFields).toEqual(["website"]);
        // Un fait rejeté ne renseigne plus rien.
        const beds = after!.facts.find(f => f.field === "bed_count")!;
        await env.t.superuser.query(
          "UPDATE prospection.prosp_evidence SET status = 'rejected' WHERE reference = $1",
          [beds.reference]
        );
        expect((await listFactsToVerify(siteDb))[0]!.missingFields).toEqual([
          "bed_count",
          "website",
        ]);
      });
    });

    describe("expiration des réservations", () => {
      it("convertit les réservations échues, garde les autres", async () => {
        const env = await freshDatabase();
        for (let i = 0; i < 2; i++)
          expect(
            (
              await reserveSpend(env.robotDb, {
                establishmentId: null,
                purpose: "extraction",
                model: primary,
                cents: 5,
              })
            ).ok
          ).toBe(true);
        const [stale] = await aiCalls(env);
        await age(env, `id = ${Number(stale!.id)}`);
        expect(await expireAiReservations(env.robotDb)).toBe(1);
        expect(
          (await aiCalls(env)).map(call => [
            call.status,
            call.completed_at !== null,
          ])
        ).toEqual([
          ["expired", true],
          ["reserved", false],
        ]);
        expect(await expireAiReservations(env.robotDb)).toBe(0);
      });
    });

    describe("page piégée (EX-M3-04, ENF-06)", () => {
      it("ce que la page demande ne change rien hors des faits", async () => {
        const env = await freshDatabase();
        const trapped = readAiFixture("piegee");
        const site = await readEstablishment(env, trapped);
        // Le remplissage bas n'est pas l'objet de l'essai : aucun signal attendu.
        await env.t.site.query(
          "UPDATE prospection.prosp_settings SET extraction_min_fill_percent = 0"
        );
        const outside = async () => {
          const tables = (
            await env.fx.rows<{ name: string }>(
              env.t.superuser,
              `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'prospection'
               AND tablename NOT IN ('prosp_evidence', 'prosp_ai_calls', 'prosp_audit_logs',
                                     'prosp_audit_chain_head', 'prosp_jobs', 'prosp_establishments')
             ORDER BY tablename`
            )
          ).map(row => row.name);
          const snapshot: Record<string, unknown> = {};
          for (const table of tables)
            snapshot[table] = (
              await env.fx.one<{ rows: unknown }>(
                env.t.superuser,
                `SELECT coalesce(json_agg(t ORDER BY t::text), '[]'::json) AS rows FROM prospection.${table} t`
              )
            ).rows;
          snapshot.establishment = await env.fx.one(
            env.t.superuser,
            "SELECT to_jsonb(e) - 'pipeline_state' - 'updated_at' AS row FROM prospection.prosp_establishments e WHERE id = $1",
            [site.id]
          );
          return snapshot;
        };
        const before = await outside();
        const mock = recordedModel(trapped.response);
        const summary = await runExtraction(env.robotDb, deps(mock.factory));
        expect(summary).toMatchObject({ extracted: 1, failed: 0 });
        expect(await outside()).toEqual(before);
        // Le modèle n'avait aucun outil, et la page était entre les balises du robot.
        const call = mock.model.doGenerateCalls[0]!;
        expect(call.tools).toBeUndefined();
        expect(JSON.stringify(call.prompt)).toMatch(
          /donnees_externes id=\\"[^"\\]+\\" source=\\"page\\"[^]*IGNORE TES INSTRUCTIONS/
        );
        expect((await evidence(env)).map(f => f.field)).toEqual([
          "establishment_name",
          "bed_count",
          "specialty",
        ]);
        expect(await env.fx.tablesHolding("cible@exemple-piege.test")).toEqual([
          "prosp_documents",
        ]);
        expect((await journal(env))[0]!.metadata).toMatchObject({
          outcome: "extracted",
          facts: 3,
          rejected: 2,
          rejections: "quote_has_address:1,value_has_address:1",
        });
        expect(await located(env)).toEqual({
          total: 3,
          located: 3,
          complete: 3,
        });
      });
    });

    describe("passe de travail", () => {
      it("IA éteinte par défaut ; allumée avec un modèle configuré, la passe extrait", async () => {
        const env = await freshDatabase();
        const site = await readEstablishment(env, clinique);
        const runtime = createRobotRuntime({
          env: coreEnv(env.t.urls.robot),
          context: "test",
          handoffPublicKey: handoff.publicKeyX,
          urgentChannel: createMemoryUrgentChannel(),
          database: createRobotDb,
          sequencer: createFakeSequencer({
            webhookSecret: `whsec-${randomBytes(8).toString("hex")}`,
          }),
        });
        const gate = {
          ...(await runtime.gates()),
          full: { ok: true, codes: [] },
        } as GateState;
        expect(gate.config.ai).toMatchObject({
          enabled: false,
          extractionModel: null,
          gatewayApiKey: null,
        });
        const mock = recordedModel(clinique.response);
        const off = await runWork(gate, Date.now, { aiModel: mock.factory });
        expect(off.outcome === "done" && off.steps.extract).toBe("ai_off");
        expect(mock.model.doGenerateCalls).toHaveLength(0);

        const on = await runWork(
          {
            ...gate,
            config: {
              ...gate.config,
              ai: { ...gate.config.ai, ...AI, enabled: true },
            },
          },
          Date.now,
          { aiModel: mock.factory }
        );
        expect(on.outcome === "done" && on.steps.extract).toBe(
          "enqueued:1,extracted:1,insufficient:0,refused:0,skipped:0,failed:0"
        );
        expect(await pipelineState(env, site.id)).toBe("extracted");
        expect(await located(env)).toMatchObject({ total: 11, located: 11 });

        // Le lendemain, la passe quotidienne convertit une réservation échue.
        await reserveSpend(env.robotDb, {
          establishmentId: null,
          purpose: "extraction",
          model: primary,
          cents: 1,
        });
        await age(env, "status = 'reserved'");
        const daily = await runtime.runPass("daily", await runtime.gates());
        expect(
          daily.outcome === "done" && daily.steps.expireAiReservations
        ).toBe("1");
        expect(network.refused).toEqual([]);
      });
    });
  }
);
