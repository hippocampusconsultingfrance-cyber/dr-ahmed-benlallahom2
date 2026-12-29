import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { neon } from "@neondatabase/serverless";
import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-http";
import { PgDialect } from "drizzle-orm/pg-core";
import { TRPCError } from "@trpc/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  clientBriefs,
  contactMessages,
  gdprRequests,
  medicalQuestions,
} from "../../drizzle/schema";
import {
  generateHandoffKeyPair,
  parseHandoffPrivateKey,
} from "../exclusionHandoff";
import {
  liftProspectionStop,
  resolveAlert,
  setProspectionCaps,
  setProspectionSettings,
  stopProspection,
  WEBMAIL_RIGHTS_CONTACT_MESSAGE,
} from "../prospectionAdmin/control";
import { readProspectionAttention } from "../prospectionAdmin/attention";
import { closeCountry } from "../prospectionAdmin/countries";
import {
  cancelImport,
  IMPORT_NOT_CANCELLABLE_MESSAGE,
  importsOverview,
  uploadImport,
} from "../prospectionAdmin/imports";
import type { ProspectionDb } from "../prospectionAdmin/journal";
import { addOpposition } from "../prospectionAdmin/oppositions";
import {
  eraseRights,
  exportRights,
  findRights,
  GDPR_REQUEST_MISMATCH_MESSAGE,
  RIGHTS_LOOKUP_PENDING_MESSAGE,
  RIGHTS_LOOKUP_REQUIRED_MESSAGE,
  rightsLookupResult,
  rightsLookupSilentMessage,
} from "../prospectionAdmin/rights";
import {
  addSource,
  FORBIDDEN_SOURCE_MESSAGE,
  reviewSourceTerms,
} from "../prospectionAdmin/sources";
import {
  ALREADY_HANDED_OFF_MESSAGE,
  countPendingSiteOppositions,
  handOffContactMessage,
  handOffGdprRequest,
  pendingSiteOppositions,
} from "../prospectionAdmin/siteOppositions";
import { readProspectionStatus } from "../prospectionAdmin/status";
import { readProspectionFindings } from "../prospectionAdmin/summary";
import {
  chainHeadFinding,
  importRobotAbsentMessage,
  RIGHTS_EXPORT_NEVER_SEEN_NOTE,
  RIGHTS_EXPORT_PENDING_FILES_NOTE,
  ROBOT_NEVER_SEEN_FINDING,
  STATUS_UNREADABLE_FINDING,
} from "../../shared/prospection/labels";
import { raiseAlert } from "./db/alerts";
import { createRobotDb, type RobotDb } from "./db/client";
import { readGuard } from "./db/guard";
import { fingerprint } from "./exclusion";
import {
  enqueueDataImports,
  refuseFilesOfQuarantinedImports,
  runDataImports,
} from "./imports";
import { createRobotRuntime, runWork, type GateState } from "./runtime";
import { createFakeSequencer } from "./sequencer/fake";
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

useNoNetwork();

// Le bilan quotidien du site lit la base par getDb : ici, la base de test sous le rôle propriétaire.
const siteDb: { current: unknown } = { current: null };
vi.mock("../db", () => ({ getDb: async () => siteDb.current }));

/**
 * L'entrée des données et les commandes de l'onglet Prospection sur un
 * vrai PostgreSQL 16 (design § 7.4, § 7.8, § 7.10, § 8, décision 17
 * point 8) : commandes sous le rôle du site et sous le rôle propriétaire,
 * oppositions reçues par le site, droits des personnes, lecture bornée du
 * bilan quotidien, imports contrôlés (refus du fichier et des lignes,
 * nouveau contrôle par le robot, rien à l'arrêt, texte effacé), effacement
 * du jour 28.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const handoff = generateHandoffKeyPair();
parseHandoffPrivateKey(handoff.privateKeyPkcs8);
const pepper = randomBytes(32);
const OWNER = "user_owner";
const DAY_MS = 86_400_000;

function coreEnv(databaseUrl: string) {
  return {
    ROBOT_ENV: "production",
    ROBOT_DATABASE_URL: databaseUrl,
    ROBOT_EXCLUSION_PEPPER: pepper.toString("base64"),
    ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
    CRON_SECRET: `cron-${randomBytes(24).toString("hex")}`,
  };
}

const FIXTURES = path.resolve(
  import.meta.dirname,
  "../testing/fixtures/robot/csv"
);
const isoDay = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);
/** Un fichier de test, ses dates de collecte posées par rapport à aujourd'hui. */
const fixture = (name: string) =>
  readFileSync(path.join(FIXTURES, name), "utf8")
    .replaceAll("{{recent}}", isoDay(-2))
    .replaceAll("{{old}}", isoDay(-60));

/** Le code et le message d'un refus. */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TRPCError)
      return { code: error.code, message: error.message };
    return {
      code: "database",
      message: error instanceof Error ? error.message : "",
    };
  }
  throw new Error("expected a refusal");
}

describePg(
  "entrée des données et onglet Prospection sur PostgreSQL 16",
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
      const fx = oppositionFixtures({
        superuser: t.superuser,
        robot: t.robot,
        site: t.site,
        pepper,
      });
      await fx.countryRule("FR");
      const siteAs = (url: string) =>
        drizzle({ client: neon(url) }) as unknown as ProspectionDb;
      return {
        t,
        fx,
        site: siteAs(t.urls.site),
        owner: siteAs(t.urls.owner),
        robotDb: createRobotDb(t.urls.robot) as RobotDb,
      };
    }

    function robotOn(t: RobotTestDb) {
      const runtime = createRobotRuntime({
        env: coreEnv(t.urls.robot),
        context: "test",
        handoffPublicKey: handoff.publicKeyX,
        urgentChannel: createMemoryUrgentChannel(),
        database: createRobotDb,
        sequencer: createFakeSequencer({
          webhookSecret: `whsec-${randomBytes(8).toString("hex")}`,
        }),
      });
      return {
        runtime,
        async pass(name: "tick" | "daily") {
          const result = await runtime.runPass(name, await runtime.gates());
          if (result.outcome !== "done")
            throw new Error(`${name} skipped: ${result.reason}`);
          return result.steps;
        },
        /** La passe de travail avec la porte complète tenue pour ouverte (variables du lecteur hors sujet ici). */
        async work() {
          const state = await runtime.gates();
          return runWork({
            ...state,
            full: { ok: true, codes: [] },
          } as GateState);
        },
      };
    }

    const journal = (fx: OppositionFixtures, t: RobotTestDb, action: string) =>
      fx.rows<{
        actor_kind: string;
        entity_ref: string | null;
        metadata: Record<string, unknown>;
      }>(
        t.superuser,
        "SELECT actor_kind, entity_ref, metadata FROM prospection.prosp_audit_logs WHERE action = $1 ORDER BY chain_seq",
        [action]
      );

    describe("commandes, sous le rôle du site et sous le rôle propriétaire", () => {
      it.each(["site", "owner"] as const)(
        "arrêt, levée, plafonds, réglages et fermeture d'un pays écrivent chacun leur ligne de journal (%s)",
        async role => {
          const env = await freshDatabase();
          const { t, fx } = env;
          const db = env[role];
          const actions = async () =>
            (
              await fx.rows<{ action: string }>(
                t.superuser,
                "SELECT action FROM prospection.prosp_audit_logs ORDER BY chain_seq"
              )
            ).map(row => row.action);

          // La base s'installe arrêtée : la levée d'abord, puis un arrêt (un second ne change rien), puis la levée.
          await expect(
            liftProspectionStop(db, {
              openId: OWNER,
              reason: "Levée après installation",
            })
          ).resolves.toEqual({ changed: true });
          await expect(
            stopProspection(db, { openId: OWNER, reason: "Arrêt pour essai" })
          ).resolves.toEqual({
            changed: true,
          });
          await expect(
            stopProspection(db, { openId: OWNER, reason: "Arrêt en double" })
          ).resolves.toEqual({
            changed: false,
          });
          await expect(
            liftProspectionStop(db, {
              openId: OWNER,
              reason: "Levée après vérification",
            })
          ).resolves.toEqual({ changed: true });
          await setProspectionCaps(db, {
            openId: OWNER,
            monthlyCapCents: 5_000,
            dailyCapCents: 500,
            establishmentCapCents: 50,
            softCapPercent: 80,
          });
          expect(
            await refusal(
              setProspectionSettings(db, {
                openId: OWNER,
                rightsContactEmail: "droits@gmail.com",
              })
            )
          ).toEqual({
            code: "BAD_REQUEST",
            message: WEBMAIL_RIGHTS_CONTACT_MESSAGE,
          });
          await setProspectionSettings(db, {
            openId: OWNER,
            rightsContactEmail: "droits@cabinet-exemple.fr",
            infoDeadlineDays: 28,
          });
          expect(await actions()).toEqual([
            "stop_lifted",
            "stop_triggered",
            "stop_lifted",
            "caps_changed",
            "settings_changed",
          ]);
          expect(
            await fx.one(
              t.superuser,
              "SELECT general_stop, monthly_cap_cents, rights_contact_email FROM prospection.prosp_settings WHERE id = 1"
            )
          ).toEqual({
            general_stop: false,
            monthly_cap_cents: 5_000,
            rights_contact_email: "droits@cabinet-exemple.fr",
          });
          // Les lignes du site sont celles d'un administrateur, sans adresse.
          for (const line of await journal(fx, t, "settings_changed")) {
            expect(line.actor_kind).toBe("admin");
            expect(JSON.stringify(line.metadata)).not.toContain("@");
          }

          // Fermer le pays : les messages approuvés sont annulés, les messages en file ou poussés alertent.
          const approvedContact = await fx.contact();
          const approved = await fx.pushedMessage(approvedContact, "draft");
          await fx.asReplica(
            "UPDATE prospection.prosp_messages SET status = 'approved' WHERE id = $1",
            [approved.id]
          );
          const pushed = await fx.pushedMessage(await fx.contact());
          await closeCountry(db, {
            openId: OWNER,
            jurisdiction: "FR",
            reason: "Avis juridique en attente pour la France",
          });
          expect(
            await fx.rows(
              t.superuser,
              "SELECT id, status FROM prospection.prosp_messages WHERE id IN ($1, $2) ORDER BY id",
              [approved.id, pushed.id]
            )
          ).toEqual([
            { id: approved.id, status: "cancelled" },
            { id: pushed.id, status: "pushed" },
          ]);
          expect(
            await fx.rows(
              t.superuser,
              "SELECT kind FROM prospection.prosp_alerts WHERE kind = 'country_closed_pushed_messages'"
            )
          ).toHaveLength(1);
          expect((await actions()).at(-1)).toBe("country_closed");
          expect(
            await fx.one(
              t.superuser,
              "SELECT status FROM prospection.v_current_country_rules WHERE jurisdiction = 'FR'"
            )
          ).toEqual({ status: "blocked" });
        }
      );
    });

    describe("oppositions reçues par le site et droits des personnes", () => {
      let env: Awaited<ReturnType<typeof freshDatabase>>;
      let robot: ReturnType<typeof robotOn>;

      beforeAll(async () => {
        env = await freshDatabase();
        robot = robotOn(env.t);
        const ownerDb = drizzle({ client: neon(env.t.urls.owner) });
        await ownerDb.insert(gdprRequests).values([
          {
            trackingId: "G100OPPO",
            name: "A",
            email: "oppo@clinique-site.fr",
            requestType: "objection",
          },
          {
            trackingId: "G101EFFA",
            name: "B",
            email: "effa@clinique-site.fr",
            requestType: "deletion",
          },
          {
            trackingId: "G102ACCE",
            name: "C",
            email: "acce@clinique-site.fr",
            requestType: "access",
          },
          {
            trackingId: "G103LIMI",
            name: "D",
            email: "limi@clinique-site.fr",
            requestType: "restriction",
            status: "completed",
          },
          // Une demande close d'un patient (autre écriture de l'adresse) : rien à transmettre d'office.
          {
            trackingId: "G106PATI",
            name: "P",
            email: "Patient@Clinique-Site.fr.",
            requestType: "deletion",
            status: "completed",
          },
        ]);
        await ownerDb.insert(medicalQuestions).values({
          trackingId: "QMED106",
          firstName: "P",
          lastName: "Test",
          email: "patient@clinique-site.fr",
          phone: "+33611111111",
          question: "Question santé",
        });
        await ownerDb.insert(contactMessages).values({
          trackingId: "C200STOP",
          name: "E",
          email: "stop@clinique-site.fr",
          message: "Merci de ne plus m'écrire.",
        });
      });

      it("transmet une demande RGPD (G…) et un message de contact (C…), une fois ; compte le reste", async () => {
        const { t, fx, owner } = env;
        // G100 (opposition), G101 (suppression) et G103 (limitation, close dans l'onglet RGPD
        // mais jamais transmise) ; l'accès G102 n'est pas une opposition ; G106, d'un patient,
        // est listée à part.
        expect(await countPendingSiteOppositions(owner)).toBe(3);
        expect((await pendingSiteOppositions(owner)).patient).toEqual({
          count: 1,
          items: [expect.objectContaining({ trackingId: "G106PATI" })],
        });
        await expect(
          handOffGdprRequest(owner, {
            openId: OWNER,
            trackingId: "G100OPPO",
            handoffPublicKey: handoff.publicKeyX,
          })
        ).resolves.toEqual({ handedOff: true, sourceRef: "G100OPPO" });
        await expect(
          handOffContactMessage(owner, {
            openId: OWNER,
            trackingId: "C200STOP",
            handoffPublicKey: handoff.publicKeyX,
          })
        ).resolves.toEqual({ handedOff: true, sourceRef: "C200STOP" });
        // G101 et G103 restent à transmettre.
        expect(await countPendingSiteOppositions(owner)).toBe(2);
        await robot.pass("tick");
        expect(
          await fx.rows(
            t.superuser,
            "SELECT source_ref, reason, origin FROM prospection.prosp_suppressions ORDER BY id"
          )
        ).toEqual([
          {
            source_ref: "G100OPPO",
            reason: "opposition",
            origin: "site_gdpr_request",
          },
          {
            source_ref: "C200STOP",
            reason: "opposition",
            origin: "site_contact_message",
          },
        ]);
        // Inscrite par le robot, la demande reste « déjà transmise ».
        expect(
          await refusal(
            handOffGdprRequest(owner, {
              openId: OWNER,
              trackingId: "G100OPPO",
              handoffPublicKey: handoff.publicKeyX,
            })
          )
        ).toEqual({ code: "CONFLICT", message: ALREADY_HANDED_OFF_MESSAGE });
        expect(await fx.tablesHolding("oppo@clinique-site.fr")).toEqual([]);
      });

      it("une adresse déjà exclue, transmise sous une seconde référence, reste « déjà transmise » après le tick", async () => {
        const { t, fx, owner } = env;
        await drizzle({ client: neon(t.urls.owner) })
          .insert(gdprRequests)
          .values({
            trackingId: "G105OPPO",
            name: "F",
            email: "Oppo@Clinique-Site.fr",
            requestType: "objection",
          });
        const before = await countPendingSiteOppositions(owner);
        await expect(
          handOffGdprRequest(owner, {
            openId: OWNER,
            trackingId: "G105OPPO",
            handoffPublicKey: handoff.publicKeyX,
          })
        ).resolves.toEqual({ handedOff: true, sourceRef: "G105OPPO" });
        await robot.pass("tick");
        // Rien de nouveau dans la liste (ON CONFLICT DO NOTHING), boîte de dépôt vidée :
        // seule la ligne de journal de la transmission porte encore la référence.
        expect(
          await fx.rows(
            t.superuser,
            "SELECT source_ref FROM prospection.prosp_suppressions WHERE source_ref = 'G105OPPO'"
          )
        ).toEqual([]);
        expect(await countPendingSiteOppositions(owner)).toBe(before - 1);
        expect(
          await refusal(
            handOffGdprRequest(owner, {
              openId: OWNER,
              trackingId: "G105OPPO",
              handoffPublicKey: handoff.publicKeyX,
            })
          )
        ).toEqual({ code: "CONFLICT", message: ALREADY_HANDED_OFF_MESSAGE });
      });

      it("recherche : contact, provenance, messages et événements ; la liste d'exclusion répond au tick suivant", async () => {
        const { t, fx, owner } = env;
        const person = await fx.contact({
          email: "rights@clinique-droits.fr",
          domain: "clinique-droits.fr",
        });
        const message = await fx.pushedMessage(person);
        await fx.asReplica(
          `INSERT INTO prospection.prosp_message_events (provider_event_id, message_id, event_type, occurred_at, via)
         VALUES ($2, $1, 'delivered', now(), 'webhook')`,
          [message.id, `evt-${message.reference}`]
        );
        // Une autre adresse s'est opposée : inscrite au tick, son contact éventuel effacé.
        await addOpposition(owner, {
          openId: OWNER,
          isOwner: true,
          value: "opposee@clinique-autre.fr",
          reason: "opposition",
          handoffPublicKey: handoff.publicKeyX,
        });
        // Un établissement entier exclu : le domaine d'une troisième personne.
        await addOpposition(owner, {
          openId: OWNER,
          isOwner: true,
          value: "etablissement-exclu.fr",
          reason: "refusal",
          handoffPublicKey: handoff.publicKeyX,
        });
        await robot.pass("tick");

        const found = await findRights(owner, {
          openId: OWNER,
          email: "Rights@Clinique-Droits.fr",
          handoffPublicKey: handoff.publicKeyX,
        });
        expect(found.contacts).toHaveLength(1);
        expect(found.contacts[0]).toMatchObject({
          reference: person.reference,
          email: "rights@clinique-droits.fr",
          establishment: { jurisdiction: "FR" },
          provenance: {
            source: "Liste officielle",
            sourceKind: "official_list",
          },
          messages: [{ reference: message.reference, status: "pushed" }],
          events: [{ message: message.reference, type: "delivered" }],
        });
        expect(found.lookupReference).toMatch(/^RGT-/);
        const opposed = await findRights(owner, {
          openId: OWNER,
          email: "opposee@clinique-autre.fr",
          handoffPublicKey: handoff.publicKeyX,
        });
        expect(opposed.contacts).toEqual([]);
        const domainOnly = await findRights(owner, {
          openId: OWNER,
          email: "quelquun@etablissement-exclu.fr",
          handoffPublicKey: handoff.publicKeyX,
        });
        for (const lookupReference of [
          found.lookupReference!,
          opposed.lookupReference!,
          domainOnly.lookupReference!,
        ])
          await expect(
            rightsLookupResult(owner, { lookupReference })
          ).resolves.toMatchObject({
            state: "en_cours",
            suppressions: [],
          });

        const steps = await robot.pass("tick");
        expect(steps.rights).toBe("processed:3");
        await expect(
          rightsLookupResult(owner, { lookupReference: found.lookupReference! })
        ).resolves.toEqual({
          state: "traité",
          suppressions: [],
          unreadable: false,
          robot: null,
        });
        const answer = await rightsLookupResult(owner, {
          lookupReference: opposed.lookupReference!,
        });
        expect(answer.state).toBe("traité");
        expect(answer.suppressions).toEqual([
          expect.objectContaining({
            reference: expect.stringMatching(/^OPP-/),
            scope: "email",
            reason: "opposition",
            origin: "admin_manual",
          }),
        ]);
        // L'exclusion du domaine de l'établissement est rendue comme telle, et laissée hors de l'export.
        const domainAnswer = await rightsLookupResult(owner, {
          lookupReference: domainOnly.lookupReference!,
        });
        expect(domainAnswer.suppressions).toEqual([
          expect.objectContaining({
            scope: "domain",
            reason: "refusal",
            origin: "admin_manual",
          }),
        ]);
        const domainExport = JSON.parse(
          (
            await exportRights(owner, {
              openId: OWNER,
              email: "quelquun@etablissement-exclu.fr",
              lookupReference: domainOnly.lookupReference!,
            })
          ).content
        ) as { listeExclusion: unknown };
        expect(domainExport.listeExclusion).toEqual([]);
        // L'adresse scellée est effacée une fois la recherche traitée ; le journal n'a que la référence.
        expect(
          await fx.one(
            t.superuser,
            "SELECT sealed_address FROM prospection.prosp_rights_lookups WHERE reference = $1",
            [opposed.lookupReference]
          )
        ).toEqual({ sealed_address: null });
        expect(
          (await journal(fx, t, "rights_lookup")).map(line => line.entity_ref)
        ).toEqual([
          found.lookupReference,
          opposed.lookupReference,
          domainOnly.lookupReference,
        ]);
        expect(await fx.tablesHolding("opposee@clinique-autre.fr")).toEqual([]);

        // L'export remis à la personne : en français, avec le corps des messages et les pages lues de son employeur.
        await t.superuser.query(
          `INSERT INTO prospection.prosp_documents
             (establishment_id, url, final_url, domain, access_decision, fetched_at, text_purge_at)
           VALUES ($1, 'https://clinique-droits.fr/equipe', 'https://www.clinique-droits.fr/equipe', 'clinique-droits.fr',
                   'allowed', now() - interval '10 days', now() + interval '80 days'),
                  ($1, 'https://clinique-droits.fr/ancienne', NULL, 'clinique-droits.fr',
                   'allowed', now() - interval '120 days', now() - interval '30 days')`,
          [person.establishmentId]
        );
        const exported = await exportRights(owner, {
          openId: OWNER,
          email: "rights@clinique-droits.fr",
          lookupReference: found.lookupReference!,
        });
        const answerFile = JSON.parse(exported.content) as {
          adresse: string;
          contacts: Array<Record<string, unknown>>;
          listeExclusion: unknown;
        };
        expect(answerFile.adresse).toBe("rights@clinique-droits.fr");
        expect(answerFile.contacts).toHaveLength(1);
        expect(answerFile.contacts[0]).toMatchObject({
          reference: person.reference,
          adresse: "rights@clinique-droits.fr",
          etablissement: {
            pays: "FR",
            pagesLuesCes90DerniersJours: [
              {
                adresse: "https://clinique-droits.fr/equipe",
                adresseFinale: "https://www.clinique-droits.fr/equipe",
                luLe: expect.any(String),
              },
            ],
          },
          provenance: {
            source: "Liste officielle",
            typeDeSource: "Liste officielle",
          },
          messages: [
            {
              reference: message.reference,
              objet: "Objet du message",
              corps: "Corps du message.",
            },
          ],
          evenements: [{ message: message.reference }],
        });
        expect(Object.keys(answerFile.contacts[0]!)).not.toContain("email");
        expect(answerFile.listeExclusion).toEqual([]);
        expect(
          (await journal(fx, t, "rights_exported")).map(line => line.entity_ref)
        ).toEqual([domainOnly.lookupReference, found.lookupReference]);
      });

      it("effacer ne laisse que l'empreinte, les condensés et les références, même à l'arrêt", async () => {
        const { t, fx, owner } = env;
        const person = await fx.contact({
          email: "efface@clinique-efface.fr",
          domain: "clinique-efface.fr",
        });
        const draft = await fx.pushedMessage(person, "draft");
        const { body_sha256: hash } = await fx.one<{ body_sha256: string }>(
          t.superuser,
          "SELECT body_sha256 FROM prospection.prosp_messages WHERE id = $1",
          [draft.id]
        );
        await drizzle({ client: neon(t.urls.owner) })
          .insert(gdprRequests)
          .values({
            trackingId: "G104EFFC",
            name: "G",
            email: "efface@clinique-efface.fr",
            requestType: "deletion",
          });
        const pendingBefore = await countPendingSiteOppositions(owner);
        await stopProspection(owner, {
          openId: OWNER,
          reason: "Arrêt pendant l'effacement",
        });
        // La demande G101 porte sur une autre adresse : refusée, rien n'est transmis.
        expect(
          await refusal(
            eraseRights(owner, {
              openId: OWNER,
              email: "efface@clinique-efface.fr",
              gdprRequestReference: "G101EFFA",
              handoffPublicKey: handoff.publicKeyX,
            })
          )
        ).toEqual({
          code: "BAD_REQUEST",
          message: GDPR_REQUEST_MISMATCH_MESSAGE,
        });
        await expect(
          eraseRights(owner, {
            openId: OWNER,
            email: "efface@clinique-efface.fr",
            gdprRequestReference: "G104EFFC",
            handoffPublicKey: handoff.publicKeyX,
          })
        ).resolves.toEqual({ requested: true, override: false });
        // La demande de cette adresse est transmise : elle quitte la liste à transmettre.
        expect(await countPendingSiteOppositions(owner)).toBe(
          pendingBefore - 1
        );
        await robot.pass("tick");
        expect(await fx.tablesHolding("efface@clinique-efface.fr")).toEqual([]);
        expect(
          await fx.one(
            t.superuser,
            "SELECT status, email, first_name, email_fingerprint FROM prospection.prosp_contacts WHERE id = $1",
            [person.id]
          )
        ).toEqual({
          status: "erased",
          email: null,
          first_name: null,
          email_fingerprint: null,
        });
        const message = await fx.one<{
          status: string;
          body: string;
          body_sha256: string;
        }>(
          t.superuser,
          "SELECT status, body, body_sha256 FROM prospection.prosp_messages WHERE id = $1",
          [draft.id]
        );
        // Le contenu est remplacé par une marque ; son condensé reste (OD-27).
        expect(message).toEqual({
          status: "cancelled",
          body: "[contenu effacé]",
          body_sha256: hash,
        });
        expect(
          await fx.one(
            t.superuser,
            "SELECT reason, origin, source_ref, fingerprint FROM prospection.prosp_suppressions WHERE source_ref = 'G104EFFC'"
          )
        ).toEqual({
          reason: "erasure",
          origin: "rights_request",
          source_ref: "G104EFFC",
          fingerprint: fingerprint(
            pepper,
            "email",
            "efface@clinique-efface.fr"
          ),
        });
        await liftProspectionStop(owner, {
          openId: OWNER,
          reason: "Levée après l'effacement",
        });
      });
    });

    describe("lecture du bilan quotidien", () => {
      it("tient sous statement_timeout : un pg_sleep glissé dans le lot est coupé", async () => {
        const { t } = await freshDatabase();
        const owner = drizzle({ client: neon(t.urls.owner) });
        siteDb.current = owner;
        // L'état précalculé jamais écrit (robot jamais passé), à l'arrêt de l'installation : aucun constat.
        expect(await readProspectionFindings(new Date())).toEqual({
          findings: [],
          anchor: null,
        });
        siteDb.current = new Proxy(owner, {
          get(target, property, receiver) {
            if (property === "batch")
              return (queries: Parameters<typeof owner.batch>[0]) =>
                target.batch([
                  queries[0],
                  target.execute(sql`SELECT pg_sleep(5)`),
                  ...queries.slice(1),
                ] as unknown as Parameters<typeof owner.batch>[0]);
            return Reflect.get(target, property, receiver);
          },
        });
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const started = Date.now();
        expect(
          await readProspectionFindings(new Date(), { timeoutMs: 10_000 })
        ).toEqual({ findings: [STATUS_UNREADABLE_FINDING], anchor: null });
        expect(Date.now() - started).toBeLessThan(4_500);
        siteDb.current = null;
      });

      it.each(["site", "owner"] as const)(
        "robot jamais passé : la tête actuelle du journal sert d'ancre au bilan et à l'onglet ; une alerte ouverte fait dire « jamais vu » sous l'arrêt ; puis la tête relevée par la passe quotidienne est un constat (%s)",
        async role => {
          const env = await freshDatabase();
          const { t, fx, owner } = env;
          const db = env[role];
          siteDb.current = db;
          const liveHead = async () =>
            (
              await fx.one<{ head: string }>(
                t.superuser,
                "SELECT left(last_hash, 16) AS head FROM prospection.prosp_audit_chain_head WHERE id = 1"
              )
            ).head;
          // Une opposition transmise par le site : sa ligne de journal est chaînée, sans le robot.
          await addOpposition(owner, {
            openId: OWNER,
            isOwner: true,
            value: "ancre@clinique-ancre.fr",
            reason: "opposition",
            handoffPublicKey: handoff.publicKeyX,
          });
          const head = await liveHead();
          expect(head).toMatch(/^[0-9a-f]{16}$/);
          // À l'arrêt de l'installation, « jamais vu » n'est pas un constat : l'ancre est là, seule.
          expect(await readProspectionFindings(new Date())).toEqual({
            findings: [],
            anchor: chainHeadFinding(head),
          });
          expect(
            (await readProspectionStatus(db, { isOwner: true })).robot.chainHead
          ).toEqual({ head, source: "live" });

          // Arrêt levé, robot toujours jamais vu : le propriétaire attend le robot, le constat part ;
          // l'arrêt de nouveau posé, il se tait (l'arrêt se lit dans le même lot, sous les deux rôles).
          await liftProspectionStop(owner, {
            openId: OWNER,
            reason: "Levée pour lire le bilan",
          });
          expect(await readProspectionFindings(new Date())).toEqual({
            findings: [ROBOT_NEVER_SEEN_FINDING],
            anchor: chainHeadFinding(await liveHead()),
          });
          await stopProspection(owner, {
            openId: OWNER,
            reason: "Arrêt après la lecture du bilan",
          });
          expect((await readProspectionFindings(new Date())).findings).toEqual(
            []
          );

          // Robot déployé qui refuse de démarrer (rôle refusé, avant tout battement) : son alerte ouverte
          // fait partir « robot jamais vu » sous l'arrêt ; close, il se tait. L'alerte de l'arrêt général,
          // ouverte par l'arrêt ci-dessus, ne compte pas.
          expect(
            await fx.rows(
              t.superuser,
              "SELECT kind FROM prospection.prosp_alerts WHERE resolved_at IS NULL"
            )
          ).toEqual([{ kind: "general_stop" }]);
          await raiseAlert(env.robotDb, {
            kind: "role_check_failed",
            dedupeKey: "role_check_failed",
            details: { codes: "role_superuser" },
          });
          expect((await readProspectionFindings(new Date())).findings).toEqual([
            ROBOT_NEVER_SEEN_FINDING,
          ]);
          const { reference: refusedStart } = await fx.one<{
            reference: string;
          }>(
            t.superuser,
            "SELECT reference FROM prospection.prosp_alerts WHERE kind = 'role_check_failed' AND resolved_at IS NULL"
          );
          await resolveAlert(owner, { openId: OWNER, reference: refusedStart });
          expect((await readProspectionFindings(new Date())).findings).toEqual(
            []
          );

          // La passe quotidienne relève sa tête : c'est un constat, qui part chaque jour, même quand le journal avance ensuite.
          const robot = robotOn(t);
          await robot.pass("tick");
          await robot.pass("daily");
          const { relayed } = await fx.one<{ relayed: string }>(
            t.superuser,
            "SELECT chain_head AS relayed FROM prospection.prosp_status WHERE id = 1"
          );
          await addOpposition(owner, {
            openId: OWNER,
            isOwner: true,
            value: "suite@clinique-ancre.fr",
            reason: "opposition",
            handoffPublicKey: handoff.publicKeyX,
          });
          expect(await liveHead()).not.toBe(relayed);
          const { findings, anchor } = await readProspectionFindings(
            new Date()
          );
          expect(findings).toContain(chainHeadFinding(relayed));
          expect(findings).not.toContain(chainHeadFinding(await liveHead()));
          expect(anchor).toBeNull();
          expect(findings).not.toContain(ROBOT_NEVER_SEEN_FINDING);
          expect(
            (await readProspectionStatus(db, { isOwner: true })).robot.chainHead
          ).toEqual({ head: relayed, source: "daily_pass" });
          siteDb.current = null;
        }
      );
    });

    describe("bilan quotidien après les passes du robot", () => {
      it("lit l'état précalculé, la tête de chaîne et les oppositions en attente (URGENT à 7 jours)", async () => {
        const { t, fx, owner } = await freshDatabase();
        const robot = robotOn(t);
        await robot.pass("tick");
        await robot.pass("daily");
        siteDb.current = drizzle({ client: neon(t.urls.site) });
        const quiet = await readProspectionFindings(new Date());
        expect(quiet.findings.join("\n")).not.toMatch(
          /robot (silencieux|jamais vu)|passe quotidienne/
        );
        // Installé à l'arrêt : le constat de l'état précalculé le dit.
        expect(
          quiet.findings.some(finding =>
            /^Prospection : arrêt général/.test(finding)
          )
        ).toBe(true);
        // La tête relevée par la passe quotidienne est le dernier constat (le bilan part chaque jour) ; pas d'ancre.
        expect(quiet.findings.at(-1)).toMatch(
          /^Prospection : tête de la chaîne du journal [0-9a-f]{16}\.$/
        );
        expect(quiet.anchor).toBeNull();
        // Deux oppositions transmises que le robot n'a pas encore reprises : 2 h et 8 jours.
        for (const value of ["un@clinique-bilan.fr", "deux@clinique-bilan.fr"])
          await addOpposition(owner, {
            openId: OWNER,
            isOwner: true,
            value,
            reason: "opposition",
            handoffPublicKey: handoff.publicKeyX,
          });
        await fx.asReplica(
          `UPDATE prospection.prosp_suppression_inbox
           SET created_at = CASE WHEN id = (SELECT min(id) FROM prospection.prosp_suppression_inbox)
                                 THEN now() - interval '8 days' ELSE now() - interval '2 hours' END`
        );
        const { findings } = await readProspectionFindings(new Date());
        expect(findings.at(-1)).toBe(
          "URGENT Prospection : 2 oppositions transmises par le site en attente depuis 8 jours."
        );
        await fx.asReplica(
          "UPDATE prospection.prosp_suppression_inbox SET created_at = now() - interval '2 hours'"
        );
        expect(
          (await readProspectionFindings(new Date())).findings.at(-1)
        ).toBe(
          "Prospection : 2 oppositions transmises par le site en attente depuis 2 heures."
        );
        siteDb.current = null;
      });
    });

    describe("panneau « À traiter — prospection »", () => {
      it("lit tout sur PostgreSQL : établissement déjà client avec un message en cours, brouillon, écarts de rapprochement", async () => {
        const { t, fx, owner } = await freshDatabase();
        const client = await fx.contact({
          domain: "clinique-cliente.fr",
          email: "direction@clinique-cliente.fr",
        });
        await fx.pushedMessage(client);
        await fx.pushedMessage(await fx.contact(), "draft");
        await drizzle({ client: neon(t.urls.owner) })
          .insert(clientBriefs)
          .values({
            briefId: "BRF-ATTENTION1",
            organizationName: "Clinique cliente",
            contactName: "Contact",
            email: "rh@Clinique-Cliente.fr",
            targetEnvironment: "Clinique",
            specialtyNeeded: "Néphrologie",
            country: "FR",
          });
        const gaps = [
          {
            gap_key: "missing_at_sequencer:MSG-A",
            kind: "missing_at_sequencer",
          },
          { gap_key: "text_mismatch:MSG-B", kind: "text_mismatch" },
        ];
        await fx.asReplica(
          `INSERT INTO prospection.prosp_reconciliation_runs (reference, trigger, finished_at, outcome, gaps)
           VALUES (prospection.new_reference('REC-'), 'daily', now(), 'gap', $1::jsonb)`,
          [JSON.stringify(gaps)]
        );
        await fx.asReplica(
          `INSERT INTO prospection.prosp_reconciliation_acks (gap_key, gap_kind, entity_ref, run_id, reason, acknowledged_by)
           SELECT 'text_mismatch:MSG-B', 'text_mismatch', 'MSG-B', max(id), 'Écart vu chez le séquenceur', 'admin:test'
           FROM prospection.prosp_reconciliation_runs`
        );
        const attention = await readProspectionAttention(owner);
        expect(attention).toMatchObject({
          installed: true,
          stop: { active: true },
          drafts: { count: 1 },
          quarantinedJobs: 0,
          inbox: { pending: 0, oldestAt: null },
          siteOppositionsPending: 0,
          knownClientActive: 1,
          contactsNearDeadline: 0,
          reconciliation: { outcome: "gap", unacknowledgedGaps: 1 },
        });
      });
    });

    describe("imports contrôlés", () => {
      let env: Awaited<ReturnType<typeof freshDatabase>>;
      let robot: ReturnType<typeof robotOn>;
      let source: string;

      beforeAll(async () => {
        env = await freshDatabase();
        robot = robotOn(env.t);
        const { t, fx, owner } = env;
        // Émirats et Maroc : pays ouverts où les noms de personnes ne sont pas permis.
        for (const jurisdiction of ["AE", "MA"])
          await t.site.query(
            `INSERT INTO prospection.prosp_country_rules
             (jurisdiction, version, status, b2b_email_regime, generic_email_allowed, names_allowed,
              legal_note, reviewed_by, reviewed_at, created_by)
           VALUES ($1, 1, 'active', 'opt_out_with_info', true, false, 'Note juridique de test', 'admin:test', now(), 'admin:test')`,
            [jurisdiction]
          );
        ({ reference: source } = await addSource(owner, {
          openId: OWNER,
          name: "Liste officielle de test",
          kind: "official_list",
          publicLabel: "Liste officielle",
          licenseTerms: "Licence ouverte",
        }));
        // Le robot en service (un tick l'a vu battre) : les fichiers de données sont acceptés.
        await robot.pass("tick");
        // Une adresse et un domaine déjà exclus.
        await fx.asReplica(
          `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, domain, reason, origin)
         VALUES (prospection.new_reference('OPP-'), 'email', $1, NULL, 'opposition', 'admin_manual'),
                (prospection.new_reference('OPP-'), 'domain', $2, 'exclu.fr', 'opposition', 'admin_manual')`,
          [
            fingerprint(pepper, "email", "oppose@centre-exemple.fr"),
            fingerprint(pepper, "domain", "exclu.fr"),
          ]
        );
      });

      const upload = (
        kind: "establishments" | "contacts",
        csvText: string,
        sourceReference = source
      ) =>
        uploadImport(env.owner, {
          openId: OWNER,
          kind,
          sourceReference,
          csvText,
        });
      const file = (reference: string) =>
        env.fx.one<{
          status: string;
          csv_text: string | null;
          row_count: number | null;
          accepted_count: number | null;
          refusal_summary: Record<string, number> | null;
        }>(
          env.t.superuser,
          "SELECT status, csv_text, row_count, accepted_count, refusal_summary FROM prospection.prosp_import_files WHERE reference = $1",
          [reference]
        );

      it("refuse à l'envoi : source inconnue, conditions non vérifiées, nom de source évoquant des candidats", async () => {
        const { owner } = env;
        expect(
          await refusal(
            upload(
              "establishments",
              fixture("establishments.csv"),
              "SRC-ZZZZZZZZZZZZ"
            )
          )
        ).toMatchObject({
          code: "BAD_REQUEST",
          message: expect.stringContaining("Source inconnue"),
        });
        expect(
          await refusal(upload("establishments", fixture("establishments.csv")))
        ).toMatchObject({
          code: "BAD_REQUEST",
          message: expect.stringContaining(
            "Conditions de la source non vérifiées"
          ),
        });
        for (const name of [
          "Fichier CV",
          "Liste des candidats",
          "Export LinkedIn",
        ])
          expect(
            await refusal(
              addSource(owner, {
                openId: OWNER,
                name,
                kind: "manual_list",
                publicLabel: "Liste",
                licenseTerms: "Licence",
              })
            )
          ).toEqual({ code: "BAD_REQUEST", message: FORBIDDEN_SOURCE_MESSAGE });
        await reviewSourceTerms(owner, {
          openId: OWNER,
          reference: source,
          termsOk: true,
        });
        expect(
          await refusal(
            upload("establishments", fixture("forbidden-source-cell.csv"))
          )
        ).toMatchObject({
          code: "BAD_REQUEST",
        });
        expect(
          await refusal(upload("contacts", fixture("no-source-column.csv")))
        ).toMatchObject({
          code: "BAD_REQUEST",
          message: expect.stringContaining("Colonne « source » manquante"),
        });
      });

      it("rien n'entre à l'arrêt ; levé, chaque ligne est contrôlée et le texte du fichier effacé", async () => {
        const { t, fx, owner } = env;
        const { reference: establishments } = await upload(
          "establishments",
          fixture("establishments.csv")
        );
        await stopProspection(owner, {
          openId: OWNER,
          reason: "Arrêt avant import",
        });
        expect(await robot.work()).toMatchObject({
          outcome: "skipped",
          reason: "general_stop",
        });
        expect((await file(establishments)).status).toBe("uploaded");
        await liftProspectionStop(owner, {
          openId: OWNER,
          reason: "Levée pour l'import",
        });

        const done = await robot.work();
        expect(done).toMatchObject({ outcome: "done" });
        expect(done.outcome === "done" && done.steps.dataImports).toBe(
          "enqueued:1,done:1,refused:0,pending:0,failed:0"
        );
        expect(await file(establishments)).toEqual({
          status: "done",
          csv_text: null,
          row_count: 9,
          accepted_count: 4,
          refusal_summary: {
            type_not_legal_entity: 1,
            duplicate_domain: 1,
            source_mismatch: 1,
            domain_excluded: 1,
            domain_webmail: 1,
          },
        });
        expect(
          (
            await fx.rows<{ primary_domain: string }>(
              t.superuser,
              "SELECT primary_domain FROM prospection.prosp_establishments ORDER BY primary_domain"
            )
          ).map(row => row.primary_domain)
        ).toEqual(
          expect.arrayContaining([
            "centre-exemple.fr",
            "clinique-dubai.ae",
            "clinique-rabat.ma",
            "clinique-tests.fr",
          ])
        );

        const { reference: contacts } = await upload(
          "contacts",
          fixture("contacts.csv")
        );
        await runDataImports(env.robotDb, { pepper });
        expect(await file(contacts)).toEqual({
          status: "done",
          csv_text: null,
          row_count: 12,
          accepted_count: 3,
          refusal_summary: {
            too_many_contacts: 1,
            collected_at_missing: 1,
            generic_with_names: 1,
            source_mismatch: 1,
            contact_excluded: 1,
            too_old_to_inform: 1,
            names_not_allowed: 2,
            establishment_unknown: 1,
          },
        });
        expect(await fx.tablesHolding("oppose@centre-exemple.fr")).toEqual([]);
        expect(await fx.tablesHolding("direction@clinique-dubai.ae")).toEqual(
          []
        );
        const [processed] = await journal(fx, t, "import_processed");
        expect(processed).toMatchObject({
          actor_kind: "robot",
          entity_ref: establishments,
        });
      });

      it("le robot contrôle de nouveau le fichier : un texte modifié après l'envoi est refusé en entier", async () => {
        const { t, fx } = env;
        const text = fixture("establishments.csv").replaceAll(
          "clinique-tests.fr",
          "clinique-neuve.fr"
        );
        const { reference } = await upload("establishments", text);
        await fx.asReplica(
          "UPDATE prospection.prosp_import_files SET csv_text = replace(csv_text, 'Liste officielle de test;Centre Exemple', 'Export LinkedIn;Centre Exemple') WHERE reference = $1",
          [reference]
        );
        const before = await fx.one<{ count: number }>(
          t.superuser,
          "SELECT count(*)::int AS count FROM prospection.prosp_establishments"
        );
        await runDataImports(env.robotDb, { pepper });
        expect(await file(reference)).toMatchObject({
          status: "refused",
          csv_text: null,
          refusal_summary: { source_name_forbidden: 1 },
        });
        expect(
          await fx.one(
            t.superuser,
            "SELECT count(*)::int AS count FROM prospection.prosp_establishments"
          )
        ).toEqual(before);
        expect(
          await fx.rows(
            t.superuser,
            "SELECT kind FROM prospection.prosp_alerts WHERE kind = 'import_refused' AND entity_ref = $1",
            [reference]
          )
        ).toHaveLength(1);
        expect(
          (await journal(fx, t, "import_refused")).at(-1)?.entity_ref
        ).toBe(reference);
      });

      it("l'arrêt posé entre deux paquets de 100 lignes interrompt l'import ; repris après la levée, sans rien compter deux fois", async () => {
        const { t, fx, owner } = env;
        const lines = Array.from(
          { length: 150 },
          (_, index) =>
            `Liste officielle de test;Clinique Arrêt ${index};clinique;FR;Lyon;clinique-arret-${index}.fr`
        );
        const { reference } = await upload(
          "establishments",
          ["source;nom;type;pays;ville;domaine", ...lines].join("\n")
        );
        const imported = async () =>
          (
            await fx.one<{ count: number }>(
              t.superuser,
              "SELECT count(*)::int AS count FROM prospection.prosp_establishments WHERE primary_domain LIKE 'clinique-arret-%'"
            )
          ).count;
        let stopped = false;
        const first = await runDataImports(env.robotDb, {
          pepper,
          // Le premier paquet entré, l'arrêt est posé depuis l'administration avant la relecture suivante.
          readGuard: async db => {
            if (!stopped && (await imported()) >= 100) {
              stopped = true;
              await stopProspection(owner, {
                openId: OWNER,
                reason: "Arrêt pendant un import",
              });
            }
            return readGuard(db);
          },
        });
        expect(first).toMatchObject({ done: 0, pending: 1, stopped: true });
        expect(await imported()).toBe(100);
        expect((await file(reference)).csv_text).not.toBeNull();
        // Toujours à l'arrêt : rien de plus.
        expect(await runDataImports(env.robotDb, { pepper })).toMatchObject({
          done: 0,
          stopped: true,
        });
        expect(await imported()).toBe(100);
        await liftProspectionStop(owner, {
          openId: OWNER,
          reason: "Levée après l'import interrompu",
        });
        expect(await runDataImports(env.robotDb, { pepper })).toMatchObject({
          done: 1,
          stopped: false,
        });
        expect(await imported()).toBe(150);
        expect(await file(reference)).toEqual({
          status: "done",
          csv_text: null,
          row_count: 150,
          accepted_count: 150,
          refusal_summary: {},
        });
      });

      it("un lien écrit sans protocole est lu : réseau social refusé, cellule illisible refusée, page gardée en https", async () => {
        const { t, fx } = env;
        const { reference: establishments } = await upload(
          "establishments",
          [
            "source;nom;type;pays;ville;site",
            "Liste officielle de test;Clinique Liens;clinique;FR;Lyon;www.clinique-liens.fr/accueil",
            "Liste officielle de test;Clinique Profil;clinique;FR;Lyon;linkedin.com/company/clinique-profil",
            "Liste officielle de test;Clinique Illisible;clinique;FR;Lyon;N/A",
          ].join("\n")
        );
        await runDataImports(env.robotDb, { pepper });
        expect(await file(establishments)).toMatchObject({
          status: "done",
          accepted_count: 1,
          refusal_summary: { source_url_forbidden: 1, website_invalid: 1 },
        });
        expect(
          await fx.rows(
            t.superuser,
            "SELECT website_url, primary_domain FROM prospection.prosp_establishments WHERE name IN ('Clinique Liens', 'Clinique Profil', 'Clinique Illisible')"
          )
        ).toEqual([
          {
            website_url: "https://www.clinique-liens.fr/accueil",
            primary_domain: "clinique-liens.fr",
          },
        ]);
        const collected = isoDay(-2);
        const { reference: contacts } = await upload(
          "contacts",
          [
            "source;établissement;email;prénom;nom;fonction;url source;date de collecte",
            `Liste officielle de test;clinique-liens.fr;direction@clinique-liens.fr;Alex;Exemple;Directeur;annuaire-officiel.fr/fiche/1;${collected}`,
            `Liste officielle de test;clinique-liens.fr;profil@clinique-liens.fr;Sam;Exemple;Acheteur;www.linkedin.com/in/sam;${collected}`,
            `Liste officielle de test;clinique-liens.fr;illisible@clinique-liens.fr;Lou;Exemple;Médecin;N/A;${collected}`,
          ].join("\n")
        );
        await runDataImports(env.robotDb, { pepper });
        expect(await file(contacts)).toMatchObject({
          status: "done",
          accepted_count: 1,
          refusal_summary: { source_url_forbidden: 1, source_url_invalid: 1 },
        });
        expect(
          await fx.rows(
            t.superuser,
            "SELECT email, source_url FROM prospection.prosp_contacts WHERE email LIKE '%@clinique-liens.fr'"
          )
        ).toEqual([
          {
            email: "direction@clinique-liens.fr",
            source_url: "https://annuaire-officiel.fr/fiche/1",
          },
        ]);
      });

      it("« Annuler le dépôt » efface le texte d'un fichier encore déposé, une seule fois, avec une seule ligne de journal", async () => {
        const { t, fx, owner, site } = env;
        const csvText =
          "source;nom;type;pays\nListe officielle de test;Clinique à annuler;clinique;FR\n";
        const { reference } = await upload("establishments", csvText);
        expect((await file(reference)).csv_text).toBe(csvText);
        // Sous le rôle prosp_site, aucun droit de modifier un fichier : seul le rôle propriétaire (la production) annule.
        expect(
          await refusal(cancelImport(site, { openId: OWNER, reference }))
        ).toMatchObject({
          code: "database",
          message: expect.stringContaining("permission denied"),
        });
        // Deux annulations simultanées : une passe, l'autre trouve le dépôt déjà annulé.
        const outcomes = await Promise.allSettled([
          cancelImport(owner, { openId: OWNER, reference }),
          cancelImport(owner, { openId: OWNER, reference }),
        ]);
        expect(
          outcomes.map(outcome =>
            outcome.status === "fulfilled"
              ? outcome.value
              : (outcome.reason as Error).message
          )
        ).toEqual(
          expect.arrayContaining([
            { cancelled: true },
            IMPORT_NOT_CANCELLABLE_MESSAGE,
          ])
        );
        expect(await file(reference)).toEqual({
          status: "refused",
          csv_text: null,
          row_count: 0,
          accepted_count: 0,
          refusal_summary: { import_cancelled: 1 },
        });
        expect(
          await fx.one(
            t.superuser,
            "SELECT refused_count, processed_at IS NOT NULL AS processed FROM prospection.prosp_import_files WHERE reference = $1",
            [reference]
          )
        ).toEqual({ refused_count: 0, processed: true });
        const refusedLines = (await journal(fx, t, "import_refused")).filter(
          line => line.entity_ref === reference
        );
        expect(refusedLines).toEqual([
          {
            actor_kind: "admin",
            entity_ref: reference,
            metadata: { kind: "establishments", code: "import_cancelled" },
          },
        ]);
        expect(
          await refusal(cancelImport(owner, { openId: OWNER, reference }))
        ).toEqual({
          code: "CONFLICT",
          message: IMPORT_NOT_CANCELLABLE_MESSAGE,
        });
        // Un fichier que le robot a pris (« en traitement ») n'est pas touché, et rien n'entre au journal.
        const { reference: taken } = await upload(
          "establishments",
          `${csvText}Liste officielle de test;Clinique prise;clinique;FR\n`
        );
        await t.superuser.query(
          "UPDATE prospection.prosp_import_files SET status = 'processing' WHERE reference = $1",
          [taken]
        );
        expect(
          await refusal(
            cancelImport(owner, { openId: OWNER, reference: taken })
          )
        ).toEqual({
          code: "CONFLICT",
          message: IMPORT_NOT_CANCELLABLE_MESSAGE,
        });
        expect((await file(taken)).status).toBe("processing");
        expect(
          (await journal(fx, t, "import_refused")).map(line => line.entity_ref)
        ).not.toContain(taken);
        await t.superuser.query(
          "UPDATE prospection.prosp_import_files SET status = 'refused', csv_text = NULL WHERE reference = $1",
          [taken]
        );
        // La liste rend l'état du robot (en service) avec les fichiers ; le dépôt annulé y figure.
        const overview = await importsOverview(owner);
        expect(overview.robot).toEqual({ presence: "alive", since: null });
        expect(overview.files).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              reference,
              status: "refused",
              refusalSummary: { import_cancelled: 1 },
            }),
          ])
        );
        expect(
          await fx.one<{ verified: number | null }>(
            t.superuser,
            "SELECT prospection.verify_audit_chain() AS verified"
          )
        ).toEqual({ verified: null });
      });

      it("« Annuler le dépôt » entre sa lecture du fichier et son écriture : le robot l'a pris, ou une autre annulation est passée ; rien n'est changé, aucune ligne de journal de plus", async () => {
        const { t, fx, owner, robotDb } = env;
        const csvText = (name: string) =>
          `source;nom;type;pays\nListe officielle de test;${name};clinique;FR\n`;
        const refusedLines = async (reference: string) =>
          (await journal(fx, t, "import_refused")).filter(
            line => line.entity_ref === reference
          );
        /**
         * Le rôle propriétaire dont le prochain lot, l'écriture de cancelImport
         * après sa lecture du fichier, n'est envoyé qu'une fois `meanwhile`
         * passé : l'entrelacement est le même à chaque fois.
         */
        const racedBy = (meanwhile: () => Promise<unknown>) => {
          let armed = true;
          return new Proxy(owner, {
            get(target, property, receiver) {
              if (property !== "batch" || !armed)
                return Reflect.get(target, property, receiver);
              armed = false;
              return async (queries: unknown) => {
                await meanwhile();
                return target.batch(queries as never);
              };
            },
          });
        };

        // Conditions de la source vérifiées (comme l'a fait le premier cas) : ce cas tient seul.
        await reviewSourceTerms(owner, {
          openId: OWNER,
          reference: source,
          termsOk: true,
        });

        // Le robot prend le fichier (la première instruction de processDataImport, sous son rôle)
        // juste après la lecture de cancelImport : le fichier reste au robot, texte compris.
        const claimedText = csvText("Clinique prise pendant l'annulation");
        const { reference: claimed } = await upload(
          "establishments",
          claimedText
        );
        const claimedByRobot = racedBy(() =>
          robotDb.execute(sql`
            UPDATE prospection.prosp_import_files SET status = 'processing'
            WHERE reference = ${claimed} AND kind IN ('establishments', 'contacts')
              AND status IN ('uploaded', 'processing')
            RETURNING id`)
        );
        expect(
          await refusal(
            cancelImport(claimedByRobot, { openId: OWNER, reference: claimed })
          )
        ).toEqual({
          code: "CONFLICT",
          message: IMPORT_NOT_CANCELLABLE_MESSAGE,
        });
        expect(await file(claimed)).toMatchObject({
          status: "processing",
          csv_text: claimedText,
          refusal_summary: {},
        });
        expect(await refusedLines(claimed)).toEqual([]);

        // Une autre annulation passe entre la lecture et l'écriture : une seule ligne de journal, la sienne.
        const { reference: twice } = await upload(
          "establishments",
          csvText("Clinique annulée deux fois")
        );
        const cancelledMeanwhile = racedBy(() =>
          cancelImport(owner, { openId: OWNER, reference: twice })
        );
        expect(
          await refusal(
            cancelImport(cancelledMeanwhile, {
              openId: OWNER,
              reference: twice,
            })
          )
        ).toEqual({
          code: "CONFLICT",
          message: IMPORT_NOT_CANCELLABLE_MESSAGE,
        });
        expect(await file(twice)).toMatchObject({
          status: "refused",
          csv_text: null,
          refusal_summary: { import_cancelled: 1 },
        });
        expect(await refusedLines(twice)).toEqual([
          {
            actor_kind: "admin",
            entity_ref: twice,
            metadata: { kind: "establishments", code: "import_cancelled" },
          },
        ]);

        // Le fichier pris reste au robot ; le test le referme pour les cas suivants.
        await t.superuser.query(
          "UPDATE prospection.prosp_import_files SET status = 'refused', csv_text = NULL WHERE reference = $1",
          [claimed]
        );
        expect(
          await fx.one<{ verified: number | null }>(
            t.superuser,
            "SELECT prospection.verify_audit_chain() AS verified"
          )
        ).toEqual({ verified: null });
      });

      it("tâche en quarantaine : le robot refuse le fichier ; annulé par le propriétaire entre sa lecture et son refus, ni refus, ni journal, ni alerte du robot", async () => {
        const { t, fx, owner, robotDb } = env;
        const csvText = (name: string) =>
          `source;nom;type;pays\nListe officielle de test;${name};clinique;FR\n`;
        const quarantine = async (reference: string) => {
          await enqueueDataImports(robotDb);
          await t.superuser.query(
            "UPDATE prospection.prosp_jobs SET status = 'quarantined', finished_at = now(), attempts = 3, last_error = 'database' WHERE dedupe_key = $1",
            [`import:${reference}`]
          );
        };
        const robotLines = async (reference: string) =>
          (await journal(fx, t, "import_refused")).filter(
            line => line.entity_ref === reference
          );
        const alerts = (reference: string) =>
          fx.rows<{ details: Record<string, unknown> }>(
            t.superuser,
            "SELECT details FROM prospection.prosp_alerts WHERE kind = 'import_refused' AND entity_ref = $1",
            [reference]
          );

        // Conditions de la source vérifiées (comme l'a fait le premier cas) : ce cas tient seul.
        await reviewSourceTerms(owner, {
          openId: OWNER,
          reference: source,
          termsOk: true,
        });

        // Le propriétaire annule le dépôt juste après la lecture du robot, avant son refus.
        const { reference: cancelled } = await upload(
          "establishments",
          csvText("Clinique annulée pendant le refus")
        );
        await quarantine(cancelled);
        const dialect = new PgDialect();
        const raced = new Proxy(robotDb, {
          get(target, property, receiver) {
            if (property !== "execute")
              return Reflect.get(target, property, receiver);
            return (query: SQL) => {
              const read = target.execute(query);
              // La lecture du fichier par refuseQuarantinedFile (sa référence, avant le refus).
              if (
                !/^\s*SELECT id, kind\b[^]*FROM prospection\.prosp_import_files\s+WHERE reference =/.test(
                  dialect.sqlToQuery(query).sql
                )
              )
                return read;
              return (async () => {
                const rows = await read;
                await cancelImport(owner, {
                  openId: OWNER,
                  reference: cancelled,
                });
                return rows;
              })();
            };
          },
        }) as RobotDb;
        const refusedWhileCancelled =
          await refuseFilesOfQuarantinedImports(raced);
        expect(await file(cancelled)).toMatchObject({
          status: "refused",
          csv_text: null,
          refusal_summary: { import_cancelled: 1 },
        });
        expect(await robotLines(cancelled)).toEqual([
          {
            actor_kind: "admin",
            entity_ref: cancelled,
            metadata: { kind: "establishments", code: "import_cancelled" },
          },
        ]);
        expect(await alerts(cancelled)).toEqual([]);
        expect(refusedWhileCancelled).toBe(0);

        // Sans annulation : refusé par le robot, son texte effacé, une ligne de journal et une alerte.
        const { reference: refused } = await upload(
          "establishments",
          csvText("Clinique en quarantaine")
        );
        await quarantine(refused);
        expect(await refuseFilesOfQuarantinedImports(robotDb)).toBe(1);
        expect(await file(refused)).toMatchObject({
          status: "refused",
          csv_text: null,
          refusal_summary: { import_quarantined: 1 },
        });
        expect(await robotLines(refused)).toEqual([
          {
            actor_kind: "robot",
            entity_ref: refused,
            metadata: { kind: "establishments", code: "import_quarantined" },
          },
        ]);
        expect(await alerts(refused)).toEqual([
          { details: { code: "import_quarantined", error: "database" } },
        ]);
        // Déjà refusé : un second passage ne refuse rien, n'écrit rien.
        expect(await refuseFilesOfQuarantinedImports(robotDb)).toBe(0);
        expect(await robotLines(refused)).toHaveLength(1);
        expect(
          await fx.one<{ verified: number | null }>(
            t.superuser,
            "SELECT prospection.verify_audit_chain() AS verified"
          )
        ).toEqual({ verified: null });
      });
    });

    describe("robot pas en service : droits des personnes et imports", () => {
      it("jamais vu : aucun fichier de données accepté, aucune recherche scellée, export aussitôt ; silencieux puis en service : la recherche attend sa réponse", async () => {
        const { t, fx, owner } = await freshDatabase();
        const robot = robotOn(t);
        const sourceId = await fx.source();
        await t.site.query(
          "UPDATE prospection.prosp_sources SET terms_ok = true, terms_reviewed_by = 'admin:test', terms_reviewed_at = now() WHERE id = $1",
          [sourceId]
        );
        const { reference: sourceReference } = await fx.one<{
          reference: string;
        }>(
          t.superuser,
          "SELECT reference FROM prospection.prosp_sources WHERE id = $1",
          [sourceId]
        );
        const files = async () =>
          (
            await fx.one<{ count: string }>(
              t.superuser,
              "SELECT count(*) AS count FROM prospection.prosp_import_files"
            )
          ).count;
        const lookups = async () =>
          (
            await fx.one<{ count: string }>(
              t.superuser,
              "SELECT count(*) AS count FROM prospection.prosp_rights_lookups"
            )
          ).count;

        // Les fichiers de données sont refusés : ils resteraient en clair ; la sauvegarde des exclusions passe.
        for (const [kind, csvText] of [
          [
            "contacts",
            "source;établissement;email;date de collecte\nListe officielle de test;c.fr;direction@c.fr;2026-12-20\n",
          ],
          ["oppositions", "adresse\npersonne@clinique-absente.fr\n"],
        ] as const)
          expect(
            await refusal(
              uploadImport(owner, {
                openId: OWNER,
                kind,
                sourceReference,
                csvText,
              })
            )
          ).toEqual({
            code: "PRECONDITION_FAILED",
            message: importRobotAbsentMessage("never_seen", null),
          });
        expect(await files()).toBe("0");
        await uploadImport(owner, {
          openId: OWNER,
          kind: "exclusion_backup",
          csvText: `portée;empreinte;motif;origine\nemail;${"b".repeat(64)};opposition;admin_manual\n`,
        });
        expect(await files()).toBe("1");

        // Un fichier déposé avant ce refus (la production en a peut-être) : la recherche le signale, sans son texte.
        const { reference: pending } = await fx.one<{ reference: string }>(
          t.site,
          `INSERT INTO prospection.prosp_import_files (reference, kind, source_id, file_sha256, csv_text, uploaded_by)
           VALUES (prospection.new_reference('IMP-'), 'oppositions', $1, $2, $3, 'admin:test') RETURNING reference`,
          [sourceId, "c".repeat(64), "adresse\nPersonne@Clinique-Absente.fr\n"]
        );
        const found = await findRights(owner, {
          openId: OWNER,
          email: "personne@clinique-absente.fr",
          handoffPublicKey: handoff.publicKeyX,
        });
        expect(found).toMatchObject({
          contacts: [],
          pendingFiles: [pending],
          lookupReference: null,
          exclusionLookup: "robot_never_seen",
          robot: { presence: "never_seen", since: null },
        });
        expect(await lookups()).toBe("0");
        expect(await journal(fx, t, "rights_lookup")).toEqual([
          {
            actor_kind: "admin",
            entity_ref: null,
            metadata: {
              contacts: 0,
              sealed: false,
              robot: "never_seen",
              pending_files: 1,
            },
          },
        ]);
        const exported = await exportRights(owner, {
          openId: OWNER,
          email: "personne@clinique-absente.fr",
          lookupReference: null,
        });
        expect(JSON.parse(exported.content)).toMatchObject({
          adresse: "personne@clinique-absente.fr",
          contacts: [],
          listeExclusion: [],
          listeExclusionConsultee: false,
          noteListeExclusion: RIGHTS_EXPORT_NEVER_SEEN_NOTE,
          fichiersDeposesNonTraites: {
            nombre: 1,
            references: [pending],
            note: RIGHTS_EXPORT_PENDING_FILES_NOTE,
          },
        });
        expect(exported.content).not.toContain("Personne@Clinique");
        expect(await journal(fx, t, "rights_exported")).toEqual([
          {
            actor_kind: "admin",
            entity_ref: null,
            metadata: {
              contacts: 0,
              lookup: "robot_never_seen",
              pending_files: 1,
            },
          },
        ]);
        // Le dépôt annulé n'est plus signalé.
        await cancelImport(owner, { openId: OWNER, reference: pending });
        expect(
          (
            await findRights(owner, {
              openId: OWNER,
              email: "personne@clinique-absente.fr",
              handoffPublicKey: handoff.publicKeyX,
            })
          ).pendingFiles
        ).toEqual([]);

        // Silencieux depuis 20 minutes : la recherche est scellée (la liste existe) et l'export l'attend.
        await t.superuser.query(
          "UPDATE prospection.prosp_status SET heartbeat_at = now() - interval '20 minutes' WHERE id = 1"
        );
        const { heartbeat_at: lastBeat } = await fx.one<{ heartbeat_at: Date }>(
          t.superuser,
          "SELECT heartbeat_at FROM prospection.prosp_status WHERE id = 1"
        );
        const silent = await findRights(owner, {
          openId: OWNER,
          email: "personne@clinique-absente.fr",
          handoffPublicKey: handoff.publicKeyX,
        });
        expect(silent).toMatchObject({
          exclusionLookup: "requested",
          lookupReference: expect.stringMatching(/^RGT-/),
          robot: { presence: "silent", since: lastBeat.toISOString() },
        });
        expect(await lookups()).toBe("1");
        await expect(
          rightsLookupResult(owner, {
            lookupReference: silent.lookupReference!,
          })
        ).resolves.toEqual({
          state: "en_cours",
          suppressions: [],
          unreadable: false,
          robot: { presence: "silent", since: lastBeat.toISOString() },
        });
        const exportSilent = () =>
          exportRights(owner, {
            openId: OWNER,
            email: "personne@clinique-absente.fr",
            lookupReference: silent.lookupReference,
          });
        expect(await refusal(exportSilent())).toEqual({
          code: "PRECONDITION_FAILED",
          message: rightsLookupSilentMessage(lastBeat.toISOString()),
        });
        expect(
          await refusal(
            exportRights(owner, {
              openId: OWNER,
              email: "personne@clinique-absente.fr",
              lookupReference: null,
            })
          )
        ).toEqual({
          code: "PRECONDITION_FAILED",
          message: RIGHTS_LOOKUP_REQUIRED_MESSAGE,
        });
        // De nouveau en service : la réponse vient au tick, et l'export dit la liste consultée.
        await t.superuser.query(
          "UPDATE prospection.prosp_status SET heartbeat_at = now() WHERE id = 1"
        );
        expect(await refusal(exportSilent())).toEqual({
          code: "PRECONDITION_FAILED",
          message: RIGHTS_LOOKUP_PENDING_MESSAGE,
        });
        await robot.pass("tick");
        expect(JSON.parse((await exportSilent()).content)).toMatchObject({
          listeExclusion: [],
          listeExclusionConsultee: true,
          fichiersDeposesNonTraites: { nombre: 0, references: [] },
        });
        expect(
          JSON.parse((await exportSilent()).content).noteListeExclusion
        ).toBeUndefined();
        const lines = await fx.rows<{ metadata: unknown }>(
          t.superuser,
          "SELECT metadata FROM prospection.prosp_audit_logs ORDER BY chain_seq"
        );
        expect(JSON.stringify(lines)).not.toContain("@");
      });
    });

    describe("jour 28", () => {
      it("efface la personne non informée (empreinte gardée si le réglage le dit), garde les autres, même à l'arrêt", async () => {
        const { t, fx, owner } = await freshDatabase();
        const robot = robotOn(t);
        const due = await fx.contact();
        const dueWithoutPrint = await fx.contact();
        const informed = await fx.contact();
        const pushed = await fx.contact();
        await fx.pushedMessage(pushed);
        const generic = await fx.one<{ id: number }>(
          t.robot,
          `INSERT INTO prospection.prosp_contacts
           (reference, establishment_id, kind, email, email_fingerprint, domain_fingerprint, source_id,
            collected_at, country_rule_id, retention_until)
         SELECT prospection.new_reference('CTC-'), c.establishment_id, 'generic_mailbox', $2, $3, c.domain_fingerprint,
                c.source_id, now(), c.country_rule_id, now() + interval '3 years'
         FROM prospection.prosp_contacts c WHERE c.id = $1
         RETURNING id`,
          [
            informed.id,
            `accueil@${informed.domain}`,
            fingerprint(pepper, "email", `accueil@${informed.domain}`),
          ]
        );
        await fx.asReplica(
          "UPDATE prospection.prosp_contacts SET info_deadline_at = now() - interval '1 day' WHERE id = ANY($1)",
          [[due.id, dueWithoutPrint.id, informed.id, pushed.id]]
        );
        await fx.asReplica(
          "UPDATE prospection.prosp_contacts SET info_notice_sent_at = now() - interval '2 days' WHERE id = $1",
          [informed.id]
        );
        await stopProspection(owner, {
          openId: OWNER,
          reason: "Arrêt pendant le jour 28",
        });

        // Sans empreinte d'abord, pour une personne.
        await setProspectionSettings(owner, {
          openId: OWNER,
          day28WritesSuppression: false,
        });
        await fx.asReplica(
          "UPDATE prospection.prosp_contacts SET info_deadline_at = now() + interval '1 day' WHERE id = $1",
          [due.id]
        );
        await robot.pass("daily");
        await setProspectionSettings(owner, {
          openId: OWNER,
          day28WritesSuppression: true,
        });
        await fx.asReplica(
          "UPDATE prospection.prosp_contacts SET info_deadline_at = now() - interval '1 day' WHERE id = $1",
          [due.id]
        );
        const steps = await robot.pass("daily");
        expect(steps.day28).toBe(
          "erased:1,skipped_pushed:1,failed:0,control:0"
        );
        expect(steps.status).toMatch(/^findings:/);

        const status = async (id: number) =>
          (
            await fx.one<{ status: string }>(
              t.superuser,
              "SELECT status FROM prospection.prosp_contacts WHERE id = $1",
              [id]
            )
          ).status;
        expect(await status(due.id)).toBe("erased");
        expect(await status(dueWithoutPrint.id)).toBe("erased");
        expect(await status(informed.id)).not.toBe("erased");
        expect(await status(generic.id)).not.toBe("erased");
        expect(await status(pushed.id)).not.toBe("erased");
        expect(
          await fx.rows(
            t.superuser,
            "SELECT source_ref, reason, origin FROM prospection.prosp_suppressions WHERE reason = 'day28_erasure'"
          )
        ).toEqual([
          {
            source_ref: due.reference,
            reason: "day28_erasure",
            origin: "robot",
          },
        ]);
        expect(await fx.tablesHolding(due.email)).toEqual([]);
        expect(await fx.tablesHolding(dueWithoutPrint.email)).toEqual([]);
        const minutes = await journal(fx, t, "purge_day28");
        expect(minutes).toHaveLength(2);
        expect(minutes.at(-1)?.metadata).toMatchObject({
          rows: 1,
          skipped_pushed: 1,
          control_query: "uninformed_persons_due_without_live_message",
          control_result: 0,
          complete: true,
          suppression: true,
        });
        expect(minutes[0]?.metadata).toMatchObject({
          rows: 1,
          suppression: false,
          control_result: 0,
        });
        expect(
          await fx.rows(
            t.superuser,
            "SELECT entity_ref FROM prospection.prosp_alerts WHERE kind = 'pushed_not_sent_at_deadline'"
          )
        ).toEqual([{ entity_ref: pushed.reference }]);
        // L'état précalculé pour le bilan du site : arrêt et personne poussée au-delà de l'échéance.
        const { findings } = await fx.one<{
          findings: Array<{ code: string }>;
        }>(
          t.superuser,
          "SELECT findings FROM prospection.prosp_status WHERE id = 1"
        );
        expect(findings.map(finding => finding.code)).toEqual(
          expect.arrayContaining([
            "general_stop",
            "pushed_not_sent",
            "alerts_open",
          ])
        );
        expect(JSON.stringify(findings)).not.toContain("@");
      });
    });
  }
);
