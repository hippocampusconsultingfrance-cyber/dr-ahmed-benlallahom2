import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as constants from "../../../shared/prospection/constants";
import {
  ACKABLE_GAP_KINDS,
  reconciliationGap,
} from "../../../shared/prospection/reconciliation";
import {
  MESSAGE_TRANSITIONS,
  isAllowedTransition,
  transitionKey,
  type MessageActor,
} from "../../../shared/prospection/transitions";
import { generateHandoffKeyPair } from "../../exclusionHandoff";
import { messageBodySha256 } from "../messageHash";
import {
  GATE_REFRESH_MS,
  GATE_RETRY_MS,
  createRobotRuntime,
  databaseGate,
} from "../runtime";
import { useLocalNeon } from "../testing/localNeon";
import { useNoNetwork } from "../testing/noNetwork";
import {
  POSTGRES_REQUIRED_MESSAGE,
  candidateBinDirs,
  isUsableBinDir,
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "../testing/postgres";
import {
  FUNCTION_EXECUTE,
  GROUP_ROLES,
  RIGHTS_MATRIX,
  SEQUENCE_USAGE,
  SITE_TABLES_DENIED_TO_ROBOT,
  TABLE_PRIVILEGES,
  type ColumnGrant,
} from "../testing/rightsMatrix";
import {
  MIGRATIONS_FOLDER,
  createRobotTestDb,
  type RobotTestDb,
  type TestPool,
} from "../testing/robotTestDb";
import { createMemoryUrgentChannel } from "../urgentChannel";
import { raiseAlertQuery } from "./alerts";
import { auditInsert, appendAudit, verifyAuditChain } from "./audit";
import { createRobotDb, type RobotDb } from "./client";
import { pepperCheckValue, verifyPepperCheck } from "./pepperCheck";
import { checkRobotRole } from "./roleCheck";
import { completeSpend, reserveSpend } from "./spend";

useNoNetwork();

/**
 * Le schéma prospection sur un vrai PostgreSQL 16 (design § 5, § 9) :
 * migrations depuis zéro par un rôle propriétaire non superutilisateur,
 * matrice des droits, identité du robot, journal sans contournement,
 * changements d'état par acteur, destinataire lié, effacement, arrêt,
 * dépenses, porte principale. Les déclencheurs sont éprouvés aussi sous le
 * rôle propriétaire : ils le lient comme les autres.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;
/** Des binaires de PostgreSQL 16 sur cette machine, même quand le plan vise un serveur partagé. */
const localBinDir = candidateBinDirs(process.env).find(isUsableBinDir);

describe("PostgreSQL des tests (server/robot/testing/postgres.ts)", () => {
  it("échoue en CI sans base au lieu de sauter, et ne vise jamais une base distante", async () => {
    expect(testPostgresPlan({ CI: "true" }, [])).toEqual({
      kind: "missing",
      required: true,
    });
    expect(testPostgresPlan({}, [])).toEqual({
      kind: "missing",
      required: false,
    });
    expect(testPostgresPlan({ REQUIRE_POSTGRES: "true" }, [])).toEqual({
      kind: "missing",
      required: true,
    });
    // Des binaires plus anciens que PostgreSQL 16 sont écartés, même dans le PATH.
    expect(
      testPostgresPlan(
        {},
        ["/opt/pg15/bin", "/opt/pg16/bin"],
        directory => directory === "/opt/pg16/bin"
      )
    ).toEqual({ kind: "local", binDir: "/opt/pg16/bin" });
    expect(testPostgresPlan({}, ["/opt/pg15/bin"], () => false)).toEqual({
      kind: "missing",
      required: false,
    });
    expect(
      testPostgresPlan(
        { ROBOT_TEST_DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/postgres" },
        []
      )
    ).toEqual({
      kind: "external",
      url: "postgresql://u:p@127.0.0.1:5432/postgres",
    });
    await expect(
      startTestPostgres({ kind: "missing", required: true })
    ).rejects.toThrow(POSTGRES_REQUIRED_MESSAGE);
    await expect(
      startTestPostgres({ kind: "missing", required: false })
    ).resolves.toBeNull();
    await expect(
      startTestPostgres({
        kind: "external",
        url: "postgresql://u:p@db.example.com:5432/postgres",
      })
    ).rejects.toThrow(/cette machine/);
  });
});

describe("binaires de PostgreSQL (isUsableBinDir)", () => {
  it("n'accepte que des binaires complets de PostgreSQL 16 ou plus récent", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "robot-pgbin-"));
    try {
      const install = (version: string) => {
        for (const program of ["initdb", "pg_ctl", "postgres"]) {
          const file = path.join(directory, program);
          writeFileSync(
            file,
            `#!/bin/sh\necho "${program} (PostgreSQL) ${version}"\n`
          );
          chmodSync(file, 0o755);
        }
      };
      expect(isUsableBinDir(directory)).toBe(false);
      install("15.8");
      expect(isUsableBinDir(directory)).toBe(false);
      install("16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)");
      expect(isUsableBinDir(directory)).toBe(true);
      install("17.2");
      expect(isUsableBinDir(directory)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

/** La configuration complète du robot, pour une base donnée (porte principale). */
function robotEnv(
  databaseUrl: string,
  exclusionPepper: Buffer,
  handoffPrivateKey: string
) {
  return {
    ROBOT_ENV: "production",
    ROBOT_DATABASE_URL: databaseUrl,
    ROBOT_EXCLUSION_PEPPER: exclusionPepper.toString("base64"),
    ROBOT_HANDOFF_PRIVATE_KEY: handoffPrivateKey,
    CRON_SECRET: `cron-${randomBytes(24).toString("hex")}`,
    ROBOT_EMERGENCY_STOP_TOKEN: `stop-${randomBytes(24).toString("hex")}`,
    ROBOT_URGENT_ALERT_URL: "https://alertes.example/robot/hook-5e2a",
    ROBOT_PROBE_URL_TICK: "https://sondes.example/ping/tick-91c2",
    ROBOT_PROBE_URL_WORK: "https://sondes.example/ping/work-4d8e",
    ROBOT_PROBE_URL_DAILY: "https://sondes.example/ping/daily-0b6f",
  };
}

describe("porte principale quand la base ne répond pas (runtime.ts)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Une base factice : chaque requête échoue, ou rend la ligne donnée. */
  function fakeDb(answer: (call: number) => unknown) {
    let calls = 0;
    const db = {
      async execute() {
        calls += 1;
        return answer(calls);
      },
    } as unknown as RobotDb;
    return { db, calls: () => calls };
  }

  const silent = () =>
    fakeDb(() => {
      throw new Error("connexion interrompue");
    });

  function runtimeOn(db: RobotDb) {
    const handoff = generateHandoffKeyPair();
    let clock = Date.parse("2027-01-04T10:00:00Z");
    let opened = 0;
    const runtime = createRobotRuntime({
      env: robotEnv(
        "postgresql://prosp_robot:secret@127.0.0.1:5432/robot",
        randomBytes(32),
        handoff.privateKeyPkcs8
      ),
      context: "test",
      handoffPublicKey: handoff.publicKeyX,
      urgentChannel: createMemoryUrgentChannel(),
      now: () => clock,
      database: () => {
        opened += 1;
        return db;
      },
    });
    return {
      runtime,
      advance: (ms: number) => (clock += ms),
      opened: () => opened,
    };
  }

  it("un contrôle du rôle sans réponse n'est pas un rôle trop large : aucune alerte, nouvel essai au bout d'une minute", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unreadable = silent();
    expect(await databaseGate(unreadable.db, randomBytes(32))).toEqual({
      core: ["role_check_failed:unreadable"],
      full: [],
      warnings: [],
    });
    // Le seul contrôle du rôle : aucune insertion de l'alerte role_check_failed.
    expect(unreadable.calls()).toBe(1);

    const { runtime, advance, opened } = runtimeOn(silent().db);
    expect((await runtime.gates()).core).toEqual({
      ok: false,
      codes: ["role_check_failed:unreadable"],
    });
    advance(GATE_RETRY_MS - 1);
    await runtime.gates();
    expect(opened()).toBe(1);
    advance(1);
    await runtime.gates();
    expect(opened()).toBe(2);
  });

  it("un rôle trop large lève l'alerte et garde le refus 10 minutes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tooBroad = () =>
      fakeDb(call =>
        call === 1
          ? {
              rows: [
                {
                  owns_objects: false,
                  worker_member: true,
                  site_member: false,
                  neon_superuser: false,
                  attributes: true,
                  schema_create: false,
                  foreign_privilege: false,
                  no_statement_timeout: false,
                },
              ],
            }
          : { rows: [], rowCount: 1 }
      );
    const broad = tooBroad();
    expect((await databaseGate(broad.db, randomBytes(32))).core).toEqual([
      "role_check_failed:attributes",
    ]);
    // Le contrôle du rôle, puis l'alerte.
    expect(broad.calls()).toBe(2);

    const { runtime, advance, opened } = runtimeOn(tooBroad().db);
    expect((await runtime.gates()).core.codes).toEqual([
      "role_check_failed:attributes",
    ]);
    advance(GATE_RETRY_MS);
    await runtime.gates();
    expect(opened()).toBe(1);
    advance(GATE_REFRESH_MS - GATE_RETRY_MS);
    await runtime.gates();
    expect(opened()).toBe(2);
  });
});

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

async function rows<Row = Record<string, unknown>>(
  pool: TestPool,
  text: string,
  values?: unknown[]
): Promise<Row[]> {
  return (await pool.query<Row>(text, values)).rows;
}

async function one<Row = Record<string, unknown>>(
  pool: TestPool,
  text: string,
  values?: unknown[]
): Promise<Row> {
  const [row] = await rows<Row>(pool, text, values);
  return row;
}

/** "ok", ou le message de l'erreur. */
async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return (error as Error).message;
  }
}

/** Une instruction dans une transaction annulée : "ok", ou le message de l'erreur. */
async function attempt(
  pool: TestPool,
  text: string,
  values?: unknown[]
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    return await outcome(client.query(text, values));
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

/** Le premier tableau de valeurs entre guillemets après un repère (définitions SQL). */
function quotedListAfter(source: string, marker: string): string[] {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`marker not found: ${marker}`);
  // Chaque repère finit par le crochet ou la parenthèse qui ouvre la liste.
  const open = start + marker.length - 1;
  const close = source.indexOf(source[open] === "[" ? "]" : ")", open);
  return [...source.slice(open, close).matchAll(/'((?:[^']|'')*)'/g)].map(
    match => match[1].replaceAll("''", "'")
  );
}

const sorted = (values: readonly string[]) => [...values].sort();

describePg("schéma prospection sur PostgreSQL 16", { timeout: 120_000 }, () => {
  let server: TestPostgres;
  let t: RobotTestDb;
  let superuser: TestPool;
  let owner: TestPool;
  let robot: TestPool;
  let site: TestPool;
  let sourceId: number;
  let frRule: number;
  let counter = 0;
  const pepper = randomBytes(32);
  let localNeon: ReturnType<typeof useLocalNeon> | undefined;

  const unique = () => `${++counter}${randomBytes(3).toString("hex")}`;

  /** Sous le superutilisateur, sans déclencheurs (préparer un état). */
  async function asReplica(text: string, values?: unknown[]) {
    const client = await superuser.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(text, values);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function addCountryRule(
    jurisdiction: string,
    options: {
      status?: string;
      regime?: string;
      generic?: boolean;
      names?: boolean;
    } = {}
  ): Promise<number> {
    const { version } = await one<{ version: number }>(
      site,
      "SELECT coalesce(max(version), 0) + 1 AS version FROM prospection.prosp_country_rules WHERE jurisdiction = $1",
      [jurisdiction]
    );
    const status = options.status ?? "active";
    const reviewed = status === "active";
    const { id } = await one<{ id: number }>(
      site,
      `INSERT INTO prospection.prosp_country_rules
         (jurisdiction, version, status, b2b_email_regime, generic_email_allowed, names_allowed,
          legal_note, reviewed_by, reviewed_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'Note juridique de test', $7, $8, 'admin:test') RETURNING id`,
      [
        jurisdiction,
        version,
        status,
        options.regime ?? "opt_out_with_info",
        options.generic ?? true,
        options.names ?? true,
        reviewed ? "admin:test" : null,
        reviewed ? new Date() : null,
      ]
    );
    return id;
  }

  type Establishment = {
    id: number;
    reference: string;
    domain_fingerprint: string;
  };

  async function addEstablishment(jurisdiction = "FR"): Promise<Establishment> {
    const tag = unique();
    const domain = `etab-${tag}.test`;
    return one<Establishment>(
      robot,
      `INSERT INTO prospection.prosp_establishments
         (reference, name, establishment_type, jurisdiction, primary_domain, domain_fingerprint, dedupe_key, source_id)
       VALUES (prospection.new_reference('ETAB-'), $1, 'clinic', $2, $3, $4, $5, $6)
       RETURNING id, reference, domain_fingerprint`,
      [
        `Clinique ${tag}`,
        jurisdiction,
        domain,
        sha256(`domain:${domain}`),
        `${jurisdiction}:${domain}`,
        sourceId,
      ]
    );
  }

  type Contact = { id: number; reference: string; email_fingerprint: string };

  async function addContact(
    establishment: Establishment,
    options: {
      kind?: "person" | "generic_mailbox";
      names?: boolean;
      ruleId?: number;
      collectedAt?: Date;
      sourceUrl?: string;
      pool?: TestPool;
    } = {}
  ): Promise<Contact> {
    const tag = unique();
    const kind = options.kind ?? "person";
    const email = `contact-${tag}@etab.test`;
    return one<Contact>(
      options.pool ?? robot,
      `INSERT INTO prospection.prosp_contacts
         (reference, establishment_id, kind, first_name, last_name, job_title, email, email_fingerprint,
          domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until, source_url)
       VALUES (prospection.new_reference('CTC-'), $1, $2, $3, $4, 'Direction', $5, $6, $7, 'valid', $8, $9, $10, now(), $11)
       RETURNING id, reference, email_fingerprint`,
      [
        establishment.id,
        kind,
        kind === "person" && options.names !== false ? "Prénom" : null,
        kind === "person" && options.names !== false ? "Nom" : null,
        email,
        sha256(`email:${email}`),
        establishment.domain_fingerprint,
        sourceId,
        options.collectedAt ?? new Date(),
        options.ruleId ?? frRule,
        options.sourceUrl ?? null,
      ]
    );
  }

  /** Une page lue (son texte gardé quand il est donné). */
  async function addDocument(
    establishmentId: number,
    options: { url?: string; finalUrl?: string; text?: string } = {}
  ): Promise<{ id: number }> {
    return one<{ id: number }>(
      robot,
      `INSERT INTO prospection.prosp_documents
         (establishment_id, url, final_url, domain, access_decision, text_stored, text, fetched_at, text_purge_at)
       VALUES ($1, $2, $3, 'etab.test', 'allowed', $4::text IS NOT NULL, $4, now(), now() + interval '90 days')
       RETURNING id`,
      [
        establishmentId,
        options.url ?? "https://etab.test/equipe",
        options.finalUrl ?? null,
        options.text ?? null,
      ]
    );
  }

  /** Un fait que le robot tire d'une page (nouvelle, sauf documentId), rattaché à un contact ou non. */
  async function addEvidence(
    establishmentId: number,
    options: {
      contactId?: number | null;
      field?: string;
      value: string;
      excerpt: string;
      documentId?: number;
    }
  ): Promise<{ id: number }> {
    const documentId =
      options.documentId ?? (await addDocument(establishmentId)).id;
    return one<{ id: number }>(robot, evidenceInsert, [
      establishmentId,
      options.contactId ?? null,
      options.field ?? "contact_name",
      options.value,
      options.excerpt,
      documentId,
    ]);
  }
  const evidenceInsert = `INSERT INTO prospection.prosp_evidence
      (reference, establishment_id, contact_id, field, value, excerpt, excerpt_start, document_id, extractor)
    VALUES (prospection.new_reference('EVD-'), $1, $2, $3, $4, $5, 0, $6, 'robot')
    RETURNING id`;

  const draftInsert = `INSERT INTO prospection.prosp_messages
      (reference, contact_id, establishment_id, message_language, subject, body, body_sha256,
       country_rule_id, legal_footer_version, idempotency_key, created_by, retention_until)
    SELECT prospection.new_reference('MSG-'), c.id, c.establishment_id, 'fr', $2, $3, repeat('0', 64),
           $4, 'v1', $5, 'admin:test', now() + interval '3 years'
    FROM prospection.prosp_contacts c WHERE c.id = $1
    RETURNING id, body_sha256`;
  const draftValues = (
    contact: Contact,
    options: { ruleId?: number; subject?: string; body?: string } = {}
  ) => [
    contact.id,
    options.subject ?? "Objet du message",
    options.body ?? "Corps du message.",
    options.ruleId ?? frRule,
    `idem-${unique()}`,
  ];

  async function addDraft(
    contact: Contact,
    options: { ruleId?: number; subject?: string; body?: string } = {}
  ): Promise<{ id: number; body_sha256: string }> {
    return one(site, draftInsert, draftValues(contact, options));
  }

  async function addApproval(messageId: number, recipient = "f".repeat(64)) {
    await site.query(
      `INSERT INTO prospection.prosp_message_approvals
         (message_id, approved_by, body_sha256, recipient_fingerprint, country_rule_id, checks)
       SELECT id, 'admin:test', body_sha256, $2, country_rule_id, '{}'::jsonb
       FROM prospection.prosp_messages WHERE id = $1`,
      [messageId, recipient]
    );
  }

  async function approve(messageId: number) {
    await addApproval(messageId);
    await site.query(
      "UPDATE prospection.prosp_messages SET status = 'approved' WHERE id = $1",
      [messageId]
    );
  }

  async function readyMessage(
    options: { jurisdiction?: string; ruleId?: number } = {}
  ) {
    const establishment = await addEstablishment(options.jurisdiction);
    const contact = await addContact(establishment, { ruleId: options.ruleId });
    const message = await addDraft(contact, { ruleId: options.ruleId });
    await approve(message.id);
    return { establishment, contact, message };
  }

  const queueAttempt = (messageId: number) =>
    attempt(
      robot,
      "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
      [messageId]
    );

  async function setStop(stopped: boolean) {
    const { general_stop } = await one<{ general_stop: boolean }>(
      site,
      "SELECT general_stop FROM prospection.prosp_settings WHERE id = 1"
    );
    if (general_stop === stopped) return;
    if (stopped)
      await site.query(
        "SELECT prospection.trigger_stop('admin', 'test', 'Arrêt pour le test')"
      );
    else
      await site.query(
        "SELECT prospection.lift_stop('test', 'Levée pour le test')"
      );
  }

  async function addReconciliationRun(outcome: string, ageHours = 0) {
    await robot.query(
      `INSERT INTO prospection.prosp_reconciliation_runs (reference, trigger, started_at, finished_at, outcome)
       VALUES (prospection.new_reference('REC-'), 'daily', now() - make_interval(hours => $1), now(), $2)`,
      [ageHours, outcome]
    );
  }

  /** Attend qu'une connexion soit bloquée sur un verrou (pg_stat_activity). */
  async function waitForLock(pid: number) {
    for (let tries = 0; tries < 400; tries++) {
      const { waiting } = await one<{ waiting: boolean }>(
        superuser,
        "SELECT coalesce(bool_or(wait_event_type = 'Lock'), false) AS waiting FROM pg_stat_activity WHERE pid = $1",
        [pid]
      );
      if (waiting) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`connection ${pid} never waited for a lock`);
  }

  /**
   * erase_contact ouvert dans une transaction du robot ; une écriture lancée
   * pendant ce temps sur une autre connexion attend son verrou, puis
   * l'effacement est validé : "ok" ou le refus de l'écriture.
   */
  async function raceWithErasure(
    contactId: number,
    writerPool: TestPool,
    text: string,
    values: unknown[]
  ): Promise<string> {
    const eraser = await robot.connect();
    const writer = await writerPool.connect();
    try {
      await eraser.query("BEGIN");
      await eraser.query(
        "SELECT prospection.erase_contact($1, 'opposition', 'robot:opposition', 'opposition')",
        [contactId]
      );
      const { pid } = (
        await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0];
      const pending = outcome(writer.query(text, values));
      await waitForLock(pid);
      await eraser.query("COMMIT");
      return await pending;
    } finally {
      await eraser.query("ROLLBACK").catch(() => undefined);
      eraser.release();
      writer.release();
    }
  }

  /** count connexions dans le niveau d'isolation donné, chacune avec son instantané pris d'abord. */
  async function underIsolation(
    pool: TestPool,
    count: number,
    level: "REPEATABLE READ" | "SERIALIZABLE",
    text: string,
    values: () => unknown[]
  ): Promise<string[]> {
    const clients = await Promise.all(
      Array.from({ length: count }, () => pool.connect())
    );
    try {
      await Promise.all(
        clients.map(async client => {
          await client.query(`BEGIN ISOLATION LEVEL ${level}`);
          await client.query("SELECT 1");
        })
      );
      return await Promise.all(
        clients.map(async client => {
          const result = await outcome(client.query(text, values()));
          await client.query(result === "ok" ? "COMMIT" : "ROLLBACK");
          return result;
        })
      );
    } finally {
      for (const client of clients) {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    }
  }

  async function addSource(): Promise<number> {
    return (
      await one<{ id: number }>(
        site,
        `INSERT INTO prospection.prosp_sources (reference, name, kind, public_label, license_terms, created_by)
         VALUES (prospection.new_reference('SRC-'), 'Liste officielle de test', 'official_list', 'Liste officielle', 'Licence ouverte', 'admin:test')
         RETURNING id`
      )
    ).id;
  }

  /** Une base neuve, migrée, où aucun message n'a encore été mis en file : les aides y écrivent le temps de run. */
  async function inFreshDatabase(run: () => Promise<void>) {
    const saved = { t, superuser, owner, robot, site, sourceId, frRule };
    const fresh = await createRobotTestDb(server);
    try {
      t = fresh;
      ({ superuser, owner, robot, site } = fresh);
      sourceId = await addSource();
      frRule = await addCountryRule("FR");
      await run();
    } finally {
      ({ t, superuser, owner, robot, site, sourceId, frRule } = saved);
      await fresh.close();
    }
  }

  beforeAll(async () => {
    server = (await startTestPostgres(plan))!;
    t = await createRobotTestDb(server);
    ({ superuser, owner, robot, site } = t);
    localNeon = useLocalNeon();
    sourceId = await addSource();
    frRule = await addCountryRule("FR");
  }, 180_000);

  afterAll(async () => {
    await localNeon?.close();
    await t?.close();
    await server?.stop();
  }, 60_000);

  describe("migrations et lignes initiales", () => {
    it("applique toutes les migrations depuis zéro sous un rôle propriétaire non superutilisateur avec CREATEROLE", async () => {
      const role = await one<{ rolsuper: boolean; rolcreaterole: boolean }>(
        superuser,
        "SELECT rolsuper, rolcreaterole FROM pg_roles WHERE rolname = $1",
        [t.roles.owner]
      );
      expect(role).toEqual({ rolsuper: false, rolcreaterole: true });
      const journal = JSON.parse(
        readFileSync(path.join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf8")
      ) as { entries: { tag: string }[] };
      const { applied } = await one<{ applied: string }>(
        owner,
        "SELECT count(*) AS applied FROM drizzle.__drizzle_migrations"
      );
      expect(Number(applied)).toBe(journal.entries.length);
      expect(journal.entries.slice(-2).map(entry => entry.tag)).toEqual([
        "0006_prospection_schema",
        "0007_prospection_roles_rules",
      ]);
      // Tout le schéma appartient au rôle qui a migré.
      const foreign = await rows(
        superuser,
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'prospection' AND pg_get_userbyid(c.relowner) <> $1`,
        [t.roles.owner]
      );
      expect(foreign).toEqual([]);
    });

    it("rejoue sans erreur les créations des rôles de groupe de 0007", async () => {
      const source = readFileSync(
        path.join(MIGRATIONS_FOLDER, "0007_prospection_roles_rules.sql"),
        "utf8"
      );
      const statements = source
        .split("--> statement-breakpoint")
        .map(statement =>
          statement
            .split("\n")
            .filter(line => !line.startsWith("--"))
            .join("\n")
            .trim()
        )
        .filter(statement => statement.startsWith("DO $$ BEGIN CREATE ROLE"));
      expect(statements).toHaveLength(2);
      for (const pool of [owner, superuser])
        for (const statement of statements)
          expect(await outcome(pool.query(statement))).toBe("ok");
      const groups = await rows<{ rolname: string; rolcanlogin: boolean }>(
        superuser,
        "SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('prosp_worker', 'prosp_site') ORDER BY rolname"
      );
      expect(groups).toEqual([
        { rolname: "prosp_site", rolcanlogin: false },
        { rolname: "prosp_worker", rolcanlogin: false },
      ]);
    });

    it("installe le robot à l'arrêt, plafonds à 0, avec la ligne d'état et la tête de chaîne", async () => {
      expect(
        await one(
          site,
          `SELECT general_stop, stop_reason, stopped_by, monthly_cap_cents, daily_cap_cents,
                  establishment_cap_cents, schema_version, pepper_check
           FROM prospection.prosp_settings`
        )
      ).toEqual({
        general_stop: true,
        stop_reason:
          "Installation : arrêt initial, à lever par le propriétaire",
        stopped_by: "system:migration",
        monthly_cap_cents: 0,
        daily_cap_cents: 0,
        establishment_cap_cents: 0,
        schema_version: constants.ROBOT_SCHEMA_VERSION,
        pepper_check: null,
      });
      expect(
        await rows(
          site,
          "SELECT id, heartbeat_at, findings FROM prospection.prosp_status"
        )
      ).toEqual([{ id: 1, heartbeat_at: null, findings: [] }]);
      expect(
        await rows(owner, "SELECT * FROM prospection.prosp_audit_chain_head")
      ).toEqual([{ id: 1, last_seq: "0", last_hash: null }]);
      expect(
        await rows(
          owner,
          "SELECT count(*)::int AS n FROM prospection.prosp_audit_logs"
        )
      ).toEqual([{ n: 0 }]);
    });
  });

  describe("identité du robot (is_robot_role)", () => {
    it("ne reconnaît que la connexion membre de prosp_worker", async () => {
      const identity = async (pool: TestPool) =>
        await one<{ robot: boolean; actor: string }>(
          pool,
          "SELECT prospection.is_robot_role() AS robot, prospection.actor_class() AS actor"
        );
      expect(await identity(robot)).toEqual({ robot: true, actor: "robot" });
      expect(await identity(site)).toEqual({ robot: false, actor: "site" });
      expect(await identity(owner)).toEqual({ robot: false, actor: "site" });
      expect(await identity(superuser)).toEqual({
        robot: false,
        actor: "site",
      });
    });

    // Le chemin réel : migrer depuis zéro sous un propriétaire qui a le réglage, sur un cluster
    // neuf, où ce propriétaire crée lui-même les groupes. Seul un cluster jetable le permet : sur
    // le serveur partagé (service postgres:16 de la CI), les groupes existent déjà (autre
    // fichier, autre base) et les CREATE ROLE de 0007 n'y font rien. Le test démarre donc son
    // propre cluster dès que la machine a les binaires de PostgreSQL 16 ou plus récent, en CI
    // aussi quand l'image du job les fournit (/usr/lib/postgresql/<version>/bin) ; sans eux,
    // seul le test suivant, qui reproduit le même état, tourne : le chemin réel n'est alors
    // prouvé qu'en local.
    it.runIf(localBinDir !== undefined)(
      "migre depuis zéro sous un propriétaire avec createrole_self_grant = 'set, inherit' : usage de prosp_worker, jamais le robot",
      async () => {
        const fresh = (await startTestPostgres({
          kind: "local",
          binDir: localBinDir!,
        }))!;
        let other: RobotTestDb | undefined;
        try {
          other = await createRobotTestDb(fresh, {
            ownerSettings: { createrole_self_grant: "set, inherit" },
          });
          // Le réglage a joué sur les CREATE ROLE de 0007 : à l'appartenance ADMIN implicite
          // s'ajoute celle que le créateur s'accorde, avec héritage et SET.
          expect(
            await rows(
              other.superuser,
              `SELECT m.admin_option, m.inherit_option, m.set_option, m.grantor = u.oid AS self_granted
               FROM pg_auth_members m
               JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
               WHERE g.rolname = 'prosp_worker' AND u.rolname = $1
               ORDER BY m.admin_option DESC`,
              [other.roles.owner]
            )
          ).toEqual([
            {
              admin_option: true,
              inherit_option: false,
              set_option: false,
              self_granted: false,
            },
            {
              admin_option: false,
              inherit_option: true,
              set_option: true,
              self_granted: true,
            },
          ]);
          expect(
            await one(
              other.owner,
              "SELECT pg_has_role(current_user, 'prosp_worker', 'USAGE') AS usage, prospection.is_robot_role() AS robot, prospection.actor_class() AS actor"
            )
          ).toEqual({ usage: true, robot: false, actor: "site" });
          expect(
            await one(
              other.robot,
              "SELECT prospection.is_robot_role() AS robot"
            )
          ).toEqual({ robot: true });
          // Les déclencheurs le traitent comme le site : il ne lève pas l'arrêt sans raison.
          expect(
            await attempt(
              other.owner,
              "UPDATE prospection.prosp_settings SET general_stop = false"
            )
          ).toBe("settings_refused:lift_reason");
        } finally {
          await other?.close();
          await fresh.stop();
        }
      },
      120_000
    );

    it("refuse aussi un rôle CREATEROLE qui hérite de prosp_worker (createrole_self_grant = 'set, inherit')", async () => {
      const other = await t.createLogin({
        label: "owner2_t",
        attributes: "CREATEROLE",
      });
      await superuser.query(
        `ALTER ROLE "${other.role}" SET createrole_self_grant = 'set, inherit'`
      );
      // Le créateur d'un rôle en reçoit l'usage avec ce réglage…
      const created = `prosp_tmp_${unique()}`;
      const client = await other.pool.connect();
      try {
        expect(
          (
            await client.query<{ setting: string }>(
              "SELECT current_setting('createrole_self_grant') AS setting"
            )
          ).rows[0].setting
        ).toBe("set, inherit");
        await client.query(`CREATE ROLE "${created}" NOLOGIN`);
        expect(
          (
            await client.query<{ usage: boolean }>(
              `SELECT pg_has_role(current_user, '${created}', 'USAGE') AS usage`
            )
          ).rows[0].usage
        ).toBe(true);
      } finally {
        client.release();
      }
      // … ce qu'il aurait eu sur prosp_worker s'il l'avait créé : reproduit ici.
      await superuser.query(
        `GRANT prosp_worker TO "${other.role}" WITH INHERIT TRUE, SET TRUE`
      );
      expect(
        await one(
          other.pool,
          "SELECT pg_has_role(current_user, 'prosp_worker', 'USAGE') AS usage, prospection.is_robot_role() AS robot"
        )
      ).toEqual({ usage: true, robot: false });
      await superuser.query(`DROP ROLE "${created}"`);
    });
  });

  describe("matrice des droits (server/robot/testing/rightsMatrix.ts)", () => {
    it("accorde à chaque groupe, sur chaque table et chaque colonne, exactement les droits de la matrice", async () => {
      const relations = await rows<{ relname: string; oid: number }>(
        owner,
        `SELECT c.relname, c.oid::int AS oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'prospection' AND c.relkind IN ('r', 'v', 'm', 'p', 'f') ORDER BY c.relname`
      );
      expect(sorted(relations.map(relation => relation.relname))).toEqual(
        sorted(Object.keys(RIGHTS_MATRIX))
      );
      const expand = (grant: ColumnGrant | undefined, columns: string[]) =>
        grant === undefined
          ? null
          : grant === "*"
            ? "*"
            : "except" in grant
              ? sorted(columns.filter(column => !grant.except.includes(column)))
              : sorted(grant);
      const mismatches: string[] = [];
      for (const { relname, oid } of relations) {
        const columns = (
          await rows<{ attname: string }>(
            owner,
            "SELECT attname FROM pg_attribute WHERE attrelid = $1 AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
            [oid]
          )
        ).map(column => column.attname);
        for (const role of GROUP_ROLES)
          for (const privilege of TABLE_PRIVILEGES) {
            const { whole } = await one<{ whole: boolean }>(
              owner,
              "SELECT has_table_privilege($1, $2::oid, $3) AS whole",
              [role, oid, privilege]
            );
            let actual: string | string[] | null = whole ? "*" : null;
            if (
              !whole &&
              ["SELECT", "INSERT", "UPDATE", "REFERENCES"].includes(privilege)
            ) {
              const granted = (
                await rows<{ attname: string }>(
                  owner,
                  `SELECT attname FROM pg_attribute
                   WHERE attrelid = $2 AND attnum > 0 AND NOT attisdropped
                     AND has_column_privilege($1, $2::oid, attnum, $3) ORDER BY attname`,
                  [role, oid, privilege]
                )
              ).map(column => column.attname);
              actual = granted.length ? sorted(granted) : null;
            }
            const expected = expand(
              RIGHTS_MATRIX[relname][role][privilege],
              columns
            );
            if (JSON.stringify(actual) !== JSON.stringify(expected))
              mismatches.push(
                `${relname} ${role} ${privilege}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`
              );
          }
      }
      expect(mismatches).toEqual([]);
    });

    it("n'accorde l'exécution d'aucune fonction à PUBLIC, et à chaque groupe celles de la matrice", async () => {
      const functions = await rows<{
        proname: string;
        oid: number;
        public_execute: boolean;
      }>(
        owner,
        `SELECT p.proname, p.oid::int AS oid,
                (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)) AS public_execute
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'prospection'`
      );
      expect(functions.length).toBeGreaterThan(20);
      expect(
        functions.filter(fn => fn.public_execute).map(fn => fn.proname)
      ).toEqual([]);
      for (const role of GROUP_ROLES) {
        const executable = [];
        for (const fn of functions)
          if (
            (
              await one<{ ok: boolean }>(
                owner,
                "SELECT has_function_privilege($1, $2::oid, 'EXECUTE') AS ok",
                [role, fn.oid]
              )
            ).ok
          )
            executable.push(fn.proname);
        expect(sorted(executable), role).toEqual(
          sorted(FUNCTION_EXECUTE[role])
        );
      }
      // Les fonctions SECURITY DEFINER fixent toutes leur search_path.
      expect(
        await rows(
          owner,
          `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'prospection'
             AND NOT coalesce(p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'], false)`
        )
      ).toEqual([]);
    });

    it("donne l'usage des séquences et du schéma, jamais la création, et rien hors du schéma", async () => {
      for (const role of GROUP_ROLES) {
        const usage = await rows<{
          relname: string;
          usage: boolean;
          other: boolean;
        }>(
          owner,
          `SELECT c.relname, has_sequence_privilege($1, c.oid, 'USAGE') AS usage,
                  has_sequence_privilege($1, c.oid, 'SELECT') OR has_sequence_privilege($1, c.oid, 'UPDATE') AS other
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'prospection' AND c.relkind = 'S' ORDER BY c.relname`,
          [role]
        );
        expect(
          usage
            .filter(sequence => sequence.usage)
            .map(sequence => sequence.relname),
          role
        ).toEqual(sorted(SEQUENCE_USAGE[role]));
        expect(usage.filter(sequence => sequence.other)).toEqual([]);
        expect(
          await one(
            owner,
            "SELECT has_schema_privilege($1, 'prospection', 'USAGE') AS usage, has_schema_privilege($1, 'prospection', 'CREATE') AS creation",
            [role]
          )
        ).toEqual({ usage: true, creation: false });
        expect(
          await rows(
            owner,
            `SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'prospection')
               AND (has_table_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                    OR has_any_column_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))`,
            [role]
          )
        ).toEqual([]);
      }
      expect(
        await one(
          owner,
          "SELECT has_schema_privilege('public', 'prospection', 'USAGE') AS usage"
        )
      ).toEqual({ usage: false });
    });

    it("refuse à la connexion du robot la lecture des tables du site", async () => {
      for (const table of SITE_TABLES_DENIED_TO_ROBOT) {
        expect(
          await outcome(robot.query(`SELECT 1 FROM public.${table} LIMIT 1`)),
          table
        ).toMatch(/permission denied/);
        expect(
          await one(
            owner,
            "SELECT has_table_privilege($1, $2, 'SELECT') OR has_any_column_privilege($1, $2, 'SELECT') AS readable",
            [t.roles.robot, `public.${table}`]
          )
        ).toEqual({ readable: false });
      }
    });
  });

  describe("contrôle du rôle au démarrage (roleCheck.ts)", () => {
    it("accepte robot_t ; refuse le superutilisateur, un membre de prosp_site, un rôle qui lit le site, une connexion sans héritage", async () => {
      expect(await checkRobotRole(createRobotDb(t.urls.robot))).toEqual({
        ok: true,
        codes: [],
        warnings: ["statement_timeout_unset"],
      });

      const superCheck = await checkRobotRole(createRobotDb(t.urls.superuser));
      expect(superCheck.ok).toBe(false);
      expect(superCheck.codes).toEqual(
        expect.arrayContaining([
          "role_check_failed:not_worker_member",
          "role_check_failed:attributes",
        ])
      );

      const both = await t.createLogin({
        label: "both_t",
        groups: ["prosp_worker", "prosp_site"],
      });
      expect((await checkRobotRole(createRobotDb(both.url))).codes).toEqual([
        "role_check_failed:site_member",
      ]);

      expect((await checkRobotRole(createRobotDb(t.urls.site))).codes).toEqual([
        "role_check_failed:not_worker_member",
        "role_check_failed:site_member",
      ]);

      const reader = await t.createLogin({
        label: "reader_t",
        groups: ["prosp_worker"],
      });
      await owner.query(
        `GRANT SELECT ON public.cv_applications TO "${reader.role}"`
      );
      expect((await checkRobotRole(createRobotDb(reader.url))).codes).toEqual([
        "role_check_failed:foreign_privilege",
      ]);

      const columnReader = await t.createLogin({
        label: "column_t",
        groups: ["prosp_worker"],
      });
      await owner.query(
        `GRANT SELECT (id) ON public.users TO "${columnReader.role}"`
      );
      expect(
        (await checkRobotRole(createRobotDb(columnReader.url))).codes
      ).toEqual(["role_check_failed:foreign_privilege"]);

      const noInherit = await t.createLogin({
        label: "noinherit_t",
        groups: ["prosp_worker"],
        attributes: "NOINHERIT",
      });
      expect(
        (await checkRobotRole(createRobotDb(noInherit.url))).codes
      ).toEqual(["role_check_failed:not_recognised_as_robot"]);

      const timed = await t.createLogin({
        label: "timed_t",
        groups: ["prosp_worker"],
      });
      await superuser.query(
        `ALTER ROLE "${timed.role}" SET statement_timeout = '30s'`
      );
      expect(await checkRobotRole(createRobotDb(timed.url))).toEqual({
        ok: true,
        codes: [],
        warnings: [],
      });

      // Les rôles prédéfinis donnent des pouvoirs sur le serveur qu'aucun droit sur une table
      // ne montre : membre de l'un d'eux, même sans héritage ou par un autre rôle, refusé.
      for (const predefined of [
        "pg_execute_server_program",
        "pg_read_server_files",
        "pg_write_server_files",
        "pg_read_all_stats",
        "pg_signal_backend",
      ]) {
        const powerful = await t.createLogin({
          label: `predef_${predefined.slice(3, 12)}_t`,
          groups: ["prosp_worker", predefined],
        });
        expect(
          await one(
            powerful.pool,
            "SELECT prospection.is_robot_role() AS robot"
          ),
          predefined
        ).toEqual({ robot: true });
        expect(
          (await checkRobotRole(createRobotDb(powerful.url))).codes,
          predefined
        ).toEqual(["role_check_failed:other_membership"]);
      }
      const indirect = `prosp_tmp_${unique()}`;
      await superuser.query(
        `CREATE ROLE "${indirect}" NOLOGIN IN ROLE pg_read_server_files`
      );
      try {
        const nested = await t.createLogin({
          label: "nested_t",
          groups: ["prosp_worker"],
        });
        await superuser.query(
          `GRANT "${indirect}" TO "${nested.role}" WITH INHERIT FALSE`
        );
        expect((await checkRobotRole(createRobotDb(nested.url))).codes).toEqual(
          ["role_check_failed:other_membership"]
        );
        await superuser.query(`REVOKE "${indirect}" FROM "${nested.role}"`);
      } finally {
        await superuser.query(`DROP ROLE "${indirect}"`);
      }
    });

    it("passe encore avec pg_stat_statements installée (vues lisibles par PUBLIC, objets d'extension écartés)", async () => {
      await superuser.query(
        "CREATE EXTENSION IF NOT EXISTS pg_stat_statements"
      );
      expect(
        Number(
          (
            await one<{ n: string }>(
              robot,
              `SELECT count(*) AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'prospection')
                 AND c.relkind IN ('r', 'v') AND has_table_privilege(c.oid, 'SELECT')`
            )
          ).n
        )
      ).toBeGreaterThan(0);
      expect((await checkRobotRole(createRobotDb(t.urls.robot))).ok).toBe(true);
    });
  });

  describe("journal en ajout seul, chaîné", () => {
    it("refuse UPDATE, DELETE et TRUNCATE au robot, au site et au propriétaire ; la tête de chaîne n'est à aucun groupe", async () => {
      await appendAudit(createRobotDb(t.urls.robot), {
        actorKind: "robot",
        actorRef: "robot:test",
        action: "compliance_check",
        entityType: "journal",
      });
      for (const [name, pool] of [
        ["robot", robot],
        ["site", site],
        ["owner", owner],
      ] as const) {
        for (const statement of [
          "UPDATE prospection.prosp_audit_logs SET actor_ref = 'x'",
          "DELETE FROM prospection.prosp_audit_logs",
          "TRUNCATE prospection.prosp_audit_logs",
        ])
          expect(
            await attempt(pool, statement),
            `${name}: ${statement}`
          ).toMatch(
            name === "owner"
              ? /append_only:prosp_audit_logs/
              : /permission denied/
          );
      }
      for (const pool of [robot, site]) {
        expect(
          await attempt(
            pool,
            "SELECT * FROM prospection.prosp_audit_chain_head"
          )
        ).toMatch(/permission denied/);
        expect(
          await attempt(
            pool,
            "UPDATE prospection.prosp_audit_chain_head SET last_seq = 0"
          )
        ).toMatch(/permission denied/);
        expect(
          await attempt(
            pool,
            "INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, chain_seq, row_hash) VALUES ('robot', 'x', 'compliance_check', 99, repeat('0', 64))"
          )
        ).toMatch(/permission denied/);
      }
      // Les autres tables en ajout seul, même pour le propriétaire : TRUNCATE
      // (déclencheur d'instruction) ici, UPDATE et DELETE sur des lignes plus bas.
      for (const table of [
        "prosp_message_approvals",
        "prosp_message_events",
        "prosp_country_rules",
        "prosp_reconciliation_acks",
        "prosp_suppressions",
        "prosp_settings",
      ])
        expect(
          await attempt(owner, `TRUNCATE prospection.${table} CASCADE`),
          table
        ).toMatch(/append_only/);
      for (const table of ["prosp_country_rules", "prosp_settings"])
        expect(
          await attempt(owner, `DELETE FROM prospection.${table}`)
        ).toMatch(new RegExp(`append_only:${table}`));
    });

    it("n'a aucun réglage de session qui contourne refuse_change", async () => {
      const definition = await one<{ args: number; body: string }>(
        owner,
        "SELECT pronargs::int AS args, prosrc AS body FROM pg_proc WHERE oid = 'prospection.refuse_change'::regproc"
      );
      expect(definition.args).toBe(0);
      expect(definition.body).not.toMatch(/current_setting|TG_ARGV|IF\b/i);
      expect(
        await attempt(owner, "SET session_replication_role = replica")
      ).toMatch(/permission denied/);
      const client = await owner.connect();
      try {
        await client.query("BEGIN");
        for (const setting of [
          "prospection.bypass",
          "app.audit_bypass",
          "prospection.allow_change",
        ])
          await client.query(`SELECT set_config($1, 'on', true)`, [setting]);
        expect(
          await outcome(
            client.query(
              "UPDATE prospection.prosp_audit_logs SET actor_ref = 'x'"
            )
          )
        ).toMatch(/append_only/);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("garde une chaîne contiguë sous 10 écritures concurrentes, et refuse une métadonnée qui contient une adresse", async () => {
      const robotDb = createRobotDb(t.urls.robot);
      const siteDb = createRobotDb(t.urls.site);
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          index % 2 === 0
            ? appendAudit(robotDb, {
                actorKind: "robot",
                actorRef: `robot:writer_${index}`,
                action: "compliance_check",
                metadata: { index },
              })
            : site.query(
                `INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, metadata)
                 VALUES ('admin', $1, 'journal_exported', '{}'::jsonb)`,
                [`writer_${index}`]
              )
        )
      );
      const sequence = (
        await rows<{ chain_seq: string }>(
          site,
          "SELECT chain_seq FROM prospection.prosp_audit_logs ORDER BY chain_seq"
        )
      ).map(row => Number(row.chain_seq));
      expect(sequence).toEqual(sequence.map((_, index) => index + 1));
      expect(await verifyAuditChain(robotDb)).toBeNull();
      expect(await verifyAuditChain(siteDb)).toBeNull();

      expect(() =>
        auditInsert(robotDb, {
          actorKind: "robot",
          actorRef: "robot:test",
          action: "compliance_check",
          metadata: { note: "x@y.test" },
        })
      ).toThrow("audit_refused:metadata_address");
      expect(
        await attempt(
          robot,
          `INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action, metadata)
           VALUES ('robot', 'robot:test', 'compliance_check', '{"note": "x@y.test"}'::jsonb)`
        )
      ).toMatch(/prosp_audit_logs_metadata_check/);
      expect(
        await attempt(
          robot,
          `INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action) VALUES ('admin', 'x', 'compliance_check')`
        )
      ).toMatch(/audit_refused:actor_kind/);
      expect(
        await attempt(
          site,
          `INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action) VALUES ('robot', 'x', 'compliance_check')`
        )
      ).toMatch(/audit_refused:actor_kind/);
    });

    it("lie l'attribution à la session : ni acte du seul site écrit par le robot, ni acte du seul robot écrit par le site", async () => {
      const line = (actorKind: string, actorRef: string, action: string) =>
        `INSERT INTO prospection.prosp_audit_logs (actor_kind, actor_ref, action) VALUES ('${actorKind}', '${actorRef}', '${action}')`;
      // Le robot : jamais une référence d'administrateur, quelle que soit la casse, ni une
      // référence hors de son alphabet ; jamais un acte du seul site (dérogation du
      // propriétaire, export des droits ou du journal compris).
      for (const actorRef of [
        "admin:owner",
        "Admin:owner-open-id",
        "ADMIN",
        " admin:owner",
        "robot owner",
        "robot:é",
      ])
        expect(
          await attempt(robot, line("system", actorRef, "compliance_check")),
          actorRef
        ).toBe("audit_refused:actor_ref");
      expect(constants.SITE_ONLY_AUDIT_ACTIONS).toEqual(
        expect.arrayContaining([
          "opposition_override",
          "rights_exported",
          "journal_exported",
        ])
      );
      for (const action of constants.SITE_ONLY_AUDIT_ACTIONS)
        expect(
          await attempt(robot, line("system", "system:test", action)),
          action
        ).toBe("audit_refused:site_action");
      // Le site et le propriétaire : seulement admin (system est au robot, comme pour un
      // arrêt), jamais une référence du robot ou de system, jamais un acte du seul robot.
      for (const pool of [site, owner]) {
        for (const actorKind of ["system", "robot"])
          expect(
            await attempt(
              pool,
              line(actorKind, "system:recipient_mismatch", "stop_triggered")
            ),
            actorKind
          ).toBe("audit_refused:actor_kind");
        for (const actorRef of [
          "robot:pepper_check",
          "ROBOT:sequencer",
          "system:recipient_mismatch",
          "System",
        ])
          expect(
            await attempt(pool, line("admin", actorRef, "compliance_check")),
            actorRef
          ).toBe("audit_refused:actor_ref");
        for (const action of constants.ROBOT_ONLY_AUDIT_ACTIONS)
          expect(
            await attempt(pool, line("admin", "site-test", action)),
            action
          ).toBe("audit_refused:robot_action");
      }
      // trigger_stop applique les mêmes règles, avant d'écrire sa ligne.
      expect(
        await attempt(
          robot,
          "SELECT prospection.trigger_stop('system', 'Admin:owner', 'Arrêt de test')"
        )
      ).toBe("stop_refused:actor_ref");
      expect(
        await attempt(
          site,
          "SELECT prospection.trigger_stop('admin', 'System:robot', 'Arrêt de test')"
        )
      ).toBe("stop_refused:actor_ref");
      // Ce que chacun fait vraiment passe.
      expect(
        await attempt(robot, line("system", "robot:test", "message_pushed"))
      ).toBe("ok");
      expect(
        await attempt(site, line("admin", "owner-open-id", "message_approved"))
      ).toBe("ok");
      // Les deux listes ne se recouvrent pas.
      expect(
        constants.SITE_ONLY_AUDIT_ACTIONS.filter(action =>
          (constants.ROBOT_ONLY_AUDIT_ACTIONS as readonly string[]).includes(
            action
          )
        )
      ).toEqual([]);
    });

    it("détecte une ligne retouchée par un superutilisateur, et une tête qui ne suit pas (-1)", async () => {
      // Une base à part : la retouche casse la chaîne pour de bon.
      const other = await createRobotTestDb(server);
      try {
        const db = createRobotDb(other.urls.robot);
        for (let index = 0; index < 3; index++)
          await appendAudit(db, {
            actorKind: "robot",
            actorRef: "robot:test",
            action: "compliance_check",
            metadata: { index },
          });
        expect(await verifyAuditChain(db)).toBeNull();
        const client = await other.superuser.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query(
            "UPDATE prospection.prosp_audit_logs SET actor_ref = 'robot:altered' WHERE chain_seq = 2"
          );
          await client.query("COMMIT");
        } finally {
          client.release();
        }
        expect(await verifyAuditChain(db)).toBe(2);
        await other.superuser.query(
          `SET session_replication_role = replica;
           UPDATE prospection.prosp_audit_logs SET actor_ref = 'robot:test' WHERE chain_seq = 2;
           SET session_replication_role = origin;`
        );
        expect(await verifyAuditChain(db)).toBeNull();
        await other.superuser.query(
          "UPDATE prospection.prosp_audit_chain_head SET last_seq = last_seq + 1"
        );
        expect(await verifyAuditChain(db)).toBe(-1);
        await other.superuser.query(
          "UPDATE prospection.prosp_audit_chain_head SET last_seq = last_seq - 1"
        );
        await other.superuser.query(
          `SET session_replication_role = replica;
           DELETE FROM prospection.prosp_audit_logs WHERE chain_seq = 3;
           SET session_replication_role = origin;`
        );
        expect(await verifyAuditChain(db)).toBe(-1);
      } finally {
        await other.close();
      }
    });
  });

  describe("arrêt général, réglages et contrôle du poivre", () => {
    it("ne laisse lever l'arrêt qu'au site et au propriétaire, avec une raison d'au moins 10 caractères", async () => {
      expect(
        await attempt(
          robot,
          "SELECT prospection.lift_stop('x', 'Raison assez longue')"
        )
      ).toMatch(/permission denied/);
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_settings SET general_stop = false"
        )
      ).toMatch(/permission denied/);
      expect(
        await attempt(site, "SELECT prospection.lift_stop('test', 'court')")
      ).toMatch(/lift_refused:reason/);
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_settings SET general_stop = false, lifted_by = 'admin:x', lift_reason = 'court'"
        )
      ).toMatch(/settings_refused:lift_reason/);
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_settings SET general_stop = false, lifted_by = 'admin:x', lift_reason = 'Raison assez longue'"
        )
      ).toBe("ok");
      expect(
        await one(
          site,
          "SELECT prospection.lift_stop('test', 'Raison assez longue') AS lifted"
        )
      ).toEqual({ lifted: true });
      const lifted = await one(
        site,
        "SELECT general_stop, lifted_by, lifted_at IS NOT NULL AS dated FROM prospection.prosp_settings"
      );
      expect(lifted).toEqual({
        general_stop: false,
        lifted_by: "admin:test",
        dated: true,
      });

      // Le robot arrête (robot ou system), jamais au nom d'un administrateur.
      expect(
        await attempt(
          robot,
          "SELECT prospection.trigger_stop('admin', 'x', 'raison')"
        )
      ).toMatch(/stop_refused:actor_kind/);
      expect(
        await attempt(
          site,
          "SELECT prospection.trigger_stop('robot', 'x', 'raison')"
        )
      ).toMatch(/stop_refused:actor_kind/);
      expect(
        await one(
          robot,
          "SELECT prospection.trigger_stop('system', 'reconciliation_gap', 'Écart de rapprochement') AS stopped"
        )
      ).toEqual({ stopped: true });
      expect(
        await one(
          robot,
          "SELECT prospection.trigger_stop('robot', 'test', 'encore') AS stopped"
        )
      ).toEqual({ stopped: false });
      expect(
        await one(
          site,
          "SELECT general_stop, stopped_by FROM prospection.prosp_settings"
        )
      ).toEqual({
        general_stop: true,
        stopped_by: "system:reconciliation_gap",
      });
      expect(
        await rows(
          site,
          "SELECT kind, severity FROM prospection.prosp_alerts WHERE kind = 'general_stop'"
        )
      ).toEqual([{ kind: "general_stop", severity: "urgent" }]);
      expect(
        await rows(
          site,
          "SELECT action, actor_kind FROM prospection.prosp_audit_logs WHERE action IN ('stop_triggered', 'stop_lifted') ORDER BY chain_seq"
        )
      ).toEqual([
        { action: "stop_lifted", actor_kind: "admin" },
        { action: "stop_triggered", actor_kind: "system" },
      ]);
    });

    it("exige à chaque levée son auteur et sa raison : un arrêt efface ceux de la levée précédente, même pour le propriétaire", async () => {
      await setStop(false);
      const settings = () =>
        one(
          site,
          "SELECT general_stop, lifted_by, lift_reason, lifted_at IS NOT NULL AS dated FROM prospection.prosp_settings"
        );
      expect(await settings()).toEqual({
        general_stop: false,
        lifted_by: "admin:test",
        lift_reason: "Levée pour le test",
        dated: true,
      });
      // Levé : l'auteur et la raison de la levée ne changent pas.
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_settings SET lift_reason = 'Une autre raison bien longue'"
        )
      ).toBe("settings_refused:lift_columns");
      expect(
        await one(
          robot,
          "SELECT prospection.trigger_stop('system', 'reconciliation_gap', 'Écart de rapprochement') AS stopped"
        )
      ).toEqual({ stopped: true });
      expect(await settings()).toEqual({
        general_stop: true,
        lifted_by: null,
        lift_reason: null,
        dated: false,
      });
      // Une levée nue, ou préparée à l'avance, est refusée au propriétaire.
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_settings SET general_stop = false"
        )
      ).toBe("settings_refused:lift_reason");
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_settings SET lifted_by = 'admin:x', lift_reason = 'Raison préparée assez longue'"
        )
      ).toBe("settings_refused:lift_columns");
      const lifts = async () =>
        (
          await one<{ n: number }>(
            site,
            "SELECT count(*)::int AS n FROM prospection.prosp_audit_logs WHERE action = 'stop_lifted'"
          )
        ).n;
      const before = await lifts();
      expect(
        await one(
          site,
          "SELECT prospection.lift_stop('test', 'Seconde levée, écart compris') AS lifted"
        )
      ).toEqual({ lifted: true });
      expect(await settings()).toEqual({
        general_stop: false,
        lifted_by: "admin:test",
        lift_reason: "Seconde levée, écart compris",
        dated: true,
      });
      expect(await lifts()).toBe(before + 1);
    });

    it("refuse au robot les autres réglages ; le contrôle du poivre s'écrit une fois ; la version du schéma ne baisse pas", async () => {
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_settings SET monthly_cap_cents = 100"
        )
      ).toMatch(/permission denied/);
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_settings SET schema_version = 0"
        )
      ).toMatch(/settings_refused:schema_version/);

      const db = createRobotDb(t.urls.robot);
      const writes = await Promise.all([
        verifyPepperCheck(db, pepper),
        verifyPepperCheck(db, pepper),
      ]);
      expect(sorted(writes)).toEqual(["ok", "written"]);
      expect(
        await one(site, "SELECT pepper_check FROM prospection.prosp_settings")
      ).toEqual({ pepper_check: pepperCheckValue(pepper) });
      expect(
        await rows(
          site,
          "SELECT actor_kind, action FROM prospection.prosp_audit_logs WHERE action = 'pepper_check_written'"
        )
      ).toEqual([{ actor_kind: "system", action: "pepper_check_written" }]);
      expect(await verifyPepperCheck(db, pepper)).toBe("ok");
      expect(await verifyPepperCheck(db, randomBytes(32))).toBe("mismatch");
      expect(
        await attempt(
          robot,
          `UPDATE prospection.prosp_settings SET pepper_check = repeat('a', 64)`
        )
      ).toMatch(/settings_refused:pepper_check_write_once/);
      expect(
        await attempt(
          owner,
          `UPDATE prospection.prosp_settings SET pepper_check = repeat('a', 64)`
        )
      ).toMatch(/settings_refused:pepper_check_write_once/);
      // Le robot écrit son curseur et sa pause, rien d'autre.
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_settings SET sequencer_cursor = 'c-1', sequencer_paused_at = now()"
        )
      ).toBe("ok");
    });
  });

  describe("règles pays", () => {
    it("suit les versions, refuse le robot et toute modification, et calcule « sendable »", async () => {
      expect(
        await attempt(
          robot,
          "INSERT INTO prospection.prosp_country_rules (jurisdiction, version, status, b2b_email_regime, legal_note, created_by) VALUES ('ES', 1, 'blocked', 'opt_in', 'x', 'robot')"
        )
      ).toMatch(/permission denied/);
      expect(
        await attempt(
          site,
          "INSERT INTO prospection.prosp_country_rules (jurisdiction, version, status, b2b_email_regime, legal_note, created_by) VALUES ('FR', 5, 'blocked', 'opt_in', 'x', 'admin:x')"
        )
      ).toMatch(/country_rule_refused:version/);
      expect(
        await attempt(
          site,
          "INSERT INTO prospection.prosp_country_rules (jurisdiction, version, status, b2b_email_regime, legal_note, created_by) VALUES ('IT', 1, 'active', 'opt_out_with_info', 'x', 'admin:x')"
        )
      ).toMatch(/prosp_country_rules_active_check/);
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_country_rules SET status = 'blocked'"
        )
      ).toMatch(/append_only:prosp_country_rules/);
      await addCountryRule("PT", { regime: "opt_in" });
      await addCountryRule("NL", { regime: "soft_opt_in" });
      await addCountryRule("DK", {
        status: "to_review",
        regime: "unknown_block",
      });
      expect(
        await rows(
          robot,
          "SELECT jurisdiction, sendable FROM prospection.v_current_country_rules WHERE jurisdiction IN ('FR', 'PT', 'NL', 'DK') ORDER BY jurisdiction"
        )
      ).toEqual([
        { jurisdiction: "DK", sendable: false },
        { jurisdiction: "FR", sendable: true },
        { jurisdiction: "NL", sendable: true },
        { jurisdiction: "PT", sendable: false },
      ]);
    });

    it("« Fermer le pays » : version bloquée, messages approuvés annulés, alerte pour ceux déjà en file", async () => {
      await setStop(false);
      await addReconciliationRun("ok");
      const beRule = await addCountryRule("BE");
      const approvedOne = await readyMessage({
        jurisdiction: "BE",
        ruleId: beRule,
      });
      const queuedOne = await readyMessage({
        jurisdiction: "BE",
        ruleId: beRule,
      });
      await robot.query(
        "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
        [queuedOne.message.id]
      );
      expect(
        await attempt(
          robot,
          "SELECT prospection.close_country('BE', 'x', 'Fermeture pour test')"
        )
      ).toMatch(/permission denied/);
      expect(
        await one(
          site,
          "SELECT prospection.close_country('BE', 'test', 'Fermeture pour test') IS NOT NULL AS closed"
        )
      ).toEqual({ closed: true });
      expect(
        await one(
          site,
          "SELECT version, status, sendable FROM prospection.v_current_country_rules WHERE jurisdiction = 'BE'"
        )
      ).toEqual({ version: 2, status: "blocked", sendable: false });
      expect(
        await rows(
          site,
          "SELECT id, status FROM prospection.prosp_messages WHERE id IN ($1, $2) ORDER BY id",
          [approvedOne.message.id, queuedOne.message.id]
        )
      ).toEqual([
        { id: approvedOne.message.id, status: "cancelled" },
        { id: queuedOne.message.id, status: "queued" },
      ]);
      expect(
        await rows(
          site,
          "SELECT severity, details FROM prospection.prosp_alerts WHERE kind = 'country_closed_pushed_messages'"
        )
      ).toEqual([
        {
          severity: "warning",
          details: { jurisdiction: "BE", version: 2, count: 1 },
        },
      ]);
      expect(
        await rows(
          site,
          "SELECT entity_ref, metadata FROM prospection.prosp_audit_logs WHERE action = 'country_closed'"
        )
      ).toEqual([
        {
          entity_ref: "BE",
          metadata: { version: 2, cancelled: 1, queued_or_pushed: 1 },
        },
      ]);
    });
  });

  describe("contacts (contacts_guard)", () => {
    it("refuse un contact exclu (adresse, domaine), un nom interdit, une règle non courante, un contact trop ancien", async () => {
      const establishment = await addEstablishment();
      const excluded = `exclu-${unique()}@etab.test`;
      await robot.query(
        `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin)
         VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'robot')`,
        [sha256(`email:${excluded}`)]
      );
      const insertContact = (values: {
        email: string;
        domainFingerprint?: string;
        names?: boolean;
        ruleId?: number;
        collectedAt?: Date;
        kind?: string;
        establishmentId?: number;
      }) =>
        attempt(
          robot,
          `INSERT INTO prospection.prosp_contacts
             (reference, establishment_id, kind, first_name, last_name, email, email_fingerprint,
              domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until)
           VALUES (prospection.new_reference('CTC-'), $1, $2, $3, $3, $4, $5, $6, 'valid', $7, $8, $9, now())`,
          [
            values.establishmentId ?? establishment.id,
            values.kind ?? "person",
            values.names === false ? null : "Nom",
            values.email,
            sha256(`email:${values.email}`),
            values.domainFingerprint ?? establishment.domain_fingerprint,
            sourceId,
            values.collectedAt ?? new Date(),
            values.ruleId ?? frRule,
          ]
        );
      expect(await insertContact({ email: excluded })).toBe("contact_excluded");

      const blockedDomain = sha256(`domain:bloque-${unique()}.test`);
      await robot.query(
        `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, domain, reason, origin)
         VALUES (prospection.new_reference('OPP-'), 'domain', $1, 'bloque.test', 'opposition', 'robot')`,
        [blockedDomain]
      );
      expect(
        await insertContact({
          email: `a-${unique()}@bloque.test`,
          domainFingerprint: blockedDomain,
        })
      ).toBe("contact_excluded");

      const deRule = await addCountryRule("DE", { names: false });
      const german = await addEstablishment("DE");
      expect(
        await insertContact({
          email: `b-${unique()}@etab.test`,
          ruleId: deRule,
          establishmentId: german.id,
          domainFingerprint: german.domain_fingerprint,
        })
      ).toBe("contact_refused:names_not_allowed");
      expect(
        await insertContact({
          email: `c-${unique()}@etab.test`,
          ruleId: deRule,
          names: false,
          establishmentId: german.id,
          domainFingerprint: german.domain_fingerprint,
        })
      ).toBe("ok");
      expect(
        await insertContact({
          email: `d-${unique()}@etab.test`,
          ruleId: deRule,
        })
      ).toBe("contact_refused:country_rule_not_current");

      const old = new Date(Date.now() - 29 * 86_400_000);
      expect(
        await insertContact({
          email: `e-${unique()}@etab.test`,
          collectedAt: old,
        })
      ).toBe("contact_refused:too_old_to_inform");
      expect(
        await insertContact({
          email: `f-${unique()}@etab.test`,
          collectedAt: old,
          kind: "generic_mailbox",
          names: false,
        })
      ).toBe("ok");
    });

    it("garde au plus deux contacts actifs par établissement, même sous écritures concurrentes", async () => {
      const establishment = await addEstablishment();
      const results = await Promise.all(
        Array.from({ length: 6 }, () => outcome(addContact(establishment)))
      );
      expect(results.filter(result => result === "ok")).toHaveLength(2);
      expect(
        results.filter(result => result === "contact_refused:too_many_contacts")
      ).toHaveLength(4);
    });

    it("refuse les contrôles sous verrou hors de READ COMMITTED : aucun troisième contact actif en REPEATABLE READ", async () => {
      const establishment = await addEstablishment();
      const insert = `INSERT INTO prospection.prosp_contacts
          (reference, establishment_id, kind, first_name, last_name, email, email_fingerprint,
           domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until)
        VALUES (prospection.new_reference('CTC-'), $1, 'person', 'Prénom', 'Nom', $2, $3, $4, 'valid', $5, now(), $6, now())`;
      const values = () => {
        const email = `iso-${unique()}@etab.test`;
        return [
          establishment.id,
          email,
          sha256(`email:${email}`),
          establishment.domain_fingerprint,
          sourceId,
          frRule,
        ];
      };
      for (const level of ["REPEATABLE READ", "SERIALIZABLE"] as const)
        expect(
          await underIsolation(robot, 6, level, insert, values),
          level
        ).toEqual(Array(6).fill("contact_refused:isolation"));
      expect(
        await one(
          site,
          "SELECT count(*)::int AS n FROM prospection.prosp_contacts WHERE establishment_id = $1",
          [establishment.id]
        )
      ).toEqual({ n: 0 });
    });

    it("compte un contact qui redevient actif, et garde « ne plus contacter » jusqu'à l'effacement", async () => {
      const establishment = await addEstablishment();
      const first = await addContact(establishment);
      const second = await addContact(establishment);
      expect(await outcome(addContact(establishment))).toBe(
        "contact_refused:too_many_contacts"
      );
      const setStatus = (id: number, status: string) =>
        attempt(
          robot,
          "UPDATE prospection.prosp_contacts SET status = $2 WHERE id = $1",
          [id, status]
        );
      await robot.query(
        "UPDATE prospection.prosp_contacts SET status = 'bounced' WHERE id = $1",
        [second.id]
      );
      await addContact(establishment);
      expect(await setStatus(second.id, "new")).toBe(
        "contact_refused:too_many_contacts"
      );
      await robot.query(
        "UPDATE prospection.prosp_contacts SET status = 'do_not_contact' WHERE id = $1",
        [first.id]
      );
      for (const status of ["new", "in_sequence", "replied", "bounced"])
        expect(await setStatus(first.id, status), status).toBe(
          "contact_refused:do_not_contact_is_final"
        );
      // Une place libérée, l'adresse en échec peut redevenir active.
      expect(await setStatus(second.id, "new")).toBe("ok");
      await robot.query(
        "UPDATE prospection.prosp_contacts SET status = 'new' WHERE id = $1",
        [second.id]
      );
      expect(
        await one(
          site,
          "SELECT count(*)::int AS n FROM prospection.prosp_contacts WHERE establishment_id = $1 AND status IN ('new', 'in_sequence', 'replied')",
          [establishment.id]
        )
      ).toEqual({ n: 2 });
      // Le contact à ne plus contacter s'efface encore.
      expect(
        await one(
          robot,
          "SELECT prospection.erase_contact($1, 'opposition', 'robot:test', NULL) AS erased",
          [first.id]
        )
      ).toEqual({ erased: true });
    });

    it("voit une exclusion inscrite pendant l'insertion (verrou de l'empreinte) : contact_excluded", async () => {
      const opposed = await addContact(await addEstablishment());
      const { email } = await one<{ email: string }>(
        site,
        "SELECT email FROM prospection.prosp_contacts WHERE id = $1",
        [opposed.id]
      );
      const elsewhere = await addEstablishment();
      expect(
        await raceWithErasure(
          opposed.id,
          robot,
          `INSERT INTO prospection.prosp_contacts
             (reference, establishment_id, kind, first_name, last_name, email, email_fingerprint,
              domain_fingerprint, email_status, source_id, collected_at, country_rule_id, retention_until)
           VALUES (prospection.new_reference('CTC-'), $1, 'person', 'Prénom', 'Nom', $2, $3, $4, 'valid', $5, now(), $6, now())`,
          [
            elsewhere.id,
            email,
            opposed.email_fingerprint,
            elsewhere.domain_fingerprint,
            sourceId,
            frRule,
          ]
        )
      ).toBe("contact_excluded");
      expect(
        await rows(
          site,
          "SELECT id FROM prospection.prosp_contacts WHERE email = $1",
          [email]
        )
      ).toEqual([]);
      expect(
        await one(
          site,
          "SELECT count(*)::int AS n FROM prospection.prosp_suppressions WHERE fingerprint = $1",
          [opposed.email_fingerprint]
        )
      ).toEqual({ n: 1 });
    });

    it("recalcule la conservation et garde l'information écrite une seule fois", async () => {
      const contact = await addContact(await addEstablishment(), {
        collectedAt: new Date(Date.now() - 20 * 86_400_000),
      });
      const { retained } = await one<{ retained: boolean }>(
        robot,
        "SELECT retention_until = collected_at + interval '3 years' AS retained FROM prospection.prosp_contacts WHERE id = $1",
        [contact.id]
      );
      expect(retained).toBe(true);
      await robot.query(
        "UPDATE prospection.prosp_contacts SET last_inbound_at = collected_at + interval '10 days' WHERE id = $1",
        [contact.id]
      );
      expect(
        await one(
          robot,
          "SELECT retention_until = last_inbound_at + interval '3 years' AS retained FROM prospection.prosp_contacts WHERE id = $1",
          [contact.id]
        )
      ).toEqual({ retained: true });
      await robot.query(
        "UPDATE prospection.prosp_contacts SET info_notice_sent_at = now() WHERE id = $1",
        [contact.id]
      );
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_contacts SET info_notice_sent_at = now() + interval '1 day' WHERE id = $1",
          [contact.id]
        )
      ).toBe("contact_refused:info_notice_write_once");
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_contacts SET email = 'autre@etab.test' WHERE id = $1",
          [contact.id]
        )
      ).toMatch(/permission denied/);
    });

    it("refuse une collecte ou un dernier message reçu dans le futur, et un dernier message qui recule", async () => {
      const establishment = await addEstablishment();
      expect(
        await outcome(
          addContact(establishment, {
            collectedAt: new Date(Date.now() + 5 * 365 * 86_400_000),
          })
        )
      ).toBe("contact_refused:collected_at_future");
      // Quelques secondes d'avance d'horloge restent admises.
      const contact = await addContact(establishment, {
        collectedAt: new Date(Date.now() + 30_000),
      });
      const setInbound = (value: string | null) =>
        attempt(
          robot,
          "UPDATE prospection.prosp_contacts SET last_inbound_at = $2::timestamptz WHERE id = $1",
          [contact.id, value]
        );
      expect(await setInbound("2099-01-01T00:00:00Z")).toBe(
        "contact_refused:last_inbound_at"
      );
      await robot.query(
        "UPDATE prospection.prosp_contacts SET last_inbound_at = now() WHERE id = $1",
        [contact.id]
      );
      expect(
        await setInbound(new Date(Date.now() - 86_400_000).toISOString())
      ).toBe("contact_refused:last_inbound_at");
      expect(await setInbound(null)).toBe("contact_refused:last_inbound_at");
      expect(
        await attempt(
          robot,
          `INSERT INTO prospection.prosp_contacts
             (reference, establishment_id, kind, email, email_fingerprint, domain_fingerprint, email_status,
              source_id, collected_at, last_inbound_at, country_rule_id, retention_until)
           VALUES (prospection.new_reference('CTC-'), $1, 'generic_mailbox', $2, $3, $4, 'valid', $5, now(),
                   now() + interval '3 years', $6, now())`,
          [
            (await addEstablishment()).id,
            "accueil@etab.test",
            sha256("email:accueil@etab.test"),
            establishment.domain_fingerprint,
            sourceId,
            frRule,
          ]
        )
      ).toBe("contact_refused:last_inbound_at");
    });

    it("n'efface jamais une identité hors d'erase_contact, même pour le propriétaire avec un message approuvé", async () => {
      await setStop(false);
      const { contact, message } = await readyMessage();
      const directErasure = `UPDATE prospection.prosp_contacts
        SET first_name = NULL, last_name = NULL, job_title = NULL, email = NULL, email_fingerprint = NULL,
            domain_fingerprint = NULL, source_url = NULL, status = 'erased', erased_at = now()
        WHERE id = $1`;
      for (const pool of [owner, site])
        expect(await attempt(pool, directErasure, [contact.id])).toMatch(
          pool === owner
            ? /contact_refused:erase_through_erase_contact/
            : /permission denied/
        );
      // Le robot n'a aucun droit sur l'identité ; le statut seul ne passe pas le CHECK d'effacement.
      expect(await attempt(robot, directErasure, [contact.id])).toMatch(
        /permission denied/
      );
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_contacts SET status = 'erased', erased_at = now() WHERE id = $1",
          [contact.id]
        )
      ).toMatch(/permission denied|prosp_contacts_erased_check/);
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_contacts SET status = 'erased' WHERE id = $1",
          [contact.id]
        )
      ).toMatch(/prosp_contacts_erased_check/);
      expect(
        await one(
          site,
          "SELECT c.status AS contact, m.status AS message, m.subject <> $2 AS readable FROM prospection.prosp_contacts c JOIN prospection.prosp_messages m ON m.contact_id = c.id WHERE m.id = $1",
          [message.id, constants.ERASED_CONTENT_MARKER]
        )
      ).toEqual({ contact: "new", message: "approved", readable: true });
    });
  });

  describe("changements d'état d'un message, par acteur (shared/prospection/transitions.ts)", () => {
    it("accepte exactement les transitions de MESSAGE_TRANSITIONS pour robot_t, site_t et owner_t", async () => {
      await setStop(false);
      await addReconciliationRun("ok");
      const { message } = await readyMessage();
      await asReplica(
        "UPDATE prospection.prosp_messages SET rejection_reason = 'ton' WHERE id = $1",
        [message.id]
      );
      const actors: [string, TestPool, MessageActor][] = [
        ["robot_t", robot, "robot"],
        ["site_t", site, "site"],
        ["owner_t", owner, "site"],
      ];
      const mismatches: string[] = [];
      for (const from of constants.MESSAGE_STATUSES)
        for (const to of constants.MESSAGE_STATUSES) {
          if (from === to) continue;
          await asReplica(
            "UPDATE prospection.prosp_messages SET status = $2 WHERE id = $1",
            [message.id, from]
          );
          for (const [name, pool, actor] of actors) {
            const result = await attempt(
              pool,
              "UPDATE prospection.prosp_messages SET status = $2 WHERE id = $1",
              [message.id, to]
            );
            const allowed = isAllowedTransition(from, to, actor);
            if (
              allowed
                ? result !== "ok"
                : !result.startsWith("transition_refused:")
            )
              mismatches.push(`${name} ${from}>${to}: ${result}`);
          }
        }
      expect(mismatches).toEqual([]);
      expect(MESSAGE_TRANSITIONS.length).toBeGreaterThan(10);
    });

    it("refuse au robot l'objet et le corps ; le marqueur d'effacement n'est admis que pour un contact effacé, empreinte gardée", async () => {
      await setStop(false);
      const { contact, message } = await readyMessage();
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_messages SET subject = 'Autre' WHERE id = $1",
          [message.id]
        )
      ).toMatch(/permission denied/);
      const marker = constants.ERASED_CONTENT_MARKER;
      for (const pool of [owner, site])
        expect(
          await attempt(
            pool,
            "UPDATE prospection.prosp_messages SET subject = $2::text, body = $2::text WHERE id = $1",
            [message.id, marker]
          )
        ).toBe("message_refused:content_locked");
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_messages SET body_sha256 = repeat('a', 64) WHERE id = $1",
          [message.id]
        )
      ).toBe("message_refused:hash_locked");
      await robot.query(
        "SELECT prospection.erase_contact($1, 'opposition', 'robot:test', NULL)",
        [contact.id]
      );
      expect(
        await one(
          site,
          "SELECT status, subject, body, body_sha256, content_erased_at IS NOT NULL AS erased FROM prospection.prosp_messages WHERE id = $1",
          [message.id]
        )
      ).toEqual({
        status: "cancelled",
        subject: marker,
        body: marker,
        body_sha256: message.body_sha256,
        erased: true,
      });
    });

    it("sous la règle du marqueur, ne change que l'objet, le corps et la date d'effacement", async () => {
      await setStop(false);
      const { contact, message } = await readyMessage();
      // Un contact effacé dont le message n'est pas encore marqué (état préparé sans déclencheurs).
      await asReplica(
        `UPDATE prospection.prosp_contacts SET first_name = NULL, last_name = NULL, job_title = NULL, email = NULL,
           email_fingerprint = NULL, domain_fingerprint = NULL, source_url = NULL, status = 'erased', erased_at = now()
         WHERE id = $1`,
        [contact.id]
      );
      const marker = constants.ERASED_CONTENT_MARKER;
      for (const change of [
        "legal_footer_version = 'v9'",
        "message_language = 'en'",
        "corrected_by_validator = true",
        "evidence_ids = '{1}'",
      ])
        expect(
          await attempt(
            owner,
            `UPDATE prospection.prosp_messages SET subject = $2::text, body = $2::text, ${change} WHERE id = $1`,
            [message.id, marker]
          ),
          change
        ).toBe("message_refused:marker_only");
      await owner.query(
        "UPDATE prospection.prosp_messages SET subject = $2::text, body = $2::text WHERE id = $1",
        [message.id, marker]
      );
      expect(
        await one(
          site,
          "SELECT status, legal_footer_version, body_sha256, content_erased_at IS NOT NULL AS erased FROM prospection.prosp_messages WHERE id = $1",
          [message.id]
        )
      ).toEqual({
        status: "approved",
        legal_footer_version: "v1",
        body_sha256: message.body_sha256,
        erased: true,
      });
      await robot.query(
        "UPDATE prospection.prosp_messages SET status = 'cancelled' WHERE id = $1",
        [message.id]
      );
    });

    it("recalcule l'empreinte comme le code (messageHash.ts) et refuse un brouillon du robot", async () => {
      const contact = await addContact(await addEstablishment());
      for (const [subject, body] of [
        ["Objet", "Corps"],
        [
          "Proposition — médecine",
          "Bonjour,\n\nLigne 2 : « accents » et émojis 🩺.\n",
        ],
        ["", "x"],
      ]) {
        expect(
          await one(
            owner,
            "SELECT prospection.message_body_sha256($1, $2) AS hash",
            [subject, body]
          )
        ).toEqual({ hash: messageBodySha256(subject, body) });
      }
      const draft = await addDraft(contact, {
        subject: "Proposition — médecine",
        body: "Bonjour,\n\nLigne 2.",
      });
      expect(draft.body_sha256).toBe(
        messageBodySha256("Proposition — médecine", "Bonjour,\n\nLigne 2.")
      );
      await site.query(
        "UPDATE prospection.prosp_messages SET body = 'Nouveau corps' WHERE id = $1",
        [draft.id]
      );
      expect(
        await one(
          site,
          "SELECT body_sha256 FROM prospection.prosp_messages WHERE id = $1",
          [draft.id]
        )
      ).toEqual({
        body_sha256: messageBodySha256(
          "Proposition — médecine",
          "Nouveau corps"
        ),
      });
      expect(
        await attempt(
          robot,
          `INSERT INTO prospection.prosp_messages (reference, contact_id, establishment_id, message_language, subject, body,
             body_sha256, country_rule_id, legal_footer_version, idempotency_key, created_by, retention_until)
           VALUES ('MSG-AAAAAAAAAAAA', $1, 1, 'fr', 's', 'b', repeat('0', 64), 1, 'v1', 'k', 'robot', now())`,
          [contact.id]
        )
      ).toMatch(/permission denied/);
    });
  });

  describe("destinataire lié à l'approbation", () => {
    it("prend l'empreinte du contact, verrouille l'adresse dès un message vivant, et refuse la mise en file après un changement", async () => {
      await setStop(false);
      await addReconciliationRun("ok");
      const { contact, message } = await readyMessage();
      expect(
        await one(
          site,
          "SELECT recipient_fingerprint FROM prospection.prosp_message_approvals WHERE message_id = $1",
          [message.id]
        )
      ).toEqual({ recipient_fingerprint: contact.email_fingerprint });
      for (const statement of [
        "UPDATE prospection.prosp_contacts SET email = 'autre@etab.test' WHERE id = $1",
        "UPDATE prospection.prosp_contacts SET email_fingerprint = repeat('b', 64) WHERE id = $1",
      ])
        expect(await attempt(owner, statement, [contact.id])).toBe(
          "recipient_locked"
        );
      expect(
        await attempt(
          owner,
          "UPDATE prospection.prosp_message_approvals SET recipient_fingerprint = repeat('b', 64)"
        )
      ).toMatch(/append_only/);

      // Adresse changée pendant le brouillon (pas encore verrouillée), après l'approbation.
      const second = await addContact(await addEstablishment());
      const draft = await addDraft(second);
      await addApproval(draft.id);
      await owner.query(
        "UPDATE prospection.prosp_contacts SET email = 'nouvelle@etab.test', email_fingerprint = repeat('c', 64) WHERE id = $1",
        [second.id]
      );
      await site.query(
        "UPDATE prospection.prosp_messages SET status = 'approved' WHERE id = $1",
        [draft.id]
      );
      expect(await queueAttempt(draft.id)).toBe(
        "send_refused:recipient_changed"
      );
      expect(await queueAttempt(message.id)).toBe("ok");
    });

    it("refuse une approbation du robot, d'un texte changé, ou d'un message qui n'est plus un brouillon", async () => {
      const contact = await addContact(await addEstablishment());
      const draft = await addDraft(contact);
      expect(
        await attempt(
          robot,
          "INSERT INTO prospection.prosp_message_approvals (message_id, approved_by, body_sha256, recipient_fingerprint, country_rule_id, checks) VALUES ($1, 'robot', repeat('0', 64), repeat('0', 64), 1, '{}')",
          [draft.id]
        )
      ).toMatch(/permission denied/);
      expect(
        await attempt(
          site,
          "INSERT INTO prospection.prosp_message_approvals (message_id, approved_by, body_sha256, recipient_fingerprint, country_rule_id, checks) VALUES ($1, 'admin:test', repeat('0', 64), repeat('0', 64), $2, '{}')",
          [draft.id, frRule]
        )
      ).toBe("approval_text_changed");
      expect(
        await attempt(
          site,
          "UPDATE prospection.prosp_messages SET status = 'approved' WHERE id = $1",
          [draft.id]
        )
      ).toBe("transition_refused:approval_missing");
    });
  });

  describe("porte d'envoi (send_allowed)", () => {
    it("refuse la mise en file, contrôle par contrôle", async () => {
      await setStop(false);
      await addReconciliationRun("ok");
      const refusals: Record<string, string> = {};

      const stopped = await readyMessage();
      await setStop(true);
      refusals.general_stop = await queueAttempt(stopped.message.id);
      await setStop(false);

      const noApproval = await addDraft(
        await addContact(await addEstablishment())
      );
      await asReplica(
        "UPDATE prospection.prosp_messages SET status = 'approved' WHERE id = $1",
        [noApproval.id]
      );
      refusals.approval_missing = await queueAttempt(noApproval.id);

      const replied = await readyMessage();
      await robot.query(
        "UPDATE prospection.prosp_contacts SET status = 'replied' WHERE id = $1",
        [replied.contact.id]
      );
      refusals.contact_status = await queueAttempt(replied.message.id);

      const invalid = await readyMessage();
      await robot.query(
        "UPDATE prospection.prosp_contacts SET email_status = 'invalid' WHERE id = $1",
        [invalid.contact.id]
      );
      refusals.email_not_valid = await queueAttempt(invalid.message.id);

      const suppressed = await readyMessage();
      await robot.query(
        `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin)
         VALUES (prospection.new_reference('OPP-'), 'email', $1, 'unsubscribe', 'sequencer')`,
        [suppressed.contact.email_fingerprint]
      );
      refusals.suppressed_email = await queueAttempt(suppressed.message.id);

      const domain = await readyMessage();
      await robot.query(
        `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, domain, reason, origin)
         VALUES (prospection.new_reference('OPP-'), 'domain', $1, 'etab.test', 'opposition', 'robot')`,
        [domain.establishment.domain_fingerprint]
      );
      refusals.suppressed_domain = await queueAttempt(domain.message.id);

      const excluded = await readyMessage();
      await robot.query(
        "UPDATE prospection.prosp_establishments SET pipeline_state = 'excluded' WHERE id = $1",
        [excluded.establishment.id]
      );
      refusals.establishment_blocked = await queueAttempt(excluded.message.id);

      const atRule = await addCountryRule("AT");
      const outdated = await readyMessage({
        jurisdiction: "AT",
        ruleId: atRule,
      });
      await addCountryRule("AT");
      refusals.country_rule_not_current = await queueAttempt(
        outdated.message.id
      );

      expect(refusals).toEqual({
        general_stop: "send_refused:general_stop",
        approval_missing: "send_refused:approval_missing",
        contact_status: "send_refused:contact_status",
        email_not_valid: "send_refused:email_not_valid",
        suppressed_email: "send_refused:suppressed_email",
        suppressed_domain: "send_refused:suppressed_domain",
        establishment_blocked: "send_refused:establishment_blocked",
        country_rule_not_current: "send_refused:country_rule_not_current",
      });
    });

    it("refuse dès l'approbation un pays non envoyable et une adresse générique non permise", async () => {
      const ptRule = (
        await one<{ id: number }>(
          site,
          "SELECT id FROM prospection.v_current_country_rules WHERE jurisdiction = 'PT'"
        )
      ).id;
      const portuguese = await addEstablishment("PT");
      const contact = await addContact(portuguese, { ruleId: ptRule });
      const draft = await addDraft(contact, { ruleId: ptRule });
      expect(await outcome(addApproval(draft.id))).toBe(
        "send_refused:country_not_sendable"
      );

      const seRule = await addCountryRule("SE", { generic: false });
      const swedish = await addEstablishment("SE");
      const generic = await addContact(swedish, {
        ruleId: seRule,
        kind: "generic_mailbox",
      });
      const genericDraft = await addDraft(generic, { ruleId: seRule });
      expect(await outcome(addApproval(genericDraft.id))).toBe(
        "send_refused:contact_kind_not_allowed"
      );
    });

    it("exige, dès qu'un message a été poussé, un rapprochement terminé, réussi et de moins de 26 heures", async () => {
      await setStop(false);
      const pushed = await readyMessage();
      await addReconciliationRun("ok");
      await robot.query(
        "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
        [pushed.message.id]
      );
      await robot.query(
        "UPDATE prospection.prosp_messages SET status = 'pushed', pushed_at = now() WHERE id = $1",
        [pushed.message.id]
      );
      const candidate = await readyMessage();
      expect(await queueAttempt(candidate.message.id)).toBe("ok");
      await addReconciliationRun("gap");
      expect(await queueAttempt(candidate.message.id)).toBe(
        "send_refused:reconciliation_stale"
      );
      await addReconciliationRun("not_applicable");
      expect(await queueAttempt(candidate.message.id)).toBe("ok");
      // Un rapprochement en cours ne compte pas : le dernier terminé décide.
      await robot.query(
        `INSERT INTO prospection.prosp_reconciliation_runs (reference, trigger, outcome)
         VALUES (prospection.new_reference('REC-'), 'owner_request', 'running')`
      );
      expect(await queueAttempt(candidate.message.id)).toBe("ok");
      await asReplica(
        "UPDATE prospection.prosp_reconciliation_runs SET started_at = started_at - interval '27 hours' WHERE outcome <> 'running'"
      );
      expect(await queueAttempt(candidate.message.id)).toBe(
        "send_refused:reconciliation_stale"
      );
      await addReconciliationRun("ok");
    });

    it("ne laisse ni un rapprochement daté du futur, ni un rapprochement terminé réécrit, fixer la fraîcheur", async () => {
      expect(
        await attempt(
          robot,
          `INSERT INTO prospection.prosp_reconciliation_runs (reference, trigger, started_at, outcome)
           VALUES (prospection.new_reference('REC-'), 'daily', now() + interval '1 year', 'ok')`
        )
      ).toBe("reconciliation_refused:started_at");
      const { id } = await one<{ id: number }>(
        robot,
        `INSERT INTO prospection.prosp_reconciliation_runs (reference, trigger)
         VALUES (prospection.new_reference('REC-'), 'daily') RETURNING id`
      );
      const update = (assignments: string) =>
        attempt(
          robot,
          `UPDATE prospection.prosp_reconciliation_runs SET ${assignments} WHERE id = $1`,
          [id]
        );
      expect(await update("started_at = now() + interval '1 year'")).toBe(
        "reconciliation_refused:immutable"
      );
      expect(
        await update("outcome = 'ok', finished_at = now() + interval '1 year'")
      ).toBe("reconciliation_refused:finished_at");
      await robot.query(
        "UPDATE prospection.prosp_reconciliation_runs SET outcome = 'gap', finished_at = now(), gaps = $2::jsonb WHERE id = $1",
        [
          id,
          JSON.stringify([
            reconciliationGap("missing_at_sequencer", "MSG-ABCDEFGHJKLM"),
          ]),
        ]
      );
      for (const assignments of [
        "outcome = 'ok'",
        "gaps = '[]'::jsonb",
        "finished_at = now() - interval '1 minute'",
      ])
        expect(await update(assignments), assignments).toBe(
          "reconciliation_refused:finished"
        );
      // Le compte des écarts acquittés reste à jour.
      expect(await update("acknowledged_count = 1")).toBe("ok");
      await addReconciliationRun("ok");
    });

    it("n'oublie jamais qu'un message a pu être poussé : mis en file puis en échec, ou poussé sans date", async () => {
      await inFreshDatabase(async () => {
        await setStop(false);
        const lost = await readyMessage();
        const candidate = await readyMessage();
        // Rien n'a encore été mis en file : aucun rapprochement exigé.
        expect(await queueAttempt(candidate.message.id)).toBe("ok");
        // En file, puis en échec (délai dépassé au séquenceur, qui peut l'avoir reçu).
        await robot.query(
          "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
          [lost.message.id]
        );
        await robot.query(
          "UPDATE prospection.prosp_messages SET status = 'failed' WHERE id = $1",
          [lost.message.id]
        );
        expect(await queueAttempt(candidate.message.id)).toBe(
          "send_refused:reconciliation_stale"
        );
        for (const pool of [robot, owner])
          expect(
            await attempt(
              pool,
              "UPDATE prospection.prosp_messages SET queued_at = NULL WHERE id = $1",
              [lost.message.id]
            )
          ).toBe("message_refused:queued_at");
        await addReconciliationRun("ok");
        expect(await queueAttempt(candidate.message.id)).toBe("ok");

        // Poussé sans date : la base la pose, puis elle ne change plus, pour aucun rôle.
        await robot.query(
          "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
          [candidate.message.id]
        );
        await robot.query(
          "UPDATE prospection.prosp_messages SET status = 'pushed' WHERE id = $1",
          [candidate.message.id]
        );
        expect(
          await one(
            site,
            "SELECT pushed_at IS NOT NULL AS dated FROM prospection.prosp_messages WHERE id = $1",
            [candidate.message.id]
          )
        ).toEqual({ dated: true });
        for (const assignments of [
          "pushed_at = NULL",
          "pushed_at = now() + interval '1 day'",
          "status = 'cancelled', pushed_at = NULL",
        ])
          expect(
            await attempt(
              robot,
              `UPDATE prospection.prosp_messages SET ${assignments} WHERE id = $1`,
              [candidate.message.id]
            ),
            assignments
          ).toBe("message_refused:pushed_at_write_once");
        await robot.query(
          "UPDATE prospection.prosp_messages SET status = 'failed' WHERE id = $1",
          [candidate.message.id]
        );
        expect(
          await attempt(
            owner,
            "UPDATE prospection.prosp_messages SET pushed_at = NULL WHERE status IN ('failed', 'cancelled')"
          )
        ).toBe("message_refused:pushed_at_write_once");
        const next = await readyMessage();
        await asReplica(
          "UPDATE prospection.prosp_reconciliation_runs SET started_at = started_at - interval '27 hours'"
        );
        expect(await queueAttempt(next.message.id)).toBe(
          "send_refused:reconciliation_stale"
        );
      });
    });
  });

  describe("effacement d'un contact (erase_contact)", () => {
    it("n'est exécutable que par le rôle du robot", async () => {
      const contact = await addContact(await addEstablishment());
      expect(
        await attempt(
          site,
          "SELECT prospection.erase_contact($1, 'opposition', 'robot:x')",
          [contact.id]
        )
      ).toMatch(/permission denied/);
      for (const pool of [owner, superuser])
        expect(
          await attempt(
            pool,
            "SELECT prospection.erase_contact($1, 'opposition', 'robot:x')",
            [contact.id]
          )
        ).toBe("erase_refused:robot_only");
    });

    it("au jour 28, revérifie : refuse un contact informé, pas encore dû, ou dont un message est parti", async () => {
      await setStop(false);
      await addReconciliationRun("ok");
      const erase = (id: number) =>
        attempt(
          robot,
          "SELECT prospection.erase_contact($1, 'day28', 'robot:day28', 'day28_erasure')",
          [id]
        );
      const pastDeadline = (id: number) =>
        asReplica(
          "UPDATE prospection.prosp_contacts SET collected_at = now() - interval '29 days', info_deadline_at = now() - interval '1 day' WHERE id = $1",
          [id]
        );

      const informed = await addContact(await addEstablishment());
      await robot.query(
        "UPDATE prospection.prosp_contacts SET info_notice_sent_at = now() WHERE id = $1",
        [informed.id]
      );
      await pastDeadline(informed.id);
      expect(await erase(informed.id)).toBe("erase_refused:day28_informed");

      const notDue = await addContact(await addEstablishment());
      expect(await erase(notDue.id)).toBe("erase_refused:day28_not_due");

      const pushed = await readyMessage();
      await robot.query(
        "UPDATE prospection.prosp_messages SET status = 'queued' WHERE id = $1",
        [pushed.message.id]
      );
      await pastDeadline(pushed.contact.id);
      expect(await erase(pushed.contact.id)).toBe(
        "erase_refused:day28_message_pushed"
      );

      const due = await addContact(await addEstablishment());
      await pastDeadline(due.id);
      expect(await erase(due.id)).toBe("ok");
    });

    it("efface l'identité, marque les textes, inscrit l'exclusion et une ligne de journal ; annule un brouillon", async () => {
      await setStop(false);
      await addReconciliationRun("ok");
      const establishment = await addEstablishment();
      const contact = await addContact(establishment, {
        sourceUrl: "https://etab.test/equipe/prenom-nom",
      });
      const { email } = await one<{ email: string }>(
        site,
        "SELECT email FROM prospection.prosp_contacts WHERE id = $1",
        [contact.id]
      );
      // Sa page de profil (d'où vient un fait), la page de sa source, une autre page.
      const profilePage = await addDocument(establishment.id, {
        url: "https://etab.test/equipe/prenom-nom?onglet=contact",
        finalUrl: "HTTPS://www.etab.test:443/equipe/prenom-nom",
        text: `Prénom Nom, directrice des soins, ${email}`,
      });
      const sourcePage = await addDocument(establishment.id, {
        url: "https://etab.test/equipe/prenom-nom",
        text: "Prénom Nom",
      });
      const otherPage = await addDocument(establishment.id, {
        url: "https://etab.test/services",
        text: "Nos services",
      });
      const facts = [
        await addEvidence(establishment.id, {
          contactId: contact.id,
          field: "contact_email",
          value: email,
          excerpt: `Contact : Prénom Nom, ${email}`,
          documentId: profilePage.id,
        }),
        await addEvidence(establishment.id, {
          contactId: contact.id,
          field: "contact_name",
          value: "Prénom Nom",
          excerpt: "Direction des soins : Prénom Nom",
        }),
      ];
      const establishmentFact = await addEvidence(establishment.id, {
        field: "bed_count",
        value: "120",
        excerpt: "La clinique compte 120 lits.",
      });
      const sentMessage = await addDraft(contact);
      await approve(sentMessage.id);
      for (const status of ["queued", "pushed", "sent"])
        await robot.query(
          `UPDATE prospection.prosp_messages SET status = $2${status === "pushed" ? ", pushed_at = now()" : ""} WHERE id = $1`,
          [sentMessage.id, status]
        );

      expect(
        await one(
          robot,
          "SELECT prospection.erase_contact($1, 'opposition', 'robot:handoff', 'opposition') AS erased",
          [contact.id]
        )
      ).toEqual({ erased: true });
      expect(
        await one(
          site,
          `SELECT status, first_name, last_name, job_title, email, email_fingerprint, domain_fingerprint,
                  source_url, erased_at IS NOT NULL AS dated, reference FROM prospection.prosp_contacts WHERE id = $1`,
          [contact.id]
        )
      ).toEqual({
        status: "erased",
        first_name: null,
        last_name: null,
        job_title: null,
        email: null,
        email_fingerprint: null,
        domain_fingerprint: null,
        source_url: null,
        dated: true,
        reference: contact.reference,
      });
      // Les faits du contact : valeur et citation remplacées par le marqueur, faits périmés ;
      // aucune trace de l'identité ne reste lisible par le site. Le fait de l'établissement reste.
      const marker = constants.ERASED_CONTENT_MARKER;
      expect(
        await rows(
          site,
          "SELECT value, excerpt, status FROM prospection.prosp_evidence WHERE contact_id = $1 ORDER BY id",
          [contact.id]
        )
      ).toEqual([
        { value: marker, excerpt: marker, status: "outdated" },
        { value: marker, excerpt: marker, status: "outdated" },
      ]);
      expect(
        await rows(
          site,
          `SELECT 'evidence' AS place FROM prospection.prosp_evidence
           WHERE establishment_id = $3 AND (value ILIKE '%' || $1 || '%' OR excerpt ILIKE '%' || $1 || '%'
                                            OR value ILIKE '%Prénom%' OR excerpt ILIKE '%Prénom%')
           UNION ALL SELECT 'contact' FROM prospection.prosp_contacts WHERE id = $2 AND source_url IS NOT NULL`,
          [email, contact.id, establishment.id]
        )
      ).toEqual([]);
      expect(
        await one(
          site,
          "SELECT value, status FROM prospection.prosp_evidence WHERE id = $1",
          [establishmentFact.id]
        )
      ).toEqual({ value: "120", status: "extracted" });
      // Les pages des faits du contact et celle de sa source : texte purgé, adresse réduite
      // au schéma et à l'hôte. Les autres pages ne changent pas.
      expect(
        await rows(
          owner,
          `SELECT d.id, d.url, d.final_url, d.text, d.text_purged_at IS NOT NULL AS purged
           FROM prospection.prosp_documents d
           WHERE d.id = ANY ($1::int[])
              OR d.id IN (SELECT document_id FROM prospection.prosp_evidence WHERE contact_id = $2)
           ORDER BY d.id`,
          [[profilePage.id, sourcePage.id, otherPage.id], contact.id]
        )
      ).toEqual([
        {
          id: profilePage.id,
          url: "https://etab.test/",
          final_url: "https://www.etab.test/",
          text: null,
          purged: true,
        },
        {
          id: sourcePage.id,
          url: "https://etab.test/",
          final_url: null,
          text: null,
          purged: true,
        },
        {
          id: otherPage.id,
          url: "https://etab.test/services",
          final_url: null,
          text: "Nos services",
          purged: false,
        },
        // La page du second fait, créée après les trois autres.
        {
          id: expect.any(Number),
          url: "https://etab.test/",
          final_url: null,
          text: null,
          purged: true,
        },
      ]);
      // Rien, lisible par le site, ne relie plus le contact effacé à une adresse de page.
      expect(
        await rows(
          site,
          `SELECT d.url, d.final_url FROM prospection.prosp_contacts c
           JOIN prospection.prosp_evidence e ON e.contact_id = c.id
           JOIN prospection.prosp_documents d ON d.id = e.document_id
           WHERE c.id = $1 AND (d.url ILIKE '%prenom-nom%' OR d.final_url ILIKE '%prenom-nom%')`,
          [contact.id]
        )
      ).toEqual([]);
      // Le marqueur ne se défait pas, et rien ne se rattache plus à un contact effacé.
      for (const pool of [robot, owner])
        expect(
          await attempt(
            pool,
            "UPDATE prospection.prosp_evidence SET value = 'Prénom Nom', excerpt = 'Prénom Nom' WHERE id = $1",
            [facts[1].id]
          )
        ).toMatch(
          pool === robot ? /permission denied/ : /evidence_refused:immutable/
        );
      expect(
        await outcome(
          addEvidence(establishment.id, {
            contactId: contact.id,
            value: "Prénom Nom",
            excerpt: "Prénom Nom",
          })
        )
      ).toBe("evidence_refused:contact_erased");
      // Ni brouillon : un texte qui nomme la personne ne revient pas (un brouillon chargé avant
      // l'effacement et enregistré ensuite, par exemple).
      expect(
        await outcome(
          addDraft(contact, {
            subject: "Madame Nom",
            body: "Bonjour Madame Nom",
          })
        )
      ).toBe("message_refused:contact_erased");
      // Un fait sur une personne est toujours rattaché à son contact (sinon rien ne l'effacerait).
      expect(
        await outcome(
          addEvidence(establishment.id, {
            field: "contact_name",
            value: "Autre Personne",
            excerpt: "Autre Personne",
          })
        )
      ).toMatch(/prosp_evidence_contact_check/);
      // L'envoyé reste envoyé, son texte devient le marqueur, son empreinte reste.
      expect(
        await one(
          site,
          "SELECT status, subject, body, body_sha256 FROM prospection.prosp_messages WHERE id = $1",
          [sentMessage.id]
        )
      ).toEqual({
        status: "sent",
        subject: constants.ERASED_CONTENT_MARKER,
        body: constants.ERASED_CONTENT_MARKER,
        body_sha256: sentMessage.body_sha256,
      });
      expect(
        await rows(
          site,
          "SELECT scope, reason, origin, source_ref FROM prospection.prosp_suppressions WHERE fingerprint = $1",
          [contact.email_fingerprint]
        )
      ).toEqual([
        {
          scope: "email",
          reason: "opposition",
          origin: "robot",
          source_ref: contact.reference,
        },
      ]);
      expect(
        await rows(
          site,
          "SELECT actor_kind, actor_ref, metadata FROM prospection.prosp_audit_logs WHERE action = 'contact_erased' AND entity_ref = $1",
          [contact.reference]
        )
      ).toEqual([
        {
          actor_kind: "robot",
          actor_ref: "robot:handoff",
          metadata: {
            reason: "opposition",
            messages_cancelled: 0,
            messages_marked: 1,
            evidence_marked: 2,
            documents_purged: 3,
            suppression: true,
          },
        },
      ]);
      // Une seconde fois : rien ne change. Un contact effacé ne revit pas.
      expect(
        await one(
          robot,
          "SELECT prospection.erase_contact($1, 'opposition', 'robot:handoff', 'opposition') AS erased",
          [contact.id]
        )
      ).toEqual({ erased: false });
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_contacts SET status = 'new' WHERE id = $1",
          [contact.id]
        )
      ).toBe("contact_refused:erased_is_terminal");

      // Un brouillon est annulé ; sans motif d'exclusion, aucune exclusion inscrite.
      const plain = await addContact(await addEstablishment());
      const draft = await addDraft(plain);
      await robot.query(
        "SELECT prospection.erase_contact($1, 'retention', 'system:purge', NULL)",
        [plain.id]
      );
      expect(
        await one(
          site,
          "SELECT status, subject = $2 AS marked FROM prospection.prosp_messages WHERE id = $1",
          [draft.id, constants.ERASED_CONTENT_MARKER]
        )
      ).toEqual({ status: "cancelled", marked: true });
      expect(
        await rows(
          site,
          "SELECT 1 FROM prospection.prosp_suppressions WHERE fingerprint = $1",
          [plain.email_fingerprint]
        )
      ).toEqual([]);
      expect(
        await one(
          site,
          "SELECT actor_kind, metadata FROM prospection.prosp_audit_logs WHERE action = 'contact_erased' AND entity_ref = $1",
          [plain.reference]
        )
      ).toEqual({
        actor_kind: "system",
        metadata: {
          reason: "retention",
          messages_cancelled: 1,
          messages_marked: 1,
          evidence_marked: 0,
          documents_purged: 0,
          suppression: false,
        },
      });
    });
  });

  describe("écritures concurrentes d'un effacement", () => {
    it("un fait ou un brouillon écrit pendant erase_contact attend sa fin, puis est refusé", async () => {
      const establishment = await addEstablishment();
      const factContact = await addContact(establishment);
      const { email } = await one<{ email: string }>(
        site,
        "SELECT email FROM prospection.prosp_contacts WHERE id = $1",
        [factContact.id]
      );
      const page = await addDocument(establishment.id);
      expect(
        await raceWithErasure(factContact.id, robot, evidenceInsert, [
          establishment.id,
          factContact.id,
          "contact_email",
          email,
          `Contact : Prénom Nom, ${email}`,
          page.id,
        ])
      ).toBe("evidence_refused:contact_erased");
      expect(
        await rows(
          site,
          "SELECT id FROM prospection.prosp_evidence WHERE contact_id = $1 OR value = $2",
          [factContact.id, email]
        )
      ).toEqual([]);

      const draftContact = await addContact(await addEstablishment());
      expect(
        await raceWithErasure(
          draftContact.id,
          site,
          draftInsert,
          draftValues(draftContact, {
            subject: "Madame Nom",
            body: "Bonjour Madame Nom",
          })
        )
      ).toBe("message_refused:contact_erased");
      expect(
        await rows(
          site,
          "SELECT id FROM prospection.prosp_messages WHERE contact_id = $1",
          [draftContact.id]
        )
      ).toEqual([]);
    });

    it("refuse un effacement hors de READ COMMITTED", async () => {
      const contact = await addContact(await addEstablishment());
      expect(
        await underIsolation(
          robot,
          1,
          "REPEATABLE READ",
          "SELECT prospection.erase_contact($1, 'opposition', 'robot:test', NULL)",
          () => [contact.id]
        )
      ).toEqual(["erase_refused:isolation"]);
      expect(
        await one(
          site,
          "SELECT status FROM prospection.prosp_contacts WHERE id = $1",
          [contact.id]
        )
      ).toEqual({ status: "new" });
    });
  });

  describe("oppositions transmises par le site (prosp_suppression_inbox)", () => {
    it("ne clôt ni ne supprime une opposition avant l'inscription de son exclusion, pour tout rôle", async () => {
      const sealed = `v1.${"A".repeat(43)}.${"B".repeat(16)}.${"C".repeat(24)}`;
      const { id } = await one<{ id: number }>(
        site,
        `INSERT INTO prospection.prosp_suppression_inbox (sealed_address, scope, reason, origin, requested_by)
         VALUES ($1, 'email', 'opposition', 'site_gdpr_request', 'admin:test') RETURNING id`,
        [sealed]
      );
      for (const pool of [robot, owner])
        expect(
          await attempt(
            pool,
            "DELETE FROM prospection.prosp_suppression_inbox WHERE id = $1",
            [id]
          )
        ).toBe("inbox_refused:not_recorded");
      expect(
        await attempt(owner, "TRUNCATE prospection.prosp_suppression_inbox")
      ).toBe("append_only:prosp_suppression_inbox");
      for (const status of ["registered", "forwarded"])
        expect(
          await attempt(
            robot,
            "UPDATE prospection.prosp_suppression_inbox SET status = $2 WHERE id = $1",
            [id, status]
          ),
          status
        ).toBe("inbox_refused:not_recorded");
      // Exclusion inscrite : la ligne passe « registered », puis peut disparaître.
      const fingerprint = sha256(`email:oppose-${unique()}@etab.test`);
      const suppression = await one<{ id: number }>(
        robot,
        `INSERT INTO prospection.prosp_suppressions (reference, scope, fingerprint, reason, origin)
         VALUES (prospection.new_reference('OPP-'), 'email', $1, 'opposition', 'site_gdpr_request') RETURNING id`,
        [fingerprint]
      );
      await robot.query(
        "UPDATE prospection.prosp_suppression_inbox SET status = 'registered', suppression_id = $2, processed_at = now() WHERE id = $1",
        [id, suppression.id]
      );
      expect(
        await attempt(
          robot,
          "UPDATE prospection.prosp_suppression_inbox SET suppression_id = NULL, status = 'pending' WHERE id = $1",
          [id]
        )
      ).toBe("inbox_refused:immutable");
      expect(
        await rows(
          robot,
          "DELETE FROM prospection.prosp_suppression_inbox WHERE id = $1 RETURNING id",
          [id]
        )
      ).toEqual([{ id }]);
    });
  });

  describe("dépenses d'IA (reserve_ai_spend)", () => {
    it("refuse à l'arrêt, avec des plafonds à 0, et accorde exactement 8 réservations de 10 centimes sur 20 sous un plafond de 100", async () => {
      const db = createRobotDb(t.urls.robot);
      const request = {
        establishmentId: null,
        purpose: "extraction" as const,
        model: "fournisseur-test/modele-test",
        cents: 10,
      };
      await setStop(true);
      expect(await reserveSpend(db, request)).toEqual({
        ok: false,
        refusal: "general_stop",
      });
      await setStop(false);
      expect(await reserveSpend(db, request)).toEqual({
        ok: false,
        refusal: "spend_100",
      });
      expect(
        await attempt(
          site,
          "SELECT * FROM prospection.reserve_ai_spend(NULL, 'extraction', 'x', 10)"
        )
      ).toMatch(/permission denied/);
      expect(
        await attempt(
          robot,
          `INSERT INTO prospection.prosp_ai_calls (reference, purpose, model, reserved_cents, expires_at)
           VALUES ('AIC-AAAAAAAAAAAA', 'extraction', 'x', 1, now())`
        )
      ).toMatch(/permission denied/);
      await site.query(
        "UPDATE prospection.prosp_settings SET monthly_cap_cents = 100, daily_cap_cents = 100, establishment_cap_cents = 100"
      );
      const decisions = await Promise.all(
        Array.from({ length: 20 }, () => reserveSpend(db, request))
      );
      expect(decisions.filter(decision => decision.ok)).toHaveLength(8);
      expect(
        decisions
          .filter(decision => !decision.ok)
          .map(decision => (decision.ok ? null : decision.refusal))
      ).toEqual(Array(12).fill("spend_80"));
      expect(
        await one(
          site,
          "SELECT count(*)::int AS n, sum(reserved_cents)::int AS cents FROM prospection.prosp_ai_calls"
        )
      ).toEqual({ n: 8, cents: 80 });

      // Solder une réservation : une fois seulement ; soldée, la ligne ne change plus,
      // et baisser son coût ne rendrait pas de budget.
      const granted = decisions.flatMap(decision =>
        decision.ok ? [decision.reservation] : []
      );
      expect(
        await completeSpend(db, granted[0], {
          status: "completed",
          costCents: 10,
          generationId: `gen-${unique()}`,
          inputTokens: 1200,
          outputTokens: 300,
        })
      ).toBe(true);
      expect(
        await completeSpend(db, granted[0], { status: "failed", costCents: 0 })
      ).toBe(false);
      for (const pool of [robot, owner])
        for (const assignments of [
          "cost_cents = 0",
          "status = 'released'",
          "output_tokens = 0",
          "error_code = 'x'",
        ])
          expect(
            await attempt(
              pool,
              `UPDATE prospection.prosp_ai_calls SET ${assignments} WHERE reference = $1`,
              [granted[0].reference]
            ),
            assignments
          ).toBe("ai_call_refused:settled");
      expect(
        await one(
          site,
          "SELECT status, cost_cents FROM prospection.prosp_ai_calls WHERE reference = $1",
          [granted[0].reference]
        )
      ).toEqual({ status: "completed", cost_cents: 10 });
      expect(await reserveSpend(db, request)).toEqual({
        ok: false,
        refusal: "spend_80",
      });
      await site.query(
        "UPDATE prospection.prosp_settings SET monthly_cap_cents = 0, daily_cap_cents = 0, establishment_cap_cents = 0"
      );
    });

    it("n'accorde rien hors de READ COMMITTED (instantané d'avant le verrou), et « released » ne porte aucun coût", async () => {
      const request = {
        establishmentId: null,
        purpose: "extraction" as const,
        model: "fournisseur-test/modele-test",
        cents: 10,
      };
      const calls = async () =>
        (
          await one<{ n: number }>(
            site,
            "SELECT count(*)::int AS n FROM prospection.prosp_ai_calls"
          )
        ).n;
      await setStop(false);
      await site.query(
        "UPDATE prospection.prosp_settings SET monthly_cap_cents = 100000, daily_cap_cents = 100000, establishment_cap_cents = 100000"
      );
      try {
        const before = await calls();
        for (const level of ["REPEATABLE READ", "SERIALIZABLE"] as const)
          expect(
            await underIsolation(
              robot,
              20,
              level,
              "SELECT * FROM prospection.reserve_ai_spend(NULL, 'extraction', 'm', 10)",
              () => []
            ),
            level
          ).toEqual(Array(20).fill("spend_refused:isolation"));
        // Le même niveau, réglé pour le rôle : chaque instruction seule, toujours refusée.
        const repeatable = await t.createLogin({
          label: "repeatable_t",
          groups: ["prosp_worker"],
        });
        await superuser.query(
          `ALTER ROLE "${repeatable.role}" SET default_transaction_isolation = 'repeatable read'`
        );
        const repeatableDb = createRobotDb(repeatable.url);
        expect(
          await Promise.all(
            Array.from({ length: 5 }, () => reserveSpend(repeatableDb, request))
          )
        ).toEqual(
          Array(5).fill({ ok: false, refusal: "spend_counter_unavailable" })
        );
        expect(await calls()).toBe(before);

        const db = createRobotDb(t.urls.robot);
        const granted = await reserveSpend(db, request);
        if (!granted.ok) throw new Error(granted.refusal);
        const reference = granted.reservation.reference;
        for (const ran of [
          "cost_cents = 10",
          `generation_id = 'gen-${unique()}'`,
          "served_provider = 'fournisseur-test'",
          "input_tokens = 900",
          "output_tokens = 900",
        ])
          expect(
            await attempt(
              robot,
              `UPDATE prospection.prosp_ai_calls SET status = 'released', ${ran}, completed_at = now() WHERE reference = $1`,
              [reference]
            ),
            ran
          ).toBe("ai_call_refused:released_after_call");
        expect(
          await completeSpend(db, granted.reservation, {
            status: "released",
            errorCode: "not_sent",
          })
        ).toBe(true);
        expect(
          await one(
            site,
            "SELECT status, cost_cents, error_code FROM prospection.prosp_ai_calls WHERE reference = $1",
            [reference]
          )
        ).toEqual({
          status: "released",
          cost_cents: null,
          error_code: "not_sent",
        });
      } finally {
        await site.query(
          "UPDATE prospection.prosp_settings SET monthly_cap_cents = 0, daily_cap_cents = 0, establishment_cap_cents = 0"
        );
      }
    });
  });

  describe("alertes (prosp_alerts)", () => {
    it("refuse une adresse dans la clé de dédoublonnage, comme dans les détails et la référence", async () => {
      const db = createRobotDb(t.urls.robot);
      expect(() =>
        raiseAlertQuery(db, {
          kind: "reply_received",
          dedupeKey: "reply_received:prenom.nom@etab.test",
        })
      ).toThrow("alert_refused:address");
      expect(
        await attempt(
          robot,
          `INSERT INTO prospection.prosp_alerts (reference, kind, severity, dedupe_key)
           VALUES (prospection.new_reference('ALR-'), 'reply_received', 'warning', 'reply_received:prenom.nom@etab.test')`
        )
      ).toMatch(/prosp_alerts_dedupe_key_check/);
      await raiseAlertQuery(db, {
        kind: "reply_received",
        dedupeKey: `reply_received:CTC-${unique()}`,
      });
    });
  });

  describe("listes de la base et listes du code", () => {
    it("chaque CHECK à liste vaut la constante TypeScript correspondante", async () => {
      const expected: Record<string, readonly string[]> = {
        prosp_country_rules_status_check: constants.COUNTRY_RULE_STATUSES,
        prosp_country_rules_b2b_email_regime_check: constants.B2B_EMAIL_REGIMES,
        prosp_sources_kind_check: constants.SOURCE_KINDS,
        prosp_import_files_kind_check: constants.IMPORT_KINDS,
        prosp_import_files_status_check: constants.IMPORT_STATUSES,
        prosp_establishments_establishment_type_check:
          constants.ESTABLISHMENT_TYPES,
        prosp_establishments_pipeline_state_check: constants.PIPELINE_STATES,
        prosp_establishments_site_access_check: constants.SITE_ACCESS_STATES,
        prosp_contacts_kind_check: constants.CONTACT_KINDS,
        prosp_contacts_email_status_check: constants.EMAIL_STATUSES,
        prosp_contacts_status_check: constants.CONTACT_STATUSES,
        prosp_documents_access_decision_check:
          constants.DOCUMENT_ACCESS_DECISIONS,
        prosp_ai_calls_purpose_check: constants.AI_CALL_PURPOSES,
        prosp_ai_calls_status_check: constants.AI_CALL_STATUSES,
        prosp_evidence_field_check: constants.EVIDENCE_FIELDS,
        prosp_evidence_status_check: constants.EVIDENCE_STATUSES,
        prosp_evidence_extractor_check: constants.EVIDENCE_EXTRACTORS,
        prosp_evidence_contact_check: constants.CONTACT_EVIDENCE_FIELDS,
        prosp_messages_message_language_check: constants.MESSAGE_LANGUAGES,
        prosp_messages_status_check: constants.MESSAGE_STATUSES,
        prosp_messages_rejection_reason_check: constants.REJECTION_REASONS,
        prosp_message_events_event_type_check: constants.MESSAGE_EVENT_TYPES,
        prosp_message_events_via_check: constants.MESSAGE_EVENT_CHANNELS,
        prosp_suppressions_scope_check: constants.SUPPRESSION_SCOPES,
        prosp_suppressions_reason_check: constants.SUPPRESSION_REASONS,
        prosp_suppressions_origin_check: constants.SUPPRESSION_ORIGINS,
        prosp_suppression_inbox_scope_check: constants.SUPPRESSION_SCOPES,
        prosp_suppression_inbox_reason_check: constants.HANDOFF_REASONS,
        prosp_suppression_inbox_origin_check: constants.HANDOFF_ORIGINS,
        prosp_suppression_inbox_status_check: constants.HANDOFF_STATUSES,
        prosp_jobs_job_type_check: constants.JOB_TYPES,
        prosp_jobs_status_check: constants.JOB_STATUSES,
        prosp_alerts_kind_check: constants.ALERT_KINDS,
        prosp_alerts_severity_check: constants.ALERT_SEVERITIES,
        prosp_alerts_urgent_check: constants.URGENT_ALERT_KINDS,
        prosp_reconciliation_runs_trigger_check:
          constants.RECONCILIATION_TRIGGERS,
        prosp_reconciliation_runs_outcome_check:
          constants.RECONCILIATION_OUTCOMES,
        prosp_reconciliation_acks_gap_kind_check: ACKABLE_GAP_KINDS,
        prosp_audit_logs_actor_kind_check: constants.AUDIT_ACTOR_KINDS,
        prosp_audit_logs_action_check: constants.AUDIT_ACTIONS,
        prosp_audit_logs_entity_type_check: constants.AUDIT_ENTITY_TYPES,
      };
      const checks = new Map(
        (
          await rows<{ conname: string; definition: string }>(
            owner,
            `SELECT c.conname, pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c
             JOIN pg_namespace n ON n.oid = c.connamespace
             WHERE n.nspname = 'prospection' AND c.contype = 'c'`
          )
        ).map(check => [check.conname, check.definition])
      );
      // Aucune liste de la base sans sa constante.
      const lists = [...checks]
        .filter(([, definition]) => /ANY \(+ARRAY\[/.test(definition))
        .map(([name]) => name);
      expect(lists.filter(name => !(name in expected))).toEqual([]);
      for (const [name, values] of Object.entries(expected)) {
        const definition = checks.get(name);
        expect(definition, name).toBeDefined();
        // Une liste d'une seule valeur est rendue comme une égalité.
        const actual = definition!.includes("ARRAY[")
          ? quotedListAfter(definition!, "ARRAY[")
          : [...definition!.matchAll(/= '((?:[^']|'')*)'::/g)].map(
              match => match[1]
            );
        expect(sorted(actual), name).toEqual(sorted(values));
      }
    });

    it("les listes écrites dans les fonctions, la vue et l'index valent celles du code", async () => {
      const definition = async (name: string) =>
        (
          await one<{ source: string }>(
            owner,
            "SELECT pg_get_functiondef($1::regprocedure) AS source",
            [name]
          )
        ).source;
      expect(
        sorted(
          quotedListAfter(
            await definition("prospection.messages_guard()"),
            "v_transitions constant text[] := ARRAY["
          )
        )
      ).toEqual(sorted(MESSAGE_TRANSITIONS.map(transitionKey)));
      expect(
        sorted(
          quotedListAfter(
            await definition(
              "prospection.raise_alert(text, text, text, jsonb)"
            ),
            "p_kind = ANY (ARRAY["
          )
        )
      ).toEqual(sorted(constants.URGENT_ALERT_KINDS));
      expect(
        sorted(
          quotedListAfter(
            await definition("prospection.new_reference(text)"),
            "p_prefix = ANY (ARRAY["
          )
        )
      ).toEqual(sorted(constants.REFERENCE_PREFIXES));
      expect(
        sorted(
          quotedListAfter(
            await definition(
              "prospection.erase_contact(integer, text, text, text)"
            ),
            "p_reason = ANY (ARRAY["
          )
        )
      ).toEqual(sorted(constants.ERASURE_REASONS));
      const auditChain = await definition("prospection.audit_chain()");
      expect(
        sorted(
          quotedListAfter(auditChain, "v_site_only constant text[] := ARRAY[")
        )
      ).toEqual(sorted(constants.SITE_ONLY_AUDIT_ACTIONS));
      expect(
        sorted(
          quotedListAfter(auditChain, "v_robot_only constant text[] := ARRAY[")
        )
      ).toEqual(sorted(constants.ROBOT_ONLY_AUDIT_ACTIONS));
      const contactsGuard = await definition("prospection.contacts_guard()");
      expect(sorted(quotedListAfter(contactsGuard, "AND status IN ("))).toEqual(
        sorted(constants.ACTIVE_CONTACT_STATUSES)
      );
      expect(
        sorted(
          quotedListAfter(
            contactsGuard,
            "WHERE contact_id = NEW.id AND status IN ("
          )
        )
      ).toEqual(sorted(constants.RECIPIENT_LOCKING_STATUSES));
      expect(
        sorted(
          quotedListAfter(
            (
              await one<{ source: string }>(
                owner,
                "SELECT pg_get_viewdef('prospection.v_current_country_rules'::regclass) AS source"
              )
            ).source,
            "ARRAY["
          )
        )
      ).toEqual(sorted(constants.SENDABLE_B2B_EMAIL_REGIMES));
      expect(
        sorted(
          quotedListAfter(
            (
              await one<{ source: string }>(
                owner,
                "SELECT indexdef AS source FROM pg_indexes WHERE indexname = 'prosp_messages_one_live_per_contact'"
              )
            ).source,
            "ARRAY["
          )
        )
      ).toEqual(sorted(constants.CLOSED_MESSAGE_STATUSES));
    });
  });

  describe("porte principale du robot (runtime.ts)", () => {
    const handoff = generateHandoffKeyPair();

    const env = (databaseUrl: string, exclusionPepper = pepper) =>
      robotEnv(databaseUrl, exclusionPepper, handoff.privateKeyPkcs8);

    const gates = (databaseUrl: string, exclusionPepper = pepper) => {
      const urgent = createMemoryUrgentChannel();
      const runtime = createRobotRuntime({
        env: env(databaseUrl, exclusionPepper),
        context: "test",
        handoffPublicKey: handoff.publicKeyX,
        urgentChannel: urgent,
        database: createRobotDb,
      });
      return { runtime, urgent };
    };

    it("ouvre la porte au rôle du robot, et le tick bat et envoie les alertes urgentes", async () => {
      const { runtime, urgent } = gates(t.urls.robot);
      const state = await runtime.gates();
      expect(state.core).toEqual({ ok: true, codes: [] });
      expect(state.db).not.toBeNull();
      const result = await runtime.runPass("tick", state);
      expect(result).toMatchObject({
        pass: "tick",
        outcome: "done",
        steps: { heartbeat: "ok", urgentAlerts: "sent:1,waiting:0" },
      });
      expect(urgent.sent.map(alert => alert.kind)).toEqual(["general_stop"]);
      expect(
        await one(
          site,
          "SELECT heartbeat_at IS NOT NULL AS beat FROM prospection.prosp_status"
        )
      ).toEqual({ beat: true });
      expect(
        await rows(
          site,
          "SELECT kind FROM prospection.prosp_alerts WHERE severity = 'urgent' AND urgent_sent_at IS NULL AND resolved_at IS NULL"
        )
      ).toEqual([]);
    });

    it("refuse un rôle trop large, un poivre différent (arrêt et alerte), un schéma trop ancien", async () => {
      const superuserGate = await gates(t.urls.superuser).runtime.gates();
      expect(superuserGate.core.ok).toBe(false);
      expect(superuserGate.core.codes).toEqual(
        expect.arrayContaining(["role_check_failed:attributes"])
      );
      expect(superuserGate.db).toBeNull();

      await setStop(false);
      const otherPepper = gates(t.urls.robot, randomBytes(32));
      const mismatch = await otherPepper.runtime.gates();
      expect(mismatch.core).toEqual({ ok: false, codes: ["pepper_mismatch"] });
      expect(otherPepper.urgent.sent).toEqual([
        {
          kind: "configuration_refused",
          reference: "pepper_mismatch",
          link: null,
        },
      ]);
      expect(
        await one(
          site,
          "SELECT general_stop, stopped_by FROM prospection.prosp_settings"
        )
      ).toEqual({
        general_stop: true,
        stopped_by: "system:robot:pepper_check",
      });
      expect(
        await rows(
          site,
          "SELECT severity FROM prospection.prosp_alerts WHERE kind = 'pepper_mismatch'"
        )
      ).toEqual([{ severity: "urgent" }]);

      // Un schéma plus ancien que celui du cœur.
      await asReplica(
        "UPDATE prospection.prosp_settings SET schema_version = 0"
      );
      try {
        const tooOld = await gates(t.urls.robot).runtime.gates();
        expect(tooOld.core).toEqual({
          ok: false,
          codes: ["schema_version_too_old"],
        });
      } finally {
        await asReplica(
          "UPDATE prospection.prosp_settings SET schema_version = $1",
          [constants.ROBOT_SCHEMA_VERSION]
        );
      }
    });
  });
});
