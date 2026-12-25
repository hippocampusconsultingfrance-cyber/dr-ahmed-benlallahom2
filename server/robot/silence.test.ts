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
import { createRobotDb, type RobotDb } from "./db/client";
import { applySequencerEvents } from "./sequencer/events";
import { createFakeSequencer, type FakeSequencer } from "./sequencer/fake";
import { propagateStop } from "./sequencer/pause";
import { checkSilence } from "./sequencer/silence";
import { useLocalNeon, type LocalNeon } from "./testing/localNeon";
import { useNoNetwork } from "./testing/noNetwork";
import {
  oppositionFixtures,
  type FixtureMessage,
  type OppositionFixtures,
} from "./testing/oppositionFixtures";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "./testing/postgres";
import { createRobotTestDb, type RobotTestDb } from "./testing/robotTestDb";

useNoNetwork();

/**
 * La règle de silence, message par message (design § 7.6.2), horloge
 * simulée (seul Date est remplacé : la base et ses requêtes gardent leurs
 * minuteries) : une journée calme sans message en retard ne fait rien ; un
 * message en retard au-delà de la marge est demandé au séquenceur — envoyé,
 * il est appliqué comme un événement ; arrêté chez le séquenceur, il est
 * annulé sans arrêter le robot ; prévu plus tard, son heure attendue
 * avance (dans la borne du report) ; inconnu ou absent, il lève
 * message_not_sent et arrête le robot, une fois par message ; un message
 * déjà signalé n'est plus demandé qu'à la passe quotidienne ; pendant un
 * arrêt, rien n'est demandé, et après la levée d'un arrêt avec pause du
 * séquenceur le retard repart de la levée ; seul le robot pose le préfixe
 * de ses événements.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

const pepper = randomBytes(32);
const MINUTE = 60_000;
/** La marge réglée par défaut (prosp_settings.silence_margin_minutes). */
const MARGIN_MINUTES = 240;

describePg("règle de silence sur PostgreSQL 16", { timeout: 120_000 }, () => {
  let server: TestPostgres;
  let t: RobotTestDb;
  let fx: OppositionFixtures;
  let localNeon: LocalNeon;
  let db: RobotDb;
  let fake: FakeSequencer;
  /** L'heure réelle au départ : la base horodate avec la sienne. */
  const base = Date.now();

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
    db = createRobotDb(t.urls.robot);
  }, 180_000);

  afterAll(async () => {
    await localNeon?.close();
    await t?.close();
    await server?.stop();
  }, 60_000);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(base);
    fake = createFakeSequencer({ now: () => Date.now() });
    // Chaque cas part d'un robot en marche, sans message poussé en attente.
    await fx.asReplica(
      "UPDATE prospection.prosp_messages SET status = 'sent' WHERE status = 'pushed'"
    );
    await fx.asReplica(`UPDATE prospection.prosp_settings
      SET general_stop = false, lifted_by = 'owner-test', lift_reason = 'Levée pour le test', lifted_at = now()
      WHERE id = 1`);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Un message poussé, attendu à `expectedAt`, que le séquenceur factice connaît (ou non). */
  async function pushed(
    expectedAt: number,
    known = true
  ): Promise<FixtureMessage> {
    const target = await fx.contact();
    const message = await fx.pushedMessage(target);
    await fx.asReplica(
      "UPDATE prospection.prosp_messages SET expected_send_by = $2 WHERE id = $1",
      [message.id, new Date(expectedAt)]
    );
    if (known)
      await fake.addLead({
        ref: message.reference,
        email: target.email,
        subject: "Objet du message",
        text: "Corps du message.",
        language: "fr",
        campaignRef: "campagne-fr",
      });
    return message;
  }

  async function state(message: FixtureMessage) {
    return fx.one<{
      status: string;
      expected_send_by: Date;
      general_stop: boolean;
      stopped_by: string;
      alerts: string;
    }>(
      t.superuser,
      `SELECT m.status, m.expected_send_by, s.general_stop, s.stopped_by,
         (SELECT count(*) FROM prospection.prosp_alerts a
          WHERE a.kind = 'message_not_sent' AND a.entity_ref = m.reference) AS alerts
       FROM prospection.prosp_messages m CROSS JOIN prospection.prosp_settings s
       WHERE m.id = $1 AND s.id = 1`,
      [message.id]
    );
  }

  const run = () => checkSilence(db, fake, { pepper, now: Date.now });
  /** La passe quotidienne : les messages déjà signalés. */
  const daily = () =>
    checkSilence(db, fake, { pepper, now: Date.now, reported: true });

  it("une journée calme, sans message en retard, ne fait rien", async () => {
    const message = await pushed(base + 60 * MINUTE);
    // Une journée entière passe ; l'heure attendue plus la marge n'est pas dépassée.
    vi.setSystemTime(base + (60 + MARGIN_MINUTES - 1) * MINUTE);
    expect(await run()).toEqual({
      checked: 0,
      sent: 0,
      cancelled: 0,
      rescheduled: 0,
      notSent: 0,
      stopped: false,
    });
    expect(fake.calls.findLeadByRef).toBe(0);
    expect(await state(message)).toMatchObject({
      status: "pushed",
      general_stop: false,
      alerts: "0",
    });
    // Sans aucun message poussé : rien non plus.
    await fx.asReplica(
      "UPDATE prospection.prosp_messages SET status = 'sent' WHERE status = 'pushed'"
    );
    vi.setSystemTime(base + 30 * 24 * 60 * MINUTE);
    expect((await run()).checked).toBe(0);
    expect((await state(message)).general_stop).toBe(false);
  });

  it("en retard et envoyé chez le séquenceur : appliqué comme un événement, sans arrêt", async () => {
    const message = await pushed(base - 10 * MINUTE);
    fake.setLeadState(message.reference, "sent");
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ checked: 1, sent: 1, notSent: 0 });
    expect(await state(message)).toMatchObject({
      status: "sent",
      general_stop: false,
    });
    const event = await fx.one<{ provider_event_id: string; via: string }>(
      t.superuser,
      "SELECT provider_event_id, via FROM prospection.prosp_message_events WHERE message_id = $1",
      [message.id]
    );
    expect(event).toEqual({
      provider_event_id: `robot-silence:${message.reference}`,
      via: "poll",
    });
    // Le premier message informe la personne ; la règle de silence ne compte aucune relance.
    const contact = await fx.one<{
      info_notice_sent_at: Date | null;
      followups_seen: number;
    }>(
      t.superuser,
      `SELECT c.info_notice_sent_at, m.followups_seen FROM prospection.prosp_messages m
       JOIN prospection.prosp_contacts c ON c.id = m.contact_id WHERE m.id = $1`,
      [message.id]
    );
    expect(contact.info_notice_sent_at).not.toBeNull();
    expect(contact.followups_seen).toBe(0);
  });

  it("en retard et arrêté chez le séquenceur : annulé, sans arrêt du robot", async () => {
    const message = await pushed(base - 10 * MINUTE);
    fake.setLeadState(message.reference, "stopped");
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ checked: 1, cancelled: 1 });
    expect(await state(message)).toMatchObject({
      status: "cancelled",
      general_stop: false,
      alerts: "0",
    });
    const journal = await fx.one<{ metadata: Record<string, string> }>(
      t.superuser,
      `SELECT metadata FROM prospection.prosp_audit_logs
       WHERE action = 'message_cancelled' AND entity_ref = $1`,
      [message.reference]
    );
    expect(journal.metadata).toEqual({
      cause: "sequencer_stopped",
      via: "silence",
    });
  });

  it("en retard et prévu plus tard : l'heure attendue avance, sans arrêt", async () => {
    const message = await pushed(base - 10 * MINUTE);
    const later = new Date(base + 2 * 24 * 60 * MINUTE);
    fake.setLeadState(message.reference, "scheduled", later);
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ checked: 1, rescheduled: 1 });
    const after = await state(message);
    expect(after).toMatchObject({ status: "pushed", general_stop: false });
    expect(new Date(after.expected_send_by).getTime()).toBe(later.getTime());
    // Le tick suivant ne le voit plus en retard.
    expect((await run()).checked).toBe(0);
  });

  it("prévu au-delà de la borne du report : message_not_sent et arrêt", async () => {
    const message = await pushed(base - 10 * MINUTE);
    fake.setLeadState(
      message.reference,
      "scheduled",
      new Date(base + 30 * 24 * 60 * MINUTE)
    );
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ rescheduled: 0, notSent: 1 });
    expect(await state(message)).toMatchObject({
      status: "pushed",
      general_stop: true,
      alerts: "1",
    });
    const detail = await fx.one<{ details: Record<string, string> }>(
      t.superuser,
      "SELECT details FROM prospection.prosp_alerts WHERE kind = 'message_not_sent' AND entity_ref = $1",
      [message.reference]
    );
    expect(detail.details).toEqual({ code: "lead_scheduled_past_limit" });
  });

  it("inconnu du séquenceur : message_not_sent et arrêt, une fois par message", async () => {
    const message = await pushed(base - 10 * MINUTE);
    fake.setLeadState(message.reference, "unknown");
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ checked: 1, notSent: 1 });
    expect(await state(message)).toMatchObject({
      status: "pushed",
      general_stop: true,
      stopped_by: `system:message_not_sent:${message.reference}`,
      alerts: "1",
    });
    // Le propriétaire lève l'arrêt : le même message ne l'arrête plus ; le
    // tick ne le demande plus, la passe quotidienne si, une fois par jour.
    await t.site.query(
      "SELECT prospection.lift_stop('owner-test', 'Vérifié chez le séquenceur')"
    );
    const calls = fake.calls.findLeadByRef;
    expect(await run()).toMatchObject({ checked: 0, notSent: 0 });
    expect(fake.calls.findLeadByRef).toBe(calls);
    expect(await daily()).toMatchObject({ checked: 1, notSent: 0 });
    expect(fake.calls.findLeadByRef).toBeGreaterThan(calls);
    expect((await state(message)).general_stop).toBe(false);
    // Son envoi, plus tard, s'applique encore.
    fake.setLeadState(message.reference, "sent");
    expect(await daily()).toMatchObject({ checked: 1, sent: 1 });
    expect((await state(message)).status).toBe("sent");
  });

  it("absent du séquenceur ou sans réponse : message_not_sent et arrêt", async () => {
    const absent = await pushed(base - 10 * MINUTE, false);
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ notSent: 1 });
    expect(await state(absent)).toMatchObject({
      general_stop: true,
      alerts: "1",
    });
    const detail = await fx.one<{ details: Record<string, string> }>(
      t.superuser,
      "SELECT details FROM prospection.prosp_alerts WHERE kind = 'message_not_sent' AND entity_ref = $1",
      [absent.reference]
    );
    expect(detail.details).toEqual({ code: "lead_missing" });

    await fx.asReplica(`UPDATE prospection.prosp_settings
      SET general_stop = false, lifted_by = 'owner-test', lift_reason = 'Levée pour le test', lifted_at = now()
      WHERE id = 1`);
    await fx.asReplica(
      "UPDATE prospection.prosp_messages SET status = 'sent' WHERE id = $1",
      [absent.id]
    );
    const silent = await pushed(base - 10 * MINUTE);
    fake.failNext("findLeadByRef", { code: "sequencer_unavailable", times: 2 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await run()).toMatchObject({ notSent: 1 });
    expect(await state(silent)).toMatchObject({
      general_stop: true,
      alerts: "1",
    });
  });

  it("des messages perdus et déjà signalés ne prennent jamais la place d'un nouveau retard", async () => {
    for (let index = 0; index < 20; index += 1)
      await pushed(base - 10 * MINUTE, false);
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ checked: 20, notSent: 20 });
    await t.site.query(
      "SELECT prospection.lift_stop('owner-test', 'Vérifié chez le séquenceur')"
    );
    // Les vingt restent « pushed » (perdus chez le séquenceur) ; le tick ne
    // demande que le nouveau retard.
    const late = await pushed(base - 5 * MINUTE, false);
    const calls = fake.calls.findLeadByRef;
    expect(await run()).toMatchObject({ checked: 1, notSent: 1 });
    // Un seul message demandé (par sa référence, puis par celle du lead).
    expect(fake.calls.findLeadByRef).toBe(calls + 2);
    expect(await state(late)).toMatchObject({
      status: "pushed",
      general_stop: true,
      stopped_by: `system:message_not_sent:${late.reference}`,
      alerts: "1",
    });
  });

  it("le silence d'une pause du robot ne signale rien ; après la levée, le retard repart de la levée, puis arrête", async () => {
    const message = await pushed(base - 10 * MINUTE);
    // Arrêt général, puis la pause du séquenceur par le robot.
    await t.site.query(
      "SELECT prospection.trigger_stop('admin', 'owner-test', 'Arrêt pour le test de la pause')"
    );
    expect(await propagateStop(db, fake)).toBe("paused");
    expect(fake.paused()).toBe(true);
    // Trois jours d'arrêt : rien n'est demandé ni signalé.
    vi.setSystemTime(base + 3 * 24 * 60 * MINUTE);
    const calls = fake.calls.findLeadByRef;
    expect(await run()).toMatchObject({ checked: 0, stopped: true });
    expect(fake.calls.findLeadByRef).toBe(calls);
    expect(await state(message)).toMatchObject({
      status: "pushed",
      general_stop: true,
      alerts: "0",
    });
    // Levée : le séquenceur, relancé à la main, a jusqu'à la deuxième fenêtre
    // d'envoi qui suit la levée ; juste après, rien n'est en retard.
    await t.site.query(
      "SELECT prospection.lift_stop('owner-test', 'Cause traitée, reprise')"
    );
    vi.setSystemTime(base + MARGIN_MINUTES * MINUTE);
    expect(await run()).toMatchObject({ checked: 0, notSent: 0 });
    // Toujours pas parti bien après : arrêt, une fois.
    vi.setSystemTime(base + 10 * 24 * 60 * MINUTE);
    expect(await run()).toMatchObject({ checked: 1, notSent: 1 });
    expect(await state(message)).toMatchObject({
      status: "pushed",
      general_stop: true,
      stopped_by: `system:message_not_sent:${message.reference}`,
      alerts: "1",
    });
  });

  it("un événement extérieur qui porte le préfixe de la règle de silence est refusé", async () => {
    const message = await pushed(base + 60 * MINUTE);
    for (const via of ["webhook", "poll"] as const)
      expect(
        await applySequencerEvents(
          db,
          [
            {
              id: `robot-silence:${message.reference}`,
              type: "sent",
              ref: message.reference,
              occurredAt: new Date(base),
            },
          ],
          { via, pepper }
        )
      ).toEqual({ applied: 0, duplicates: 0, skipped: 1 });
    expect((await state(message)).status).toBe("pushed");
    const events = await fx.one<{ count: string }>(
      t.superuser,
      "SELECT count(*) AS count FROM prospection.prosp_message_events WHERE message_id = $1",
      [message.id]
    );
    expect(events.count).toBe("0");
  });
});
