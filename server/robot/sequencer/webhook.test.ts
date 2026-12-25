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
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { generateHandoffKeyPair } from "../../exclusionHandoff";
import { createRobotDb, type RobotDb } from "../db/client";
import { fingerprint } from "../exclusion";
import { useLocalNeon, type LocalNeon } from "../testing/localNeon";
import { useNoNetwork } from "../testing/noNetwork";
import {
  oppositionFixtures,
  type FixtureContact,
  type FixtureMessage,
  type OppositionFixtures,
} from "../testing/oppositionFixtures";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "../testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "../testing/robotTestDb";
import { createMemoryUrgentChannel } from "../urgentChannel";
import { createRobotHandlers } from "../vercel/handlers";
import { applySequencerEvents } from "./events";
import {
  createFakeSequencer,
  FAKE_WEBHOOK_SIGNATURE_HEADER,
  type FakeSequencer,
} from "./fake";
import { pollSequencerEvents } from "./poll";
import { SEQUENCER_WEBHOOK_MAX_BYTES, type SequencerEvent } from "./port";

useNoNetwork();

/**
 * Le webhook du séquenceur (design § 7.6.1) : signature vérifiée avant
 * tout, chaque événement appliqué une fois, statut avancé par rang et
 * jamais en arrière, 503 quand la base ne répond pas (le séquenceur
 * redélivre, et le doublon n'a pas d'effet).
 */

const handoff = generateHandoffKeyPair();
const pepper = randomBytes(32);
const SECRET = `whsec-${randomBytes(16).toString("hex")}`;
const NOW = Date.parse("2027-03-01T09:00:00Z");

function env(databaseUrl?: string) {
  return {
    ROBOT_ENV: "production",
    ...(databaseUrl ? { ROBOT_DATABASE_URL: databaseUrl } : {}),
    ROBOT_EXCLUSION_PEPPER: pepper.toString("base64"),
    ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
    CRON_SECRET: `cron-${randomBytes(24).toString("hex")}`,
  };
}

function post(signed: { headers: Headers; body: string }) {
  return new Request("https://robot.test/api/sequencer-webhook", {
    method: "POST",
    headers: signed.headers,
    body: signed.body,
  });
}

describe("webhook du séquenceur, avant la base", () => {
  // La porte principale refuse (pas de base) et le dit dans le journal du serveur.
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const event: SequencerEvent = {
    id: "evt-1",
    type: "delivered",
    ref: "MSG-AAAAAAAAAAAA",
    occurredAt: new Date(NOW - 1_000),
  };

  function handlersWith(sequencer: FakeSequencer) {
    const database = vi.fn(createRobotDb);
    const handlers = createRobotHandlers({
      env: env(),
      context: "test",
      handoffPublicKey: handoff.publicKeyX,
      urgentChannel: createMemoryUrgentChannel(),
      now: () => NOW,
      database,
      sequencer,
    });
    return { handlers, database };
  }

  it("404 quand l'adaptateur ne reçoit pas de webhook", async () => {
    const { handlers } = handlersWith(createFakeSequencer({ now: () => NOW }));
    const response = await handlers.webhookPOST(
      post({ headers: new Headers(), body: "{}" })
    );
    expect(response.status).toBe(404);
  });

  it("401 pour une signature fausse, absente, d'un autre secret ou trop ancienne, avant même la porte principale", async () => {
    const fake = createFakeSequencer({ webhookSecret: SECRET, now: () => NOW });
    const other = createFakeSequencer({
      webhookSecret: `${SECRET}-autre`,
      now: () => NOW,
    });
    const { handlers, database } = handlersWith(fake);
    const signed = fake.signWebhook([event], new Date(NOW));
    const forged = new Headers(signed.headers);
    forged.set(FAKE_WEBHOOK_SIGNATURE_HEADER, `v1=${"0".repeat(64)}`);
    for (const request of [
      { headers: forged, body: signed.body },
      { headers: new Headers(), body: signed.body },
      {
        headers: signed.headers,
        body: signed.body.replace("delivered", "sent"),
      },
      other.signWebhook([event], new Date(NOW)),
      fake.signWebhook([event], new Date(NOW - 10 * 60_000)),
    ]) {
      const response = await handlers.webhookPOST(post(request));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "invalid_signature" });
    }
    // Sans base configurée, la porte principale refuse : une requête signée le dit.
    const valid = await handlers.webhookPOST(post(signed));
    expect(valid.status).toBe(503);
    expect(database).not.toHaveBeenCalled();
  });

  it("413 pour un corps trop gros : sur la longueur annoncée sans rien lire, sinon la lecture s'arrête à la limite", async () => {
    const fake = createFakeSequencer({ webhookSecret: SECRET, now: () => NOW });
    const { handlers } = handlersWith(fake);
    // Longueur annoncée : refusé avant toute lecture (le corps reste intact).
    const declared = new Request("https://robot.test/api/sequencer-webhook", {
      method: "POST",
      headers: { "content-length": String(SEQUENCER_WEBHOOK_MAX_BYTES + 1) },
      body: "{}",
    });
    expect((await handlers.webhookPOST(declared)).status).toBe(413);
    expect(declared.bodyUsed).toBe(false);
    // Sans longueur annoncée (par morceaux) : lu jusqu'à la limite seulement.
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    const streamed = new Request("https://robot.test/api/sequencer-webhook", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled > 100) controller.close();
          else controller.enqueue(chunk);
        },
      }),
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(streamed.headers.get("content-length")).toBeNull();
    expect((await handlers.webhookPOST(streamed)).status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(
      Math.ceil(SEQUENCER_WEBHOOK_MAX_BYTES / chunk.byteLength) + 2
    );
    // Un texte de la même taille, sans longueur annoncée : même refus.
    const response = await handlers.webhookPOST(
      post({
        headers: new Headers(),
        body: "x".repeat(SEQUENCER_WEBHOOK_MAX_BYTES + 1),
      })
    );
    expect(response.status).toBe(413);
  });
});

describe("un événement que la base refuse pour lui-même", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Une base sans données : les `failing` premiers lots échouent avec ce code (enveloppé, comme drizzle). */
  function stubDb(failing: number, code = "23514") {
    const dialect = new PgDialect();
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    let batches = 0;
    const db = {
      execute(query: SQL) {
        const rendered = dialect.sqlToQuery(query);
        executed.push(rendered);
        return Promise.resolve({
          rows: rendered.sql.includes("FROM prospection.prosp_settings")
            ? [{ sequencer_cursor: null, sequencer_polled_at: null }]
            : [],
        });
      },
      async batch(queries: unknown[]) {
        batches += 1;
        if (batches <= failing)
          throw new Error("Failed query", {
            cause: { code, message: "refused by the database" },
          });
        return queries.map(() => ({ rows: [] }));
      },
    };
    return { db: db as unknown as RobotDb, executed };
  }

  const at = new Date(NOW - 1_000);

  const alerts = (executed: Array<{ sql: string; params: unknown[] }>) =>
    executed.filter(query => query.params.includes("handoff_unreadable"));
  const suppressionInserts = (
    executed: Array<{ sql: string; params: unknown[] }>
  ) =>
    executed.filter(query =>
      query.sql.includes("INSERT INTO prospection.prosp_suppressions")
    );

  it("est compté « skipped » sans retenir les suivants ; sa part « opposition » s'inscrit seule, sans alerte", async () => {
    const { db, executed } = stubDb(1);
    const result = await applySequencerEvents(
      db,
      [
        {
          id: "<poison@mail.vendor.example>",
          type: "unsubscribed",
          ref: "MSG-AAAAAAAAAAAA",
          occurredAt: at,
          email: "personne@clinique.example",
        },
        {
          id: "evt-2",
          type: "delivered",
          ref: "MSG-AAAAAAAAAAAA",
          occurredAt: at,
        },
      ],
      { via: "webhook", pepper }
    );
    expect(result).toEqual({ applied: 1, duplicates: 0, skipped: 1 });
    // Le lot complet, puis l'exclusion seule (sans la ligne d'événement), réussie.
    expect(suppressionInserts(executed)).toHaveLength(2);
    expect(
      executed.filter(query =>
        query.sql.includes("INSERT INTO prospection.prosp_message_events")
      )
    ).toHaveLength(2);
    expect(alerts(executed)).toEqual([]);
  });

  it("une désinscription que la base refuse aussi seule lève une alerte urgente avec la référence du message", async () => {
    const { db, executed } = stubDb(2);
    const result = await applySequencerEvents(
      db,
      [
        {
          id: "<poison@mail.vendor.example>",
          type: "unsubscribed",
          ref: "MSG-AAAAAAAAAAAA",
          occurredAt: at,
          email: "personne@clinique.example",
        },
        {
          id: "evt-2",
          type: "delivered",
          ref: "MSG-AAAAAAAAAAAA",
          occurredAt: at,
        },
      ],
      { via: "webhook", pepper }
    );
    expect(result).toEqual({ applied: 1, duplicates: 0, skipped: 1 });
    const [alert] = alerts(executed);
    expect(alert).toBeDefined();
    expect(alert!.params).toContain("MSG-AAAAAAAAAAAA");
    expect(JSON.stringify(alert)).not.toContain("@");
  });

  it("un événement mal formé : la désinscription s'inscrit quand même ; sans adresse ni message, alerte urgente", async () => {
    const { db, executed } = stubDb(0);
    const result = await applySequencerEvents(
      db,
      [
        // Un identifiant hors de la forme du port (espace).
        {
          id: "evt 42",
          type: "unsubscribed",
          ref: "MSG-AAAAAAAAAAAA",
          occurredAt: at,
          email: "personne@clinique.example",
        },
        // Ni adresse ni message retrouvé : rien ne peut être exclu.
        {
          id: "evt 43",
          type: "complained",
          ref: "MSG-BBBBBBBBBBBB",
          occurredAt: new Date(Number.NaN),
        },
        // Un autre type mal formé : seulement compté.
        { id: "", type: "delivered", ref: "MSG-AAAAAAAAAAAA", occurredAt: at },
      ],
      { via: "poll", pepper }
    );
    expect(result).toEqual({ applied: 0, duplicates: 0, skipped: 3 });
    expect(suppressionInserts(executed)).toHaveLength(1);
    expect(
      executed.some(query =>
        query.sql.includes("INSERT INTO prospection.prosp_message_events")
      )
    ).toBe(false);
    const lost = alerts(executed);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.params).toContain("MSG-BBBBBBBBBBBB");
    expect(JSON.stringify(lost[0]!.params)).toContain("event_malformed");
  });

  it("une désinscription bien formée qui ne vise personne lève une alerte urgente", async () => {
    const { db, executed } = stubDb(0);
    expect(
      await applySequencerEvents(
        db,
        [
          {
            id: "evt-44",
            type: "unsubscribed",
            ref: "lead-inconnu",
            occurredAt: at,
            email: "pas une adresse",
          },
        ],
        { via: "webhook", pepper }
      )
    ).toEqual({ applied: 1, duplicates: 0, skipped: 0 });
    const lost = alerts(executed);
    expect(lost).toHaveLength(1);
    expect(JSON.stringify(lost[0]!.params)).toContain("opposition_unmatched");
    expect(suppressionInserts(executed)).toEqual([]);
  });

  it("une base injoignable remonte (503, curseur gardé)", async () => {
    const { db } = stubDb(1, "08006");
    await expect(
      applySequencerEvents(
        db,
        [
          {
            id: "evt-1",
            type: "delivered",
            ref: "MSG-AAAAAAAAAAAA",
            occurredAt: at,
          },
        ],
        { via: "webhook", pepper }
      )
    ).rejects.toThrow("Failed query");
  });

  it("le relevé avance son curseur au-delà d'un événement refusé", async () => {
    const fake = createFakeSequencer({ now: () => NOW });
    fake.emit({
      ref: "inconnue",
      type: "complained",
      email: "plainte@clinique.example",
      id: "<20261225.abc@mail.vendor.example>",
    });
    fake.emit({ ref: "inconnue", type: "unsubscribed" });
    const { db, executed } = stubDb(1);
    expect(
      await pollSequencerEvents(db, fake, { pepper, now: () => NOW })
    ).toMatchObject({ polled: true, applied: 1, pages: 1 });
    const cursor = executed.find(query =>
      query.sql.includes("UPDATE prospection.prosp_settings")
    );
    expect(cursor?.params[0]).not.toBeNull();
  });
});

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

describePg(
  "webhook du séquenceur sur PostgreSQL 16",
  { timeout: 120_000 },
  () => {
    let server: TestPostgres;
    let t: RobotTestDb;
    let fx: OppositionFixtures;
    let localNeon: LocalNeon;
    const clock = Date.now();
    let outage = false;
    let fake: FakeSequencer;
    let handlers: ReturnType<typeof createRobotHandlers>;
    let counter = 0;

    beforeAll(async () => {
      server = (await startTestPostgres(plan))!;
      t = await createRobotTestDb(server);
      localNeon = useLocalNeon();
      fx = oppositionFixtures({
        superuser: t.superuser,
        robot: t.robot,
        site: t.site,
        pepper,
      });
      await fx.countryRule("FR");
      fake = createFakeSequencer({ webhookSecret: SECRET, now: () => clock });
      handlers = createRobotHandlers({
        env: env(t.urls.robot),
        context: "test",
        handoffPublicKey: handoff.publicKeyX,
        urgentChannel: createMemoryUrgentChannel(),
        now: () => clock,
        // Une panne de la base, une fois les portes ouvertes.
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
        sequencer: fake,
      });
    }, 180_000);

    afterAll(async () => {
      await localNeon?.close();
      await t?.close();
      await server?.stop();
    }, 60_000);

    async function deliver(
      ...events: Array<
        Omit<SequencerEvent, "id" | "occurredAt"> & {
          id?: string;
          occurredAt?: Date;
        }
      >
    ) {
      const signed = fake.signWebhook(
        events.map(event => ({
          ...event,
          id: event.id ?? `evt-${++counter}`,
          occurredAt: event.occurredAt ?? new Date(clock - 1_000),
        })),
        new Date(clock)
      );
      const response = await handlers.webhookPOST(post(signed));
      return { status: response.status, body: await response.json(), signed };
    }

    const message = (target: FixtureMessage) =>
      fx.one<Record<string, unknown>>(
        t.site,
        `SELECT status, sent_at, replied_at, bounced_at, followups_seen, failure_code
       FROM prospection.prosp_messages WHERE id = $1`,
        [target.id]
      );
    const contact = (target: FixtureContact) =>
      fx.one<Record<string, unknown>>(
        t.site,
        "SELECT status, email_status, last_inbound_at IS NOT NULL AS inbound FROM prospection.prosp_contacts WHERE id = $1",
        [target.id]
      );
    const count = async (table: string) =>
      Number(
        (
          await fx.one<{ n: string }>(
            t.superuser,
            `SELECT count(*) AS n FROM prospection.${table}`
          )
        ).n
      );

    it("un événement livré deux fois ne s'applique qu'une fois", async () => {
      const target = await fx.contact();
      const pushed = await fx.pushedMessage(target);
      const first = await deliver({
        id: "evt-double",
        type: "replied",
        ref: pushed.reference,
      });
      expect(first).toMatchObject({
        status: 200,
        body: { applied: 1, duplicates: 0, skipped: 0 },
      });
      const state = {
        message: await message(pushed),
        events: await count("prosp_message_events"),
        journal: await count("prosp_audit_logs"),
        alerts: await fx.rows(
          t.site,
          "SELECT occurrences FROM prospection.prosp_alerts WHERE kind = 'reply_received'"
        ),
      };
      expect(state.alerts).toEqual([{ occurrences: 1 }]);
      // La même requête, rejouée telle quelle.
      const again = await handlers.webhookPOST(post(first.signed));
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({
        applied: 0,
        duplicates: 1,
        skipped: 0,
      });
      expect({
        message: await message(pushed),
        events: await count("prosp_message_events"),
        journal: await count("prosp_audit_logs"),
        alerts: await fx.rows(
          t.site,
          "SELECT occurrences FROM prospection.prosp_alerts WHERE kind = 'reply_received'"
        ),
      }).toEqual(state);
    });

    it("le statut avance par rang et ne recule jamais ; les dates ne se posent qu'une fois", async () => {
      const target = await fx.contact();
      const pushed = await fx.pushedMessage(target);
      const sentAt = new Date(clock - 60_000);
      expect(
        (
          await deliver({
            type: "delivered",
            ref: pushed.leadRef,
            occurredAt: sentAt,
          })
        ).body
      ).toMatchObject({ applied: 1 });
      expect(await message(pushed)).toMatchObject({
        status: "sent",
        sent_at: sentAt,
        followups_seen: 0,
      });
      expect(await contact(target)).toMatchObject({ status: "in_sequence" });
      // Un « failed » ou un « stopped » après l'envoi n'y change rien.
      await deliver({ type: "failed", ref: pushed.reference });
      await deliver({ type: "stopped", ref: pushed.reference });
      expect(await message(pushed)).toMatchObject({
        status: "sent",
        failure_code: null,
      });
      // Deux envois de plus (relances), puis la réponse.
      await deliver({
        type: "sent",
        ref: pushed.reference,
        occurredAt: new Date(clock - 50_000),
      });
      await deliver({
        type: "sent",
        ref: pushed.reference,
        occurredAt: new Date(clock - 40_000),
      });
      await deliver({
        type: "sent",
        ref: pushed.reference,
        occurredAt: new Date(clock - 30_000),
      });
      const repliedAt = new Date(clock - 20_000);
      await deliver({
        type: "replied",
        ref: pushed.reference,
        occurredAt: repliedAt,
      });
      await deliver({
        type: "replied",
        ref: pushed.reference,
        occurredAt: new Date(clock - 10_000),
      });
      expect(await message(pushed)).toMatchObject({
        status: "sent",
        sent_at: sentAt,
        replied_at: repliedAt,
        followups_seen: 2,
      });
      expect(await contact(target)).toEqual({
        status: "replied",
        email_status: "valid",
        inbound: true,
      });

      // Un autre message encore poussé : « failed » le clôt ; un « stopped » ensuite n'y change rien.
      const failing = await fx.pushedMessage(await fx.contact());
      await deliver({ type: "failed", ref: failing.leadRef });
      await deliver({ type: "stopped", ref: failing.leadRef });
      expect(await message(failing)).toMatchObject({
        status: "failed",
        failure_code: "sequencer_failed",
      });
      // « stopped » sur un message poussé : annulé, journal message_cancelled.
      const stopped = await fx.pushedMessage(await fx.contact());
      await deliver({ type: "stopped", ref: stopped.reference });
      expect(await message(stopped)).toMatchObject({ status: "cancelled" });
      expect(
        await fx.rows(
          t.site,
          "SELECT actor_ref, metadata FROM prospection.prosp_audit_logs WHERE action = 'message_cancelled' AND entity_ref = $1",
          [stopped.reference]
        )
      ).toEqual([
        {
          actor_ref: "robot:sequencer",
          metadata: { cause: "sequencer_stopped", via: "webhook" },
        },
      ]);
      // Un rebond : l'adresse et le contact « bounced ».
      const bouncing = await fx.contact();
      const bounced = await fx.pushedMessage(bouncing);
      await deliver({ type: "bounced", ref: bounced.reference });
      expect(await message(bounced)).toMatchObject({ status: "sent" });
      expect(await contact(bouncing)).toMatchObject({
        status: "bounced",
        email_status: "bounced",
      });
      // Une plainte : exclusion, contact effacé, alerte urgente.
      const complaining = await fx.contact();
      const complained = await fx.pushedMessage(complaining);
      await deliver({ type: "complained", ref: complained.reference });
      expect(await contact(complaining)).toMatchObject({ status: "erased" });
      expect(
        await fx.rows(
          t.site,
          "SELECT severity, entity_ref FROM prospection.prosp_alerts WHERE kind = 'complaint'"
        )
      ).toEqual([{ severity: "urgent", entity_ref: complained.reference }]);
      // Un événement pour une référence inconnue s'inscrit sans effet.
      expect(
        (await deliver({ type: "delivered", ref: "lead-inconnu" })).body
      ).toMatchObject({ applied: 1 });
    });

    it("503 quand la base ne répond pas ; l'événement redélivré s'applique alors", async () => {
      const target = await fx.contact();
      const pushed = await fx.pushedMessage(target);
      // Les portes ouvertes d'abord, puis la panne.
      await deliver({ type: "delivered", ref: "lead-chauffe" });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      outage = true;
      let signed: { headers: Headers; body: string };
      try {
        const failed = await deliver({
          id: "evt-panne",
          type: "delivered",
          ref: pushed.reference,
        });
        signed = failed.signed;
        expect(failed.status).toBe(503);
        expect(failed.body).toEqual({
          error: "sequencer_events_unavailable",
          reason: "database_error",
        });
      } finally {
        outage = false;
        vi.mocked(console.error).mockRestore();
      }
      expect(await message(pushed)).toMatchObject({ status: "pushed" });
      const retried = await handlers.webhookPOST(post(signed));
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({
        applied: 1,
        duplicates: 0,
        skipped: 0,
      });
      expect(await message(pushed)).toMatchObject({ status: "sent" });
    });

    it("plainte ou désinscription : l'identifiant de l'événement n'est jamais une clé ; l'adresse poussée est exclue aussi", async () => {
      const suppression = (value: string) =>
        fx.rows(
          t.site,
          "SELECT reference, reason, origin, source_ref FROM prospection.prosp_suppressions WHERE scope = 'email' AND fingerprint = $1",
          [fingerprint(pepper, "email", value)]
        );
      // Un identifiant à la façon d'un Message-ID, puis un de 200 caractères.
      const ids = ["<20261225.abc@mail.vendor.example>", `${"x".repeat(199)}@`];
      for (const [index, id] of ids.entries()) {
        const email = `plainte.${index}@clinique-plainte.test`;
        expect(
          await deliver({
            id,
            type: "complained",
            ref: `ref-inconnue-${index}`,
            email,
          })
        ).toMatchObject({
          status: 200,
          body: { applied: 1, duplicates: 0, skipped: 0 },
        });
        expect(await suppression(email)).toEqual([
          expect.objectContaining({
            reason: "complaint",
            origin: "sequencer",
            source_ref: null,
          }),
        ]);
      }
      const keys = await fx.rows<{ dedupe_key: string; severity: string }>(
        t.site,
        "SELECT dedupe_key, severity FROM prospection.prosp_alerts WHERE kind = 'complaint' AND entity_ref IS NULL ORDER BY id"
      );
      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(key.dedupe_key).toMatch(/^complaint:evt:[0-9a-f]{32}$/);
        expect(key.severity).toBe("urgent");
      }

      // Le séquenceur rend une variante de l'adresse poussée : les deux sont exclues.
      const target = await fx.contact();
      const pushed = await fx.pushedMessage(target);
      const variant = `variante.${target.email}`;
      expect(
        (
          await deliver({
            type: "unsubscribed",
            ref: pushed.reference,
            email: variant,
          })
        ).body
      ).toMatchObject({ applied: 1, skipped: 0 });
      const pushedSuppression = await suppression(target.email);
      const variantSuppression = await suppression(variant);
      for (const rows of [pushedSuppression, variantSuppression])
        expect(rows).toEqual([
          expect.objectContaining({
            reason: "unsubscribe",
            origin: "sequencer",
            source_ref: pushed.reference,
          }),
        ]);
      expect(await contact(target)).toMatchObject({ status: "erased" });
      const recorded = await fx.rows<{
        entity_ref: string;
        metadata: Record<string, unknown>;
      }>(
        t.site,
        "SELECT entity_ref, metadata FROM prospection.prosp_audit_logs WHERE action = 'opposition_recorded' AND entity_ref = ANY($1::text[]) ORDER BY chain_seq",
        [
          [
            (pushedSuppression[0] as { reference: string }).reference,
            (variantSuppression[0] as { reference: string }).reference,
          ],
        ]
      );
      expect(recorded).toHaveLength(2);
      for (const line of recorded)
        expect(line.metadata).toEqual({
          origin: "sequencer",
          reason: "unsubscribe",
          scope: "email",
        });
    });

    it("une désinscription mal formée ou refusée par la base : l'exclusion s'inscrit quand même, l'alerte nomme le message sinon", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const db = createRobotDb(t.urls.robot);
      const excluded = async (value: string) =>
        (
          await fx.rows(
            t.site,
            "SELECT 1 FROM prospection.prosp_suppressions WHERE scope = 'email' AND fingerprint = $1",
            [fingerprint(pepper, "email", value)]
          )
        ).length === 1;

      // Le webhook refuse un identifiant hors de la forme du port : le séquenceur le livrera de nouveau.
      const odd = await fx.contact();
      const oddMessage = await fx.pushedMessage(odd);
      expect(
        await deliver({
          id: "evt 1",
          type: "unsubscribed",
          ref: oddMessage.reference,
          email: odd.email,
        })
      ).toMatchObject({ status: 401 });
      expect(await excluded(odd.email)).toBe(false);

      // Relevé : identifiant mal formé ; puis une date que la base refuse (code 22…).
      const malformed = await fx.contact();
      const malformedMessage = await fx.pushedMessage(malformed);
      const refused = await fx.contact();
      const refusedMessage = await fx.pushedMessage(refused);
      expect(
        await applySequencerEvents(
          db,
          [
            {
              id: "evt 42",
              type: "unsubscribed",
              ref: malformedMessage.reference,
              occurredAt: new Date(clock - 1_000),
              email: malformed.email,
            },
            {
              id: `evt-${++counter}`,
              type: "unsubscribed",
              ref: refusedMessage.reference,
              occurredAt: new Date("+010000-01-01T00:00:00Z"),
            },
          ],
          { via: "poll", pepper }
        )
      ).toEqual({ applied: 0, duplicates: 0, skipped: 2 });
      for (const target of [malformed, refused]) {
        expect(await excluded(target.email)).toBe(true);
        expect(await contact(target)).toMatchObject({ status: "erased" });
        expect(await fx.tablesHolding(target.email)).toEqual([]);
      }
      expect(
        await fx.rows(
          t.site,
          "SELECT 1 FROM prospection.prosp_alerts WHERE kind = 'handoff_unreadable'"
        )
      ).toEqual([]);

      // Ni adresse lisible ni message retrouvé : alerte urgente, avec la référence donnée.
      expect(
        await applySequencerEvents(
          db,
          [
            {
              id: "evt 43",
              type: "complained",
              ref: "MSG-PERDUPERDU23",
              occurredAt: new Date(clock - 1_000),
            },
          ],
          { via: "poll", pepper }
        )
      ).toEqual({ applied: 0, duplicates: 0, skipped: 1 });
      expect(
        await fx.rows(
          t.site,
          "SELECT severity, entity_ref, details FROM prospection.prosp_alerts WHERE kind = 'handoff_unreadable'"
        )
      ).toEqual([
        {
          severity: "urgent",
          entity_ref: "MSG-PERDUPERDU23",
          details: { code: "event_malformed", type: "complained", via: "poll" },
        },
      ]);
    });
  }
);
