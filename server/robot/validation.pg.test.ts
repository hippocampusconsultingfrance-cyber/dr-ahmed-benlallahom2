import { randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { TRPCError } from "@trpc/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clientBriefs } from "../../drizzle/schema";
import { HIPPOCAMPUS_LEGAL } from "../../shared/legalIdentity";
import {
  PROSPECTION_FOOTER_VERSION,
  SEQUENCER_UNSUBSCRIBE_PLACEHOLDER,
} from "../../shared/prospection/outgoingMessage";
import { gapKey } from "../../shared/prospection/reconciliation";
import {
  generateHandoffKeyPair,
  parseHandoffPrivateKey,
} from "../exclusionHandoff";
import {
  liftProspectionStop,
  REFUSED_SIGNATURE_MESSAGE,
  setProspectionSettings,
  stopProspection,
} from "../prospectionAdmin/control";
import { excludeContact } from "../prospectionAdmin/exclusions";
import { addFact } from "../prospectionAdmin/facts";
import { adminActorRef, type ProspectionDb } from "../prospectionAdmin/journal";
import { KNOWN_CLIENT_MESSAGE } from "../prospectionAdmin/knownClients";
import {
  approveMessage,
  correctDraft,
  createDraft,
  FOOTER_CHANGED_MESSAGE,
  listDraftCandidates,
  listQueue,
  previewMessage,
  rejectMessage,
  TEXT_CHANGED_MESSAGE,
} from "../prospectionAdmin/queue";
import {
  acknowledgeGaps,
  OWNER_ONLY_ACK_MESSAGE,
  requestReconciliation,
} from "../prospectionAdmin/reconciliation";
import { runComplianceChecks } from "./compliance";
import { createRobotDb, type RobotDb } from "./db/client";
import {
  drainSuppressionInbox,
  fingerprint,
  forwardFromInbox,
} from "./exclusion";
import { messageBodySha256 } from "./messageHash";
import { outdateFacts } from "./retention";
import { createRobotRuntime } from "./runtime";
import { applySequencerEvents } from "./sequencer/events";
import { createFakeSequencer } from "./sequencer/fake";
import type { SequencerPort } from "./sequencer/port";
import {
  PUSH_MAX_ATTEMPTS,
  pushApprovedMessages,
  QUEUED_RECOVERY_MS,
  recoverQueuedMessages,
} from "./sequencer/push";
import {
  RECONCILE_DAILY_BUDGET_MS,
  reconcileWithSequencer,
} from "./sequencer/reconcile";
import { useLocalNeon, type LocalNeon } from "./testing/localNeon";
import { useNoNetwork } from "./testing/noNetwork";
import {
  oppositionFixtures,
  type FixtureContact,
} from "./testing/oppositionFixtures";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "./testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "./testing/robotTestDb";
import { createMemoryUrgentChannel } from "./urgentChannel";

useNoNetwork();

/**
 * La validation et l'envoi sur un vrai PostgreSQL 16 (design § 7.6, § 7.7,
 * ENF-22, ENF-24) : la file de validation sous le rôle du site (aperçu,
 * empreinte périmée, approbation liée au destinataire, client connu,
 * correction, rejet), la transmission au séquenceur factice (arrêt, porte
 * complète, plafond, exclusion tardive, destinataire changé, tentatives
 * répétées, redémarrage forcé), le rapprochement (journée propre, écarts
 * injectés, acquittement et relance, écarts non acquittables, séquenceur
 * injoignable, exclusions absentes transmises de nouveau), les compteurs de
 * conformité (messages effacés compris), la réponse d'un contact et la
 * péremption des faits.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const pepper = randomBytes(32);
const handoff = generateHandoffKeyPair();
const OWNER = "user_owner";
const VALIDATOR = "user_validator";
const SUBJECT = "Recrutement de médecins pour votre établissement";
const BODY = [
  "Bonjour,",
  "",
  "Nous accompagnons des établissements de santé dans leurs recrutements médicaux, en France et à l'étranger.",
  "Votre service recherche-t-il un médecin en ce moment ?",
  "",
  "Si le sujet vous intéresse, répondez simplement à ce message.",
  "",
  "Bien cordialement,",
].join("\n");
const CAMPAIGN = "campagne-fr";

/** Le code et le message d'un refus (une erreur de la base garde son message). */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TRPCError)
      return { code: error.code, message: error.message };
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current; depth += 1) {
      const { code, message } = current as {
        code?: unknown;
        message?: unknown;
      };
      if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code))
        return { code: "database", message: String(message) };
      current = (current as { cause?: unknown }).cause;
    }
    return {
      code: "database",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  throw new Error("expected a refusal");
}

type Env = Awaited<ReturnType<ReturnType<typeof freshDatabaseFactory>>>;

function freshDatabaseFactory(server: TestPostgres, databases: RobotTestDb[]) {
  return async () => {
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
    const site = siteAs(t.urls.site);
    // La connexion du site lit aussi ses propres tables (missions des
    // employeurs, pour les clients connus) ; ici, une connexion membre de
    // prosp_site seulement, qui reçoit ce droit-là.
    const { role } = await fx.one<{ role: string }>(
      t.site,
      "SELECT current_user AS role"
    );
    await t.superuser.query(
      `GRANT SELECT ON public.client_briefs TO "${role.replace(/"/g, "")}"`
    );
    // Les réglages d'un robot prêt à transmettre : pied complet, campagne, plafond, arrêt levé.
    await setProspectionSettings(site, {
      openId: OWNER,
      senderSignature: "L'équipe de recrutement médical",
      rightsContactEmail: "droits@cabinet-exemple.fr",
      sequencerCampaigns: { fr: CAMPAIGN, en: null },
      dailyPushCap: 5,
    });
    await liftProspectionStop(site, {
      openId: OWNER,
      reason: "Levée pour le test",
    });
    const fake = createFakeSequencer();
    const robotDb = createRobotDb(t.urls.robot) as RobotDb;
    return {
      t,
      fx,
      site,
      owner: siteAs(t.urls.owner),
      robotDb,
      fake,
    };
  };
}

describePg(
  "validation, transmission et rapprochement sur PostgreSQL 16",
  { timeout: 240_000 },
  () => {
    let server: TestPostgres;
    let localNeon: LocalNeon;
    const databases: RobotTestDb[] = [];
    let freshDatabase: () => Promise<Env>;

    beforeAll(async () => {
      server = (await startTestPostgres(plan))!;
      localNeon = useLocalNeon();
      freshDatabase = freshDatabaseFactory(server, databases);
    }, 180_000);

    afterAll(async () => {
      await localNeon?.close();
      for (const database of databases) await database.close();
      await server?.stop();
    }, 60_000);

    // Une base par cas : celles d'un cas terminé sont rendues tout de suite
    // (le serveur de test a un nombre de connexions borné).
    const kept = new Set<RobotTestDb>();
    afterEach(async () => {
      for (const database of databases.splice(0))
        if (kept.has(database)) databases.push(database);
        else await database.close();
    }, 60_000);

    /** Un brouillon rédigé par le site pour ce contact (un nouveau contact par défaut). */
    async function draft(
      env: Env,
      options: { contact?: FixtureContact; body?: string } = {}
    ) {
      const contact = options.contact ?? (await env.fx.contact());
      const created = await createDraft(env.site, {
        openId: VALIDATOR,
        contact: contact.reference,
        language: "fr",
        subject: SUBJECT,
        body: options.body ?? BODY,
        evidence: [],
      });
      const { id } = await env.fx.one<{ id: number }>(
        env.t.superuser,
        "SELECT id FROM prospection.prosp_messages WHERE reference = $1",
        [created.reference]
      );
      return { ...created, id, contact, bodySha256: created.bodySha256! };
    }

    /** Un message approuvé par le site. */
    async function approved(env: Env, contact?: FixtureContact) {
      const message = await draft(env, { contact });
      await approveMessage(env.site, {
        openId: VALIDATOR,
        reference: message.reference,
        bodySha256: message.bodySha256,
      });
      return message;
    }

    const push = (env: Env, sequencer: SequencerPort = env.fake) =>
      pushApprovedMessages(env.robotDb, sequencer, {
        pepper,
        now: Date.now,
      });

    const reconcile = (env: Env) =>
      reconcileWithSequencer(env.robotDb, env.fake, {
        trigger: "daily",
        pepper,
        now: Date.now,
        budgetMs: RECONCILE_DAILY_BUDGET_MS,
      });

    const messageRow = (env: Env, reference: string) =>
      env.fx.one<{
        status: string;
        failure_code: string | null;
        sequencer_lead_ref: string | null;
        pushed_sha256: string | null;
        expected_send_by: Date | null;
        corrected_by_validator: boolean;
        opened_for_review_at: Date | null;
        rejection_reason: string | null;
      }>(
        env.t.superuser,
        `SELECT status, failure_code, sequencer_lead_ref, pushed_sha256, expected_send_by,
           corrected_by_validator, opened_for_review_at, rejection_reason
         FROM prospection.prosp_messages WHERE reference = $1`,
        [reference]
      );

    const stopState = (env: Env) =>
      env.fx.one<{ general_stop: boolean; stopped_by: string | null }>(
        env.t.superuser,
        "SELECT general_stop, stopped_by FROM prospection.prosp_settings WHERE id = 1"
      );

    const journal = (env: Env, action: string) =>
      env.fx.rows<{
        actor_kind: string;
        actor_ref: string;
        entity_ref: string | null;
        rule_version: string | null;
        metadata: Record<string, unknown>;
      }>(
        env.t.superuser,
        `SELECT actor_kind, actor_ref, entity_ref, rule_version, metadata
         FROM prospection.prosp_audit_logs WHERE action = $1 ORDER BY chain_seq`,
        [action]
      );

    const alerts = (env: Env, kind: string) =>
      env.fx.rows<{ dedupe_key: string; entity_ref: string | null }>(
        env.t.superuser,
        "SELECT dedupe_key, entity_ref FROM prospection.prosp_alerts WHERE kind = $1 ORDER BY id",
        [kind]
      );

    /** Un robot complet (passe « tick ») sur la base de test, avec ce séquenceur. */
    function robotOn(env: Env) {
      return createRobotRuntime({
        env: {
          ROBOT_ENV: "production",
          ROBOT_DATABASE_URL: env.t.urls.robot,
          ROBOT_EXCLUSION_PEPPER: pepper.toString("base64"),
          ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
          CRON_SECRET: `cron-${randomBytes(24).toString("hex")}`,
        },
        context: "test",
        handoffPublicKey: handoff.publicKeyX,
        urgentChannel: createMemoryUrgentChannel(),
        database: createRobotDb,
        sequencer: env.fake,
      });
    }

    describe("file de validation (sous le rôle du site)", () => {
      let env: Env;
      beforeAll(async () => {
        env = await freshDatabase();
        kept.add(env.t);
      }, 120_000);

      it("l'aperçu rend le texte enregistré, son empreinte, la référence du contact et le message tel qu'il partira", async () => {
        const message = await draft(env);
        const preview = await previewMessage(env.site, {
          reference: message.reference,
        });
        expect(preview).toMatchObject({
          reference: message.reference,
          status: "draft",
          subject: SUBJECT,
          body: BODY,
          bodySha256: messageBodySha256(SUBJECT, BODY),
          checks: [],
          knownClient: false,
          footerVersion: PROSPECTION_FOOTER_VERSION,
          footerCurrent: true,
          countryRule: { jurisdiction: "FR", current: true },
          approval: null,
        });
        expect(message.bodySha256).toBe(preview.bodySha256);
        expect(preview.recipient.label).toBe(
          `Destinataire : ${message.contact.reference} (adresse vérifiée)`
        );
        // Le site ne voit jamais l'adresse : seulement la référence du contact.
        expect(JSON.stringify(preview)).not.toContain(message.contact.email);
        expect(preview.outgoing?.text.startsWith(BODY)).toBe(true);
        expect(preview.outgoing?.text).toContain(HIPPOCAMPUS_LEGAL.name);
        expect(preview.outgoing?.text).toContain(
          SEQUENCER_UNSUBSCRIBE_PLACEHOLDER
        );
        expect(
          (await messageRow(env, message.reference)).opened_for_review_at
        ).not.toBeNull();
        expect(await journal(env, "message_drafted")).toContainEqual(
          expect.objectContaining({
            actor_kind: "admin",
            entity_ref: message.reference,
            rule_version: PROSPECTION_FOOTER_VERSION,
          })
        );
      });

      it("une empreinte périmée donne CONFLICT ; la correction pose corrected_by_validator", async () => {
        const message = await draft(env);
        await expect(
          refusal(
            correctDraft(env.site, {
              openId: VALIDATOR,
              reference: message.reference,
              bodySha256: "a".repeat(64),
              subject: SUBJECT,
              body: `${BODY}\n`,
            })
          )
        ).resolves.toEqual({ code: "CONFLICT", message: TEXT_CHANGED_MESSAGE });
        const corrected = await correctDraft(env.site, {
          openId: VALIDATOR,
          reference: message.reference,
          bodySha256: message.bodySha256,
          subject: SUBJECT,
          body: BODY.replace("Bonjour,", "Madame, Monsieur,"),
        });
        expect(corrected.bodySha256).toBe(
          messageBodySha256(
            SUBJECT,
            BODY.replace("Bonjour,", "Madame, Monsieur,")
          )
        );
        expect(
          (await messageRow(env, message.reference)).corrected_by_validator
        ).toBe(true);
        expect(await journal(env, "message_corrected")).toContainEqual(
          expect.objectContaining({ entity_ref: message.reference })
        );
        // Le texte affiché avant la correction ne s'approuve plus.
        await expect(
          refusal(
            approveMessage(env.site, {
              openId: VALIDATOR,
              reference: message.reference,
              bodySha256: message.bodySha256,
            })
          )
        ).resolves.toEqual({ code: "CONFLICT", message: TEXT_CHANGED_MESSAGE });
        // Et la base le refuse d'elle-même.
        await expect(
          refusal(
            env.t.site.query(
              `INSERT INTO prospection.prosp_message_approvals (message_id, approved_by, body_sha256, country_rule_id, checks)
               SELECT id, 'admin_test', $2, country_rule_id, '{}'::jsonb FROM prospection.prosp_messages WHERE id = $1`,
              [message.id, message.bodySha256]
            )
          )
        ).resolves.toMatchObject({ message: "approval_text_changed" });
        expect((await messageRow(env, message.reference)).status).toBe("draft");
      });

      it("approuver écrit l'approbation (destinataire posé par la base), le statut et le journal dans un même lot (ENF-22)", async () => {
        const message = await approved(env);
        const row = await env.fx.one<{
          status: string;
          decided_at: Date | null;
          approved_by: string;
          body_sha256: string;
          recipient_fingerprint: string;
          email_fingerprint: string;
          same_batch: boolean;
        }>(
          env.t.superuser,
          `SELECT m.status, m.decided_at, a.approved_by, a.body_sha256, a.recipient_fingerprint,
             c.email_fingerprint,
             (a.xmin::text = m.xmin::text AND l.xmin::text = m.xmin::text) AS same_batch
           FROM prospection.prosp_messages m
           JOIN prospection.prosp_message_approvals a ON a.message_id = m.id
           JOIN prospection.prosp_contacts c ON c.id = m.contact_id
           JOIN prospection.prosp_audit_logs l ON l.action = 'message_approved' AND l.entity_ref = m.reference
           WHERE m.id = $1`,
          [message.id]
        );
        expect(row).toMatchObject({
          status: "approved",
          approved_by: adminActorRef(VALIDATOR),
          body_sha256: message.bodySha256,
          recipient_fingerprint: fingerprint(
            pepper,
            "email",
            message.contact.email
          ),
          same_batch: true,
        });
        expect(row.recipient_fingerprint).toBe(row.email_fingerprint);
        expect(row.decided_at).not.toBeNull();
        // Une empreinte de destinataire fournie par l'appelant est remplacée par celle du contact.
        const other = await draft(env);
        await env.t.site.query(
          `INSERT INTO prospection.prosp_message_approvals
             (message_id, approved_by, body_sha256, recipient_fingerprint, country_rule_id, checks)
           SELECT id, 'admin_test', body_sha256, $2, country_rule_id, '{}'::jsonb
           FROM prospection.prosp_messages WHERE id = $1`,
          [other.id, "f".repeat(64)]
        );
        expect(
          (
            await env.fx.one<{ recipient_fingerprint: string }>(
              env.t.superuser,
              "SELECT recipient_fingerprint FROM prospection.prosp_message_approvals WHERE message_id = $1",
              [other.id]
            )
          ).recipient_fingerprint
        ).toBe(fingerprint(pepper, "email", other.contact.email));
        // Tout se retrouve depuis l'aperçu : validateur, date, empreintes, règle, source.
        const preview = await previewMessage(env.site, {
          reference: message.reference,
        });
        expect(preview.approval).toMatchObject({
          approvedBy: adminActorRef(VALIDATOR),
          bodySha256: message.bodySha256,
          recipientFingerprint: row.recipient_fingerprint,
        });
        expect(preview.approval?.approvedAt).toBeTruthy();
        expect(preview.source.label).toBe("Liste officielle");
        expect(preview.countryRule.version).toBeGreaterThan(0);
      });

      it("un client connu (mission déposée sur le site) est refusé à l'approbation", async () => {
        const message = await draft(env);
        await drizzle({ client: neon(env.t.urls.owner) })
          .insert(clientBriefs)
          .values({
            briefId: `BRF-${randomBytes(4).toString("hex").toUpperCase()}`,
            organizationName: "Clinique cliente",
            contactName: "Contact",
            email: `rh@${message.contact.domain}`,
            targetEnvironment: "Clinique",
            specialtyNeeded: "Néphrologie",
            country: "FR",
          });
        expect(
          (await previewMessage(env.site, { reference: message.reference }))
            .knownClient
        ).toBe(true);
        await expect(
          refusal(
            approveMessage(env.site, {
              openId: VALIDATOR,
              reference: message.reference,
              bodySha256: message.bodySha256,
            })
          )
        ).resolves.toEqual({
          code: "BAD_REQUEST",
          message: KNOWN_CLIENT_MESSAGE,
        });
        expect((await messageRow(env, message.reference)).status).toBe("draft");
      });

      it("un texte qui échoue aux contrôles (lien) ne s'approuve pas", async () => {
        const message = await draft(env, {
          body: `${BODY}\nVoir www.exemple-site.fr pour en savoir plus.`,
        });
        const preview = await previewMessage(env.site, {
          reference: message.reference,
        });
        expect(preview.checks.map(check => check.code)).toContain(
          "link_forbidden"
        );
        await expect(
          refusal(
            approveMessage(env.site, {
              openId: VALIDATOR,
              reference: message.reference,
              bodySha256: message.bodySha256,
            })
          )
        ).resolves.toMatchObject({ code: "BAD_REQUEST" });
      });

      it("rejeter exige un motif codé", async () => {
        const message = await draft(env);
        await rejectMessage(env.site, {
          openId: VALIDATOR,
          reference: message.reference,
          reason: "ton",
        });
        expect(await messageRow(env, message.reference)).toMatchObject({
          status: "rejected",
          rejection_reason: "ton",
        });
        expect(await journal(env, "message_rejected")).toContainEqual(
          expect.objectContaining({
            entity_ref: message.reference,
            metadata: { reason: "ton" },
          })
        );
        const other = await draft(env);
        await expect(
          refusal(
            env.t.site.query(
              "UPDATE prospection.prosp_messages SET status = 'rejected' WHERE id = $1",
              [other.id]
            )
          )
        ).resolves.toMatchObject({
          message: expect.stringContaining("prosp_messages_rejected_check"),
        });
        await expect(
          refusal(
            env.t.site.query(
              "UPDATE prospection.prosp_messages SET status = 'rejected', rejection_reason = 'au_hasard' WHERE id = $1",
              [other.id]
            )
          )
        ).resolves.toMatchObject({
          message: expect.stringContaining(
            "prosp_messages_rejection_reason_check"
          ),
        });
      });

      it("« Exclure ce contact » scelle son adresse pour le robot et annule ses brouillons ; le robot l'exclut et l'efface", async () => {
        const message = await draft(env);
        await expect(
          excludeContact(env.site, {
            openId: VALIDATOR,
            contact: message.contact.reference,
            reason: "opposition",
            handoffPublicKey: handoff.publicKeyX,
          })
        ).resolves.toEqual({ ok: true, cancelled: 1 });
        expect(await messageRow(env, message.reference)).toMatchObject({
          status: "cancelled",
        });
        expect(
          await env.fx.rows(
            env.t.superuser,
            "SELECT origin, source_ref, status FROM prospection.prosp_suppression_inbox WHERE source_ref = $1",
            [message.contact.reference]
          )
        ).toEqual([
          {
            origin: "admin_exclude",
            source_ref: message.contact.reference,
            status: "pending",
          },
        ]);
        expect(await env.fx.tablesHolding(message.contact.email)).toEqual([
          "prosp_contacts",
        ]);
        for (const action of ["contact_excluded", "message_cancelled"])
          expect(await journal(env, action)).toContainEqual(
            expect.objectContaining({ actor_kind: "admin" })
          );
        await drainSuppressionInbox(env.robotDb, {
          pepper,
          privateKey: parseHandoffPrivateKey(handoff.privateKeyPkcs8),
          now: Date.now,
        });
        expect(await env.fx.tablesHolding(message.contact.email)).toEqual([]);
        expect(
          await env.fx.rows(
            env.t.superuser,
            "SELECT origin FROM prospection.prosp_suppressions WHERE fingerprint = $1",
            [fingerprint(pepper, "email", message.contact.email)]
          )
        ).toEqual([{ origin: "admin_exclude" }]);
      });

      it("l'aperçu ne montre aucune adresse, même dans les faits ; un fait d'une autre personne ne se cite pas ; un établissement bloqué n'est pas proposé", async () => {
        const message = await draft(env);
        const { reference: establishment } = await env.fx.one<{
          reference: string;
        }>(
          env.t.superuser,
          "SELECT reference FROM prospection.prosp_establishments WHERE id = $1",
          [message.contact.establishmentId]
        );
        const { reference: source } = await env.fx.one<{ reference: string }>(
          env.t.superuser,
          "SELECT reference FROM prospection.prosp_sources ORDER BY id LIMIT 1"
        );
        const own = await addFact(env.site, {
          openId: VALIDATOR,
          establishment,
          contact: message.contact.reference,
          field: "contact_email",
          value: message.contact.email,
          excerpt: `Direction : ${message.contact.email}`,
          source,
        });
        const secretariat = `secretariat@${message.contact.domain}`;
        const page = await addFact(env.site, {
          openId: VALIDATOR,
          establishment,
          field: "specialty",
          value: "néphrologie",
          excerpt: `Néphrologie : écrire à ${secretariat}.`,
          source,
        });
        const preview = await previewMessage(env.site, {
          reference: message.reference,
        });
        const shown = JSON.stringify(preview.facts);
        expect(shown).not.toContain(message.contact.email);
        expect(shown).not.toContain(secretariat);
        expect(preview.facts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              reference: own.reference,
              value: "[adresse masquée]",
              excerpt: "[adresse masquée]",
            }),
            expect.objectContaining({
              reference: page.reference,
              value: "néphrologie",
              excerpt: "Néphrologie : écrire à [adresse masquée].",
            }),
          ])
        );

        // Une autre personne du même établissement : le fait sur la direction ne se cite pas pour elle.
        const { reference: colleague } = await env.fx.one<{
          reference: string;
        }>(
          env.t.robot,
          `INSERT INTO prospection.prosp_contacts
             (reference, establishment_id, kind, first_name, last_name, job_title, email, email_fingerprint,
              domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until)
           SELECT prospection.new_reference('CTC-'), establishment_id, 'person', 'Autre', 'Nom', 'Secrétariat',
             $2, $3, domain_fingerprint, 'valid', source_id, now(), country_rule_id, now() + interval '3 years'
           FROM prospection.prosp_contacts WHERE id = $1
           RETURNING reference`,
          [
            message.contact.id,
            secretariat,
            fingerprint(pepper, "email", secretariat),
          ]
        );
        await expect(
          refusal(
            createDraft(env.site, {
              openId: VALIDATOR,
              contact: colleague,
              language: "fr",
              subject: SUBJECT,
              body: BODY,
              evidence: [own.reference],
            })
          )
        ).resolves.toEqual({
          code: "BAD_REQUEST",
          message:
            "Un fait cité porte sur une autre personne que le destinataire de ce message.",
        });

        // Un établissement bloqué (site_blocked) n'est plus proposé à la rédaction.
        const candidates = async () =>
          (await listDraftCandidates(env.site)).map(
            candidate => candidate.contactReference
          );
        expect(await candidates()).toContain(colleague);
        await env.fx.asReplica(
          "UPDATE prospection.prosp_establishments SET site_access = 'site_blocked' WHERE id = $1",
          [message.contact.establishmentId]
        );
        expect(await candidates()).not.toContain(colleague);
      });

      it("l'approbation garde l'empreinte du message qui part ; un pied changé depuis l'aperçu donne CONFLICT ; une signature refusée ne s'enregistre pas", async () => {
        const message = await draft(env);
        const preview = await previewMessage(env.site, {
          reference: message.reference,
        });
        expect(preview.outgoingSha256).toBe(
          messageBodySha256(preview.outgoing!.subject, preview.outgoing!.text)
        );
        await expect(
          refusal(
            setProspectionSettings(env.site, {
              openId: OWNER,
              senderSignature: "Consultation gratuite pour vos médecins",
            })
          )
        ).resolves.toEqual({
          code: "BAD_REQUEST",
          message: REFUSED_SIGNATURE_MESSAGE,
        });
        await setProspectionSettings(env.site, {
          openId: OWNER,
          senderSignature: "L'équipe médicale",
        });
        try {
          await expect(
            refusal(
              approveMessage(env.site, {
                openId: VALIDATOR,
                reference: message.reference,
                bodySha256: message.bodySha256,
                outgoingSha256: preview.outgoingSha256!,
              })
            )
          ).resolves.toEqual({
            code: "CONFLICT",
            message: FOOTER_CHANGED_MESSAGE,
          });
          const fresh = await previewMessage(env.site, {
            reference: message.reference,
          });
          expect(fresh.outgoingSha256).not.toBe(preview.outgoingSha256);
          await approveMessage(env.site, {
            openId: VALIDATOR,
            reference: message.reference,
            bodySha256: message.bodySha256,
            outgoingSha256: fresh.outgoingSha256!,
          });
          const { checks } = await env.fx.one<{
            checks: Record<string, unknown>;
          }>(
            env.t.superuser,
            `SELECT a.checks FROM prospection.prosp_message_approvals a
             JOIN prospection.prosp_messages m ON m.id = a.message_id WHERE m.reference = $1`,
            [message.reference]
          );
          expect(checks.outgoing_sha256).toBe(fresh.outgoingSha256);
        } finally {
          await setProspectionSettings(env.site, {
            openId: OWNER,
            senderSignature: "L'équipe de recrutement médical",
          });
        }
      });

      it("la file affiche 50 brouillons en moins de 2 secondes (ENF-24)", async () => {
        const before = (await listQueue(env.site)).drafts.length;
        for (let index = before; index < 50; index += 1) await draft(env);
        const started = performance.now();
        const queue = await listQueue(env.site);
        const elapsed = performance.now() - started;
        expect(queue.drafts).toHaveLength(50);
        expect(elapsed).toBeLessThan(2_000);
      });
    });

    describe("transmission au séquenceur", () => {
      it("refusée à l'arrêt, sans porte complète ou au-delà du plafond du jour ; sinon poussée avec son pied", async () => {
        const env = await freshDatabase();
        const first = await approved(env);
        const second = await approved(env);

        await stopProspection(env.site, {
          openId: OWNER,
          reason: "Arrêt pour essai",
        });
        expect(await push(env)).toEqual({ skipped: expect.any(String) });
        expect(env.fake.calls.addLead).toBe(0);
        await liftProspectionStop(env.site, {
          openId: OWNER,
          reason: "Levée pour la suite",
        });

        // Sans la porte complète, la passe « tick » ne transmet rien.
        const runtime = robotOn(env);
        const state = await runtime.gates();
        const result = await runtime.runPass("tick", {
          ...state,
          full: { ok: false, codes: ["test_full_gate_closed"] },
        });
        expect(result.outcome).toBe("done");
        expect(result.outcome === "done" && "push" in result.steps).toBe(false);
        expect(env.fake.calls.addLead).toBe(0);

        await setProspectionSettings(env.site, {
          openId: OWNER,
          dailyPushCap: 1,
        });
        expect(await push(env)).toEqual({
          pushed: 1,
          cancelled: 0,
          held: 0,
          failed: 0,
        });
        expect(await push(env)).toEqual({ skipped: "daily_push_cap" });
        expect((await messageRow(env, second.reference)).status).toBe(
          "approved"
        );
        expect(env.fake.calls.addLead).toBe(1);

        const lead = env.fake.leads.get(first.reference)!;
        const row = await messageRow(env, first.reference);
        expect(row).toMatchObject({
          status: "pushed",
          sequencer_lead_ref: lead.leadRef,
          pushed_sha256: messageBodySha256(lead.subject, lead.text),
        });
        expect(row.expected_send_by?.getTime()).toBe(
          lead.scheduledFor?.getTime()
        );
        expect(lead).toMatchObject({
          email: first.contact.email,
          campaignRef: CAMPAIGN,
          subject: SUBJECT,
        });
        expect(lead.text.startsWith(BODY)).toBe(true);
        expect(lead.text).toContain(HIPPOCAMPUS_LEGAL.rcs);
        expect(lead.text).not.toContain(HIPPOCAMPUS_LEGAL.contactEmail);
        expect(lead.text).not.toContain(HIPPOCAMPUS_LEGAL.director);
        for (const action of ["message_queued", "message_pushed"])
          expect(await journal(env, action)).toContainEqual(
            expect.objectContaining({
              actor_kind: "robot",
              actor_ref: "robot:push",
              entity_ref: first.reference,
            })
          );
      });

      it("une exclusion ajoutée après l'approbation bloque en base (mise en file) et dans le code", async () => {
        const env = await freshDatabase();
        const message = await approved(env);
        await env.t.robot.query(
          `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin)
           VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'robot')`,
          [fingerprint(pepper, "email", message.contact.email)]
        );
        await expect(
          refusal(
            env.t.robot.query(
              "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
              [message.id]
            )
          )
        ).resolves.toMatchObject({
          message: "send_refused:suppressed_email",
        });
        expect(await push(env)).toMatchObject({ pushed: 0, cancelled: 1 });
        expect(await messageRow(env, message.reference)).toMatchObject({
          status: "cancelled",
          failure_code: "push_refused:suppressed",
        });
        expect(env.fake.calls.addLead).toBe(0);
      });

      it("un destinataire différent de celui approuvé : refus en base, arrêt recipient_mismatch dans le code", async () => {
        const env = await freshDatabase();
        // En base : l'empreinte du contact a changé depuis l'approbation.
        const changed = await approved(env);
        await env.fx.asReplica(
          "UPDATE prospection.prosp_contacts SET email_fingerprint = $2 WHERE id = $1",
          [changed.contact.id, "e".repeat(64)]
        );
        await expect(
          refusal(
            env.t.robot.query(
              "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
              [changed.id]
            )
          )
        ).resolves.toMatchObject({
          message: "send_refused:recipient_changed",
        });
        await env.fx.asReplica(
          "UPDATE prospection.prosp_messages SET status = 'cancelled' WHERE id = $1",
          [changed.id]
        );
        // Dans le code : l'adresse ne correspond plus à l'empreinte approuvée.
        const message = await approved(env);
        await env.fx.asReplica(
          "UPDATE prospection.prosp_contacts SET email = $2 WHERE id = $1",
          [message.contact.id, `autre.${message.contact.email}`]
        );
        expect(await push(env)).toMatchObject({ pushed: 0, cancelled: 1 });
        expect(await stopState(env)).toEqual({
          general_stop: true,
          stopped_by: "system:recipient_mismatch",
        });
        expect(await alerts(env, "recipient_mismatch")).toEqual([
          {
            dedupe_key: `recipient_mismatch:${message.reference}`,
            entity_ref: message.reference,
          },
        ]);
        expect(await messageRow(env, message.reference)).toMatchObject({
          status: "cancelled",
          failure_code: "push_refused:recipient_mismatch",
        });
        expect(env.fake.calls.addLead).toBe(0);
      });

      it("100 tentatives vers une adresse exclue : aucun appel au séquenceur", async () => {
        const env = await freshDatabase();
        const late = await approved(env);
        const excluded = await draft(env);
        for (const contact of [late.contact, excluded.contact])
          await env.t.robot.query(
            `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin)
             VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'robot')`,
            [fingerprint(pepper, "email", contact.email)]
          );
        for (let attempt = 0; attempt < 100; attempt += 1) {
          await expect(
            refusal(
              approveMessage(env.site, {
                openId: VALIDATOR,
                reference: excluded.reference,
                bodySha256: excluded.bodySha256,
              })
            )
          ).resolves.toMatchObject({
            message: "send_refused:suppressed_email",
          });
          await push(env);
        }
        expect(env.fake.calls.addLead).toBe(0);
        expect(env.fake.leads.size).toBe(0);
        expect((await messageRow(env, excluded.reference)).status).toBe(
          "draft"
        );
        expect((await messageRow(env, late.reference)).status).toBe(
          "cancelled"
        );
        expect(
          await env.fx.rows(
            env.t.superuser,
            "SELECT 1 FROM prospection.prosp_message_approvals WHERE message_id = $1",
            [excluded.id]
          )
        ).toHaveLength(0);
      });

      it("un pied changé après l'approbation annule le message à la transmission, sans appel au séquenceur", async () => {
        const env = await freshDatabase();
        const message = await approved(env);
        await setProspectionSettings(env.site, {
          openId: OWNER,
          senderSignature: "L'équipe médicale",
        });
        expect(await push(env)).toMatchObject({ pushed: 0, cancelled: 1 });
        expect(await messageRow(env, message.reference)).toMatchObject({
          status: "cancelled",
          failure_code: "push_refused:footer_changed",
        });
        expect(env.fake.calls.addLead).toBe(0);
      });

      it("un séquenceur non configuré ne compte aucun essai : le message reste approuvé", async () => {
        const env = await freshDatabase();
        const message = await approved(env);
        env.fake.failNext("addLead", {
          code: "sequencer_unconfigured",
          times: PUSH_MAX_ATTEMPTS,
        });
        for (let pass = 0; pass < PUSH_MAX_ATTEMPTS; pass += 1)
          expect(await push(env)).toMatchObject({
            pushed: 0,
            held: 1,
            failed: 0,
          });
        expect(
          await env.fx.one<{ status: string; push_attempts: number }>(
            env.t.superuser,
            "SELECT status, push_attempts FROM prospection.prosp_messages WHERE reference = $1",
            [message.reference]
          )
        ).toEqual({ status: "approved", push_attempts: 0 });
        expect(await alerts(env, "sequencer_unconfigured")).toHaveLength(1);
        expect(await alerts(env, "push_failed")).toEqual([]);
        expect(await push(env)).toMatchObject({ pushed: 1 });
      });

      it("une panne du séquenceur ne compte aucun essai et arrête la transmission du tick ; un refus du message compte ses essais", async () => {
        const env = await freshDatabase();
        const first = await approved(env);
        const second = await approved(env);
        const attempts = () =>
          env.fx.rows<{ status: string; push_attempts: number }>(
            env.t.superuser,
            "SELECT status, push_attempts FROM prospection.prosp_messages WHERE id IN ($1, $2) ORDER BY id",
            [first.id, second.id]
          );
        // Indisponible, saturé, trop lent, en erreur : un appel par tick, aucun essai compté.
        for (const code of [
          "sequencer_unavailable",
          "sequencer_rate_limited",
          "sequencer_timeout",
          "sequencer_error",
        ]) {
          const calls = env.fake.calls.addLead;
          env.fake.failNext("addLead", { code });
          expect(await push(env)).toEqual({
            pushed: 0,
            cancelled: 0,
            held: 1,
            failed: 0,
          });
          expect(env.fake.calls.addLead).toBe(calls + 1);
        }
        expect(await attempts()).toEqual([
          { status: "approved", push_attempts: 0 },
          { status: "approved", push_attempts: 0 },
        ]);
        expect(await alerts(env, "push_failed")).toEqual([]);
        // Un refus qui porte sur le message compte un essai ; au troisième,
        // « échec ». Le message en échec a pu partir : le suivant attend
        // alors un rapprochement (porte d'envoi).
        env.fake.failNext("addLead", {
          code: "lead_refused",
          times: 2 * PUSH_MAX_ATTEMPTS,
        });
        for (let pass = 1; pass <= PUSH_MAX_ATTEMPTS; pass += 1)
          expect(await push(env)).toMatchObject(
            pass < PUSH_MAX_ATTEMPTS
              ? { pushed: 0, held: 2, failed: 0 }
              : { pushed: 0, held: 1, failed: 1 }
          );
        expect(await attempts()).toEqual([
          { status: "failed", push_attempts: PUSH_MAX_ATTEMPTS },
          { status: "approved", push_attempts: PUSH_MAX_ATTEMPTS - 1 },
        ]);
        expect(await alerts(env, "push_failed")).toEqual([
          {
            dedupe_key: `push_failed:${first.reference}`,
            entity_ref: first.reference,
          },
        ]);
      });

      it("les dates de mise en file et de transmission ne changent qu'avec leur statut", async () => {
        const env = await freshDatabase();
        const sent = await approved(env);
        expect(await push(env)).toMatchObject({ pushed: 1 });
        const waiting = await approved(env);
        for (const [id, change, code] of [
          [sent.id, "queued_at = queued_at - interval '1 day'", "queued_at"],
          [
            sent.id,
            "pushed_at = pushed_at - interval '1 day'",
            "pushed_at_write_once",
          ],
          [waiting.id, "queued_at = now()", "queued_at"],
          [waiting.id, "pushed_at = now()", "pushed_at"],
        ] as const)
          await expect(
            refusal(
              env.t.robot.query(
                `UPDATE prospection.prosp_messages SET ${change} WHERE id = $1`,
                [id]
              )
            ),
            change
          ).resolves.toMatchObject({ message: `message_refused:${code}` });
      });

      it("un redémarrage forcé entre la mise en file et le marquage laisse un seul lead", async () => {
        const env = await freshDatabase();
        const message = await approved(env);
        let crashed!: () => void;
        const crash = new Promise<void>(resolve => {
          crashed = resolve;
        });
        // L'instance s'arrête juste après l'envoi au séquenceur, avant le marquage.
        const dying: SequencerPort = {
          ...env.fake,
          async addLead(lead) {
            await env.fake.addLead(lead);
            crashed();
            return new Promise<never>(() => undefined);
          },
        };
        void push(env, dying);
        await crash;
        await expect
          .poll(async () => (await messageRow(env, message.reference)).status)
          .toBe("queued");
        // Trop tôt, rien n'est repris ; après le délai, findLeadByRef retrouve le lead.
        expect(
          await recoverQueuedMessages(env.robotDb, env.fake, {
            pepper,
            now: Date.now,
          })
        ).toEqual({ pushed: 0, requeued: 0, failed: 0, waiting: 0 });
        expect(
          await recoverQueuedMessages(env.robotDb, env.fake, {
            pepper,
            now: () => Date.now() + QUEUED_RECOVERY_MS + 60_000,
          })
        ).toEqual({ pushed: 1, requeued: 0, failed: 0, waiting: 0 });
        expect(await push(env)).toEqual({
          pushed: 0,
          cancelled: 0,
          held: 0,
          failed: 0,
        });
        expect(env.fake.leads.size).toBe(1);
        expect(env.fake.calls.addLead).toBe(1);
        expect(await messageRow(env, message.reference)).toMatchObject({
          status: "pushed",
          sequencer_lead_ref: env.fake.leads.get(message.reference)!.leadRef,
        });
        expect(await journal(env, "message_pushed")).toContainEqual(
          expect.objectContaining({
            entity_ref: message.reference,
            metadata: { adapter: "fake", recovered: true },
          })
        );
      });
    });

    describe("rapprochement avec le séquenceur", () => {
      /** Une base où un message a été poussé au séquenceur factice. */
      async function pushedEnv() {
        const env = await freshDatabase();
        const message = await approved(env);
        expect(await push(env)).toMatchObject({ pushed: 1 });
        return { env, message };
      }

      const runRow = (env: Env, reference: string) =>
        env.fx.one<{
          outcome: string;
          gaps: Array<{ kind: string; entity_ref: string; gap_key: string }>;
        }>(
          env.t.superuser,
          "SELECT outcome, gaps FROM prospection.prosp_reconciliation_runs WHERE reference = $1",
          [reference]
        );

      it("une journée propre donne « ok », sans arrêt", async () => {
        const { env } = await pushedEnv();
        const result = await reconcile(env);
        expect(result).toMatchObject({ outcome: "ok", gaps: 0 });
        expect((await runRow(env, result.reference)).outcome).toBe("ok");
        expect((await stopState(env)).general_stop).toBe(false);
        expect(await journal(env, "reconciliation_run")).toContainEqual(
          expect.objectContaining({
            actor_ref: "robot:reconcile",
            entity_ref: result.reference,
            metadata: expect.objectContaining({ outcome: "ok", gaps: 0 }),
          })
        );
      });

      const YESTERDAY_NOON = () => {
        const date = new Date(Date.now() - 86_400_000);
        date.setUTCHours(11, 0, 0, 0);
        return date;
      };

      it.each([
        [
          "text_mismatch",
          (env: Env, reference: string) =>
            env.fake.alterLead(reference, {
              text: "Texte retouché chez le séquenceur.",
            }),
        ],
        [
          "missing_at_sequencer",
          (env: Env, reference: string) => env.fake.dropLead(reference),
        ],
        [
          "unknown_at_sequencer",
          async (env: Env) => {
            await env.fake.addLead({
              ref: "lead-etranger-1",
              email: "inconnu@ailleurs.test",
              subject: "Objet",
              text: "Texte.",
              language: "fr",
              campaignRef: CAMPAIGN,
            });
          },
        ],
        [
          "count_mismatch",
          (env: Env, reference: string) =>
            env.fake.emit({
              ref: reference,
              type: "sent",
              occurredAt: YESTERDAY_NOON(),
            }),
        ],
        [
          "sends_to_suppressed",
          async (env: Env, reference: string, contact: FixtureContact) => {
            await env.t.robot.query(
              `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin)
               VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'robot')`,
              [fingerprint(pepper, "email", contact.email)]
            );
            env.fake.emit({
              ref: reference,
              type: "sent",
              occurredAt: new Date(Date.now() + 2_000),
            });
          },
        ],
        [
          "followups_over_limit",
          (env: Env, reference: string) => {
            for (let index = 1; index <= 4; index += 1)
              env.fake.emit({
                ref: reference,
                type: "sent",
                occurredAt: new Date(Date.now() + index * 1_000),
              });
          },
        ],
        [
          "sends_after_reply_or_unsubscribe",
          async (env: Env, reference: string) => {
            await env.fx.asReplica(
              "UPDATE prospection.prosp_messages SET replied_at = now() - interval '1 minute' WHERE reference = $1",
              [reference]
            );
            env.fake.emit({
              ref: reference,
              type: "sent",
              occurredAt: new Date(Date.now() + 2_000),
            });
          },
        ],
        [
          "tracking_on",
          (env: Env) => env.fake.setCampaign(CAMPAIGN, { openTracking: true }),
        ],
        [
          "foreign_campaigns",
          (env: Env) => env.fake.setCampaign("campagne-etrangere"),
        ],
        [
          "suppressions_missing_at_sequencer",
          async (env: Env) => {
            const print = fingerprint(
              pepper,
              "email",
              "opposant@tiers-exemple.fr"
            );
            await env.t.robot.query(
              `INSERT INTO prospection.prosp_suppressions
                 (reference, scope, fingerprint, reason, origin, sequencer_required)
               VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'robot', true)`,
              [print]
            );
            await env.t.robot.query(
              "UPDATE prospection.prosp_suppressions SET forwarded_at = now() WHERE fingerprint = $1",
              [print]
            );
          },
        ],
      ] as const)(
        "l'écart %s est écrit, arrête le robot, met le séquenceur en pause et alerte",
        async (kind, inject) => {
          const { env, message } = await pushedEnv();
          await inject(env, message.reference, message.contact);
          const result = await reconcile(env);
          expect(result.outcome).toBe("gap");
          const run = await runRow(env, result.reference);
          expect(run.outcome).toBe("gap");
          const gap = run.gaps.find(entry => entry.kind === kind);
          expect(gap).toBeDefined();
          // La clé : le type, l'entité et, quand il peut changer, l'état vu.
          expect(gap!.gap_key.startsWith(gapKey(kind, gap!.entity_ref))).toBe(
            true
          );
          expect(await stopState(env)).toEqual({
            general_stop: true,
            stopped_by: "robot:reconcile",
          });
          expect(env.fake.paused()).toBe(true);
          expect(await alerts(env, "reconciliation_gap")).toContainEqual(
            expect.objectContaining({
              dedupe_key: `reconciliation_gap:${gap!.gap_key}`,
            })
          );
        }
      );

      it("un écart historique s'acquitte (propriétaire, motif), la relance du tick suivant rend « ok » et la transmission reprend après la levée", async () => {
        const { env, message } = await pushedEnv();
        env.fake.alterLead(message.reference, {
          text: "Texte retouché chez le séquenceur.",
        });
        const gapRun = await reconcile(env);
        expect(gapRun.outcome).toBe("gap");
        const key = (await runRow(env, gapRun.reference)).gaps.find(
          gap => gap.kind === "text_mismatch"
        )!.gap_key;
        expect(key.startsWith(gapKey("text_mismatch", message.reference))).toBe(
          true
        );
        const ack = {
          runReference: gapRun.reference,
          gapKeys: [key],
          reason:
            "Texte corrigé à la main chez le séquenceur, vérifié le jour même.",
        };
        await expect(
          refusal(
            acknowledgeGaps(env.site, {
              ...ack,
              openId: VALIDATOR,
              isOwner: false,
            })
          )
        ).resolves.toEqual({
          code: "FORBIDDEN",
          message: OWNER_ONLY_ACK_MESSAGE,
        });
        await expect(
          refusal(
            acknowledgeGaps(env.site, {
              ...ack,
              reason: "Trop court",
              openId: OWNER,
              isOwner: true,
            })
          )
        ).resolves.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          acknowledgeGaps(env.site, { ...ack, openId: OWNER, isOwner: true })
        ).resolves.toEqual({ ok: true, acknowledged: 1 });
        expect(await journal(env, "reconciliation_gap_acknowledged")).toEqual([
          expect.objectContaining({
            entity_ref: gapRun.reference,
            metadata: { count: 1, run: gapRun.reference },
          }),
        ]);

        // Un second message, approuvé pendant l'arrêt, attend le rapprochement frais.
        const next = await approved(env);
        await requestReconciliation(env.site, { openId: OWNER });
        const runtime = robotOn(env);
        const tick = await runtime.runPass("tick", await runtime.gates());
        expect(tick.outcome).toBe("done");
        expect(
          tick.outcome === "done" && tick.steps.requestedReconciliation
        ).toBe("ok:0");
        const latest = await env.fx.one<{
          outcome: string;
          acknowledged_count: number;
          trigger: string;
        }>(
          env.t.superuser,
          "SELECT outcome, acknowledged_count, trigger FROM prospection.prosp_reconciliation_runs ORDER BY started_at DESC LIMIT 1"
        );
        expect(latest).toEqual({
          outcome: "ok",
          acknowledged_count: 1,
          trigger: "owner_request",
        });
        await liftProspectionStop(env.site, {
          openId: OWNER,
          reason: "Écart acquitté, rapprochement propre",
        });
        expect(await push(env)).toMatchObject({ pushed: 1 });
        expect((await messageRow(env, next.reference)).status).toBe("pushed");

        // L'acquittement ne couvre que l'état vu : le texte retouché de nouveau ressort.
        env.fake.alterLead(message.reference, {
          text: "Texte retouché une seconde fois chez le séquenceur.",
        });
        const again = await reconcile(env);
        expect(again.outcome).toBe("gap");
        const reopened = (await runRow(env, again.reference)).gaps.find(
          gap => gap.kind === "text_mismatch"
        );
        expect(reopened).toMatchObject({ entity_ref: message.reference });
        expect(reopened!.gap_key).not.toBe(key);
        expect((await stopState(env)).general_stop).toBe(true);
      });

      it("deux cents écarts : le passage se clôt « gap » avec ce que la ligne peut garder, arrête, met en pause et alerte", async () => {
        const { env } = await pushedEnv();
        for (let index = 0; index < 200; index += 1)
          await env.fake.addLead({
            ref: `lead-etranger-${String(index).padStart(3, "0")}`,
            email: `inconnu${index}@ailleurs.test`,
            subject: "Objet",
            text: "Texte.",
            language: "fr",
            campaignRef: CAMPAIGN,
          });
        const result = await reconcile(env);
        expect(result).toMatchObject({ outcome: "gap", gaps: 200 });
        const run = await env.fx.one<{
          outcome: string;
          finished_at: Date | null;
          stored: number;
          size: number;
          counts: Record<string, unknown>;
        }>(
          env.t.superuser,
          `SELECT outcome, finished_at, jsonb_array_length(gaps) AS stored,
             pg_column_size(gaps::text::jsonb) AS size, counts
           FROM prospection.prosp_reconciliation_runs WHERE reference = $1`,
          [result.reference]
        );
        expect(run.outcome).toBe("gap");
        expect(run.finished_at).not.toBeNull();
        expect(run.stored).toBeGreaterThan(50);
        expect(run.stored).toBeLessThan(200);
        expect(run.size).toBeLessThanOrEqual(16_384);
        expect(run.counts).toMatchObject({ gaps: 200, stored: run.stored });
        expect(await stopState(env)).toEqual({
          general_stop: true,
          stopped_by: "robot:reconcile",
        });
        expect(env.fake.paused()).toBe(true);
        const raised = await alerts(env, "reconciliation_gap");
        expect(raised).toHaveLength(run.stored + 1);
        expect(raised).toContainEqual({
          dedupe_key: `reconciliation_gap:${result.reference}:not_stored`,
          entity_ref: result.reference,
        });
      });

      it("tracking_on, foreign_campaigns et suppressions_missing_at_sequencer ne s'acquittent pas", async () => {
        const { env } = await pushedEnv();
        env.fake.setCampaign(CAMPAIGN, { linkTracking: true });
        env.fake.setCampaign("campagne-etrangere");
        const print = fingerprint(pepper, "email", "opposant@tiers-exemple.fr");
        await env.t.robot.query(
          `INSERT INTO prospection.prosp_suppressions
             (reference, scope, fingerprint, reason, origin, sequencer_required)
           VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'robot', true)`,
          [print]
        );
        await env.t.robot.query(
          "UPDATE prospection.prosp_suppressions SET forwarded_at = now() WHERE fingerprint = $1",
          [print]
        );
        const result = await reconcile(env);
        const run = await runRow(env, result.reference);
        const kinds = new Set(run.gaps.map(gap => gap.kind));
        for (const kind of [
          "tracking_on",
          "foreign_campaigns",
          "suppressions_missing_at_sequencer",
        ])
          expect(kinds.has(kind)).toBe(true);
        for (const gap of run.gaps) {
          await expect(
            refusal(
              acknowledgeGaps(env.site, {
                openId: OWNER,
                isOwner: true,
                runReference: result.reference,
                gapKeys: [gap.gap_key],
                reason: "Motif suffisamment long pour être accepté.",
              })
            )
          ).resolves.toMatchObject({ code: "BAD_REQUEST" });
          // La base le refuse aussi.
          await expect(
            refusal(
              env.t.site.query(
                `INSERT INTO prospection.prosp_reconciliation_acks (gap_key, gap_kind, entity_ref, run_id, reason, acknowledged_by)
                 SELECT $2, $3, $4, id, 'Motif suffisamment long pour être accepté.', 'user_owner'
                 FROM prospection.prosp_reconciliation_runs WHERE reference = $1`,
                [result.reference, gap.gap_key, gap.kind, gap.entity_ref]
              )
            )
          ).resolves.toMatchObject({ code: "database" });
        }
      });

      it("une exclusion absente chez le séquenceur est transmise de nouveau quand le robot en tient la valeur, sinon remise « à transmettre »", async () => {
        const { env, message } = await pushedEnv();
        const missing = async (
          scope: "email" | "domain",
          value: string
        ): Promise<string> => {
          const { reference } = await env.fx.one<{ reference: string }>(
            env.t.robot,
            `INSERT INTO prospection.prosp_suppressions
               (reference, scope, fingerprint, domain, reason, origin, sequencer_required)
             VALUES (prospection.new_reference('OPP-'), $1, $2, $3, 'opposition', 'robot', true)
             RETURNING reference`,
            [
              scope,
              fingerprint(pepper, scope, value),
              scope === "domain" ? value : null,
            ]
          );
          await env.t.robot.query(
            "UPDATE prospection.prosp_suppressions SET forwarded_at = now() WHERE reference = $1",
            [reference]
          );
          return reference;
        };
        // Une opposition importée, sans copie ni lead à cette adresse ; un
        // domaine (gardé en clair) ; l'adresse d'un lead du séquenceur.
        const imported = await missing("email", "opposant@tiers-exemple.fr");
        const domain = await missing("domain", "tiers-domaine.fr");
        const leadAddress = await missing("email", message.contact.email);

        const first = await reconcile(env);
        expect(first.outcome).toBe("gap");
        const remedies = await env.fx.rows<{
          entity_ref: string;
          remedy: string;
        }>(
          env.t.superuser,
          `SELECT entity_ref, details->>'remedy' AS remedy FROM prospection.prosp_alerts
           WHERE kind = 'reconciliation_gap' AND details->>'kind' = 'suppressions_missing_at_sequencer'
           ORDER BY entity_ref`
        );
        expect(remedies).toEqual(
          [
            { entity_ref: imported, remedy: "manual" },
            { entity_ref: domain, remedy: "forwarded_again" },
            { entity_ref: leadAddress, remedy: "forwarded_again" },
          ].sort((a, b) => a.entity_ref.localeCompare(b.entity_ref))
        );
        expect(
          env.fake.hasSuppression({
            scope: "domain",
            value: "tiers-domaine.fr",
          })
        ).toBe(true);
        expect(
          env.fake.hasSuppression({
            scope: "email",
            value: message.contact.email,
          })
        ).toBe(true);
        // Sans copie : « à transmettre » de nouveau, plus comptée parmi les exclusions transmises.
        expect(
          await env.fx.rows<{ reference: string; forwarded: boolean }>(
            env.t.superuser,
            `SELECT reference, forwarded_at IS NOT NULL AS forwarded
             FROM prospection.prosp_suppressions WHERE reference IN ($1, $2, $3) ORDER BY reference`,
            [imported, domain, leadAddress]
          )
        ).toEqual(
          [
            { reference: imported, forwarded: false },
            { reference: domain, forwarded: true },
            { reference: leadAddress, forwarded: true },
          ].sort((a, b) => a.reference.localeCompare(b.reference))
        );
        // Le passage suivant ne trouve plus d'écart : la reprise peut suivre son cours.
        expect(await reconcile(env)).toMatchObject({ outcome: "ok", gaps: 0 });
      });

      it("une exclusion reçue du site et perdue par le séquenceur repart de sa ligne scellée au tick suivant", async () => {
        const { env, message } = await pushedEnv();
        const privateKey = parseHandoffPrivateKey(handoff.privateKeyPkcs8);
        await excludeContact(env.site, {
          openId: VALIDATOR,
          contact: message.contact.reference,
          reason: "opposition",
          handoffPublicKey: handoff.publicKeyX,
        });
        await drainSuppressionInbox(env.robotDb, {
          pepper,
          privateKey,
          now: Date.now,
        });
        expect(
          await forwardFromInbox(env.robotDb, env.fake, {
            privateKey,
            now: Date.now,
          })
        ).toEqual({ forwarded: 1, failed: 0 });
        // Le séquenceur perd l'exclusion et le lead : le robot n'en tient plus la valeur en clair.
        const value = { scope: "email" as const, value: message.contact.email };
        env.fake.dropSuppression(value);
        env.fake.dropLead(message.reference);
        expect((await reconcile(env)).outcome).toBe("gap");
        expect(
          await env.fx.rows(
            env.t.superuser,
            `SELECT details->>'remedy' AS remedy FROM prospection.prosp_alerts
             WHERE kind = 'reconciliation_gap' AND details->>'kind' = 'suppressions_missing_at_sequencer'`
          )
        ).toEqual([{ remedy: "inbox" }]);
        expect(
          await env.fx.rows(
            env.t.superuser,
            "SELECT status, last_forward_error FROM prospection.prosp_suppression_inbox WHERE source_ref = $1",
            [message.contact.reference]
          )
        ).toEqual([
          { status: "registered", last_forward_error: "missing_at_sequencer" },
        ]);
        expect(
          await forwardFromInbox(env.robotDb, env.fake, {
            privateKey,
            now: Date.now,
          })
        ).toEqual({ forwarded: 1, failed: 0 });
        expect(env.fake.hasSuppression(value)).toBe(true);
      });

      it("un séquenceur injoignable donne « unavailable » et la mise en file est refusée", async () => {
        const { env } = await pushedEnv();
        expect((await reconcile(env)).outcome).toBe("ok");
        const next = await approved(env);
        env.fake.failNext("reconciliationSnapshot");
        expect((await reconcile(env)).outcome).toBe("unavailable");
        expect(await alerts(env, "reconciliation_unavailable")).toHaveLength(1);
        expect(await push(env)).toMatchObject({ pushed: 0, held: 1 });
        expect((await messageRow(env, next.reference)).status).toBe("approved");
        await expect(
          refusal(
            env.t.robot.query(
              "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
              [next.id]
            )
          )
        ).resolves.toMatchObject({
          message: "send_refused:reconciliation_stale",
        });
      });
    });

    describe("conformité, réponses et faits", () => {
      it("un message poussé sans approbation conforme (garde désactivée) lève sent_without_matching_approval et arrête le robot, une fois par message", async () => {
        const env = await freshDatabase();
        const sent = await approved(env);
        expect(await push(env)).toMatchObject({ pushed: 1 });
        await expect(runComplianceChecks(env.robotDb)).resolves.toMatchObject({
          sent_without_matching_approval: 0,
          sent_to_suppressed: 0,
          sent_to_blocked_country: 0,
        });
        expect((await stopState(env)).general_stop).toBe(false);

        const tampered = await draft(env);
        await env.t.superuser.query(
          "ALTER TABLE prospection.prosp_messages DISABLE TRIGGER prosp_messages_guard"
        );
        try {
          await env.t.superuser.query(
            `UPDATE prospection.prosp_messages
             SET status = 'pushed', queued_at = now(), pushed_at = now(), sequencer_lead_ref = 'lead-contourne'
             WHERE id = $1`,
            [tampered.id]
          );
        } finally {
          await env.t.superuser.query(
            "ALTER TABLE prospection.prosp_messages ENABLE TRIGGER prosp_messages_guard"
          );
        }
        const counts = await runComplianceChecks(env.robotDb);
        expect(counts.sent_without_matching_approval).toBe(1);
        expect(await stopState(env)).toEqual({
          general_stop: true,
          stopped_by:
            "system:compliance_counter:sent_without_matching_approval",
        });
        expect(await alerts(env, "compliance_counter")).toEqual([
          {
            dedupe_key: `compliance_counter:sent_without_matching_approval:${tampered.reference}`,
            entity_ref: tampered.reference,
          },
        ]);
        const status = await env.fx.one<{
          compliance: Record<string, unknown>;
        }>(
          env.t.superuser,
          "SELECT compliance FROM prospection.prosp_status WHERE id = 1"
        );
        expect(status.compliance.sent_without_matching_approval).toBe(1);
        expect(await journal(env, "compliance_check")).toHaveLength(2);

        // L'incident traité et l'arrêt levé, le même message reste compté sans arrêter de nouveau le robot.
        await liftProspectionStop(env.site, {
          openId: OWNER,
          reason: "Incident traité selon « Envoi erroné »",
        });
        expect(
          (await runComplianceChecks(env.robotDb))
            .sent_without_matching_approval
        ).toBe(1);
        expect((await stopState(env)).general_stop).toBe(false);
        expect(await alerts(env, "compliance_counter")).toHaveLength(1);

        // Un nouveau message en cause l'arrête de nouveau : ici, le texte du
        // message poussé changé garde désactivée (l'empreinte enregistrée,
        // restée l'ancienne, est recalculée par le compteur).
        await env.t.superuser.query(
          "ALTER TABLE prospection.prosp_messages DISABLE TRIGGER prosp_messages_guard"
        );
        try {
          await env.t.superuser.query(
            "UPDATE prospection.prosp_messages SET body = body || ' Retouché.' WHERE reference = $1",
            [sent.reference]
          );
        } finally {
          await env.t.superuser.query(
            "ALTER TABLE prospection.prosp_messages ENABLE TRIGGER prosp_messages_guard"
          );
        }
        expect(
          (await runComplianceChecks(env.robotDb))
            .sent_without_matching_approval
        ).toBe(2);
        expect(await stopState(env)).toEqual({
          general_stop: true,
          stopped_by:
            "system:compliance_counter:sent_without_matching_approval",
        });
        expect(await alerts(env, "compliance_counter")).toContainEqual({
          dedupe_key: `compliance_counter:sent_without_matching_approval:${sent.reference}`,
          entity_ref: sent.reference,
        });
      });

      it("des messages en cause restent comptés après l'effacement de leur contact ; une passe les signale tous et n'arrête qu'une fois", async () => {
        const env = await freshDatabase();
        const sent = await approved(env);
        expect(await push(env)).toMatchObject({ pushed: 1 });
        const tampered = [await draft(env), await draft(env)];
        await env.t.superuser.query(
          "ALTER TABLE prospection.prosp_messages DISABLE TRIGGER prosp_messages_guard"
        );
        try {
          for (const message of tampered)
            await env.t.superuser.query(
              `UPDATE prospection.prosp_messages
               SET status = 'pushed', queued_at = now(), pushed_at = now(), sequencer_lead_ref = $2
               WHERE id = $1`,
              [message.id, `lead-contourne-${message.id}`]
            );
        } finally {
          await env.t.superuser.query(
            "ALTER TABLE prospection.prosp_messages ENABLE TRIGGER prosp_messages_guard"
          );
        }
        // Les destinataires se désinscrivent : le robot les efface avant la passe quotidienne.
        for (const contact of [sent.contact, ...tampered.map(m => m.contact)])
          await env.t.robot.query(
            "SELECT prospection.erase_contact($1, 'unsubscribe', 'robot:test', NULL)",
            [contact.id]
          );
        const counts = await runComplianceChecks(env.robotDb);
        // Le message approuvé, effacé depuis, reste conforme ; les deux autres restent en cause.
        expect(counts.sent_without_matching_approval).toBe(2);
        expect(await stopState(env)).toEqual({
          general_stop: true,
          stopped_by:
            "system:compliance_counter:sent_without_matching_approval",
        });
        expect(
          (await alerts(env, "compliance_counter")).map(
            alert => alert.entity_ref
          )
        ).toEqual(
          expect.arrayContaining(tampered.map(message => message.reference))
        );
        expect(await alerts(env, "compliance_counter")).toHaveLength(2);
        expect(await journal(env, "stop_triggered")).toHaveLength(1);
      });

      it("une exclusion ou une fermeture du pays arrivée entre la mise en file et le marquage n'est pas un envoi fautif", async () => {
        const env = await freshDatabase();
        const message = await approved(env);
        await env.t.robot.query(
          "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
          [message.id]
        );
        // Pendant addLead : une opposition de la personne, puis le pays fermé.
        await env.t.robot.query(
          `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin)
           VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'robot')`,
          [fingerprint(pepper, "email", message.contact.email)]
        );
        await env.t.site.query(
          "SELECT prospection.close_country('FR', 'user_owner', 'Fermeture pendant la transmission')"
        );
        await env.t.robot.query(
          `UPDATE prospection.prosp_messages SET status = 'pushed', sequencer_lead_ref = 'lead-pendant',
             pushed_sha256 = $2 WHERE id = $1`,
          [message.id, "0".repeat(64)]
        );
        await expect(runComplianceChecks(env.robotDb)).resolves.toMatchObject({
          sent_without_matching_approval: 0,
          sent_to_suppressed: 0,
          sent_to_blocked_country: 0,
        });
        expect((await stopState(env)).general_stop).toBe(false);
        expect(await alerts(env, "compliance_counter")).toEqual([]);
      });

      it("une réponse annule les brouillons des autres contacts de l'établissement et lève other_contact_active", async () => {
        const env = await freshDatabase();
        const first = await approved(env);
        expect(await push(env)).toMatchObject({ pushed: 1 });
        const colleagueEmail = `soins.${randomBytes(3).toString("hex")}@${first.contact.domain}`;
        const colleague = await env.fx.one<{ id: number; reference: string }>(
          env.t.robot,
          `INSERT INTO prospection.prosp_contacts
             (reference, establishment_id, kind, first_name, last_name, job_title, email, email_fingerprint,
              domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until)
           SELECT prospection.new_reference('CTC-'), c.establishment_id, 'person', 'Autre', 'Personne',
             'Direction des soins', $2, $3, c.domain_fingerprint, 'valid', c.source_id, now(), c.country_rule_id,
             now() + interval '3 years'
           FROM prospection.prosp_contacts c WHERE c.id = $1
           RETURNING id, reference`,
          [
            first.contact.id,
            colleagueEmail,
            fingerprint(pepper, "email", colleagueEmail),
          ]
        );
        const other = await draft(env, {
          contact: {
            ...colleague,
            email: colleagueEmail,
            domain: first.contact.domain,
            establishmentId: first.contact.establishmentId,
          },
        });
        await expect(
          applySequencerEvents(
            env.robotDb,
            [
              {
                id: "evt-reponse-1",
                type: "replied",
                ref: first.reference,
                occurredAt: new Date(),
              },
            ],
            { via: "webhook", pepper }
          )
        ).resolves.toMatchObject({ applied: 1 });
        expect(await messageRow(env, other.reference)).toMatchObject({
          status: "cancelled",
        });
        expect(await alerts(env, "other_contact_active")).toEqual([
          {
            dedupe_key: `other_contact_active:${first.reference}`,
            entity_ref: first.reference,
          },
        ]);
        expect(await journal(env, "message_cancelled")).toContainEqual(
          expect.objectContaining({
            entity_ref: other.reference,
            metadata: expect.objectContaining({
              cause: "other_contact_replied",
            }),
          })
        );
      });

      it("un fait confirmé il y a plus de 12 mois devient « périmé »", async () => {
        const env = await freshDatabase();
        const contact = await env.fx.contact();
        const { reference: establishment } = await env.fx.one<{
          reference: string;
        }>(
          env.t.superuser,
          "SELECT reference FROM prospection.prosp_establishments WHERE id = $1",
          [contact.establishmentId]
        );
        const { reference: source } = await env.fx.one<{ reference: string }>(
          env.t.superuser,
          "SELECT reference FROM prospection.prosp_sources ORDER BY id LIMIT 1"
        );
        const fact = (value: string) =>
          addFact(env.site, {
            openId: VALIDATOR,
            establishment,
            field: "specialty",
            value,
            excerpt: `Le service de ${value} accueille de nouveaux praticiens.`,
            source,
          });
        const old = await fact("néphrologie");
        const recent = await fact("cardiologie");
        await env.fx.asReplica(
          "UPDATE prospection.prosp_evidence SET confirmed_at = now() - interval '13 months' WHERE reference = $1",
          [old.reference]
        );
        await expect(outdateFacts(env.robotDb)).resolves.toBe(1);
        const statuses = await env.fx.rows<{
          reference: string;
          status: string;
        }>(
          env.t.superuser,
          "SELECT reference, status FROM prospection.prosp_evidence ORDER BY id"
        );
        expect(statuses).toEqual([
          { reference: old.reference, status: "outdated" },
          { reference: recent.reference, status: "confirmed" },
        ]);
        expect(await journal(env, "facts_outdated")).toEqual([
          expect.objectContaining({
            actor_kind: "robot",
            metadata: { rows: 1, months: 12 },
          }),
        ]);
      });
    });
  }
);
