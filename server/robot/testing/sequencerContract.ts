import assert from "node:assert/strict";
import type { MessageEventType } from "../../../shared/prospection/constants";
import {
  SEQUENCER_EVENT_ID,
  type LeadStateName,
  type SequencerEvent,
  type SequencerLead,
  type SequencerPort,
  type SequencerWebhookRequest,
} from "../sequencer/port";

/**
 * La suite de contrat du port du séquenceur (design § 7.6.1, § 13 point 8) :
 * tout adaptateur la passe avant d'être retenu (OD-9). Elle n'importe pas
 * vitest (frontière des imports du robot) : le fichier de test lui donne sa
 * fonction `it`, et chaque cas vérifie avec node:assert.
 *
 * Le sujet donne le port et les gestes qu'un bac à sable du séquenceur
 * permet : produire un événement, faire avancer un lead, signer une requête
 * de webhook comme le séquenceur, lire l'état de pause et la liste
 * d'exclusion.
 */
export type SequencerContractSubject = {
  port: SequencerPort;
  now(): Date;
  emitEvent(event: {
    ref: string;
    type: MessageEventType;
    email?: string;
  }): Promise<void>;
  setLeadState(ref: string, state: LeadStateName): Promise<void>;
  isPaused(): Promise<boolean>;
  hasSuppression(entry: {
    scope: "email" | "domain";
    value: string;
  }): Promise<boolean>;
  /** null quand l'adaptateur ne reçoit pas de webhook. */
  signWebhook:
    | ((events: SequencerEvent[], at: Date) => SequencerWebhookRequest)
    | null;
};

type Register = (name: string, run: () => Promise<void>) => void;

function lead(ref: string): SequencerLead {
  return {
    ref,
    email: `contrat.${ref.toLowerCase()}@exemple.test`,
    subject: "Objet de contrat",
    text: "Texte de contrat.",
    language: "fr",
    campaignRef: "campagne-contrat",
  };
}

/** Relit tous les événements à partir d'un curseur, page après page. */
async function readAll(port: SequencerPort, from: string | null) {
  const events: SequencerEvent[] = [];
  let cursor = from;
  for (let page = 0; page < 100; page += 1) {
    const result = await port.listEvents(cursor);
    events.push(...result.events);
    cursor = result.cursor ?? cursor;
    if (!result.hasMore) return { events, cursor };
  }
  throw new Error("contract: listEvents never ends");
}

export function runSequencerContract(
  it: Register,
  subject: () => SequencerContractSubject | Promise<SequencerContractSubject>
): void {
  it("addLead rend leadRef et scheduledFor, et un second appel par la même ref rend le même lead", async () => {
    const { port } = await subject();
    const first = await port.addLead(lead("MSG-CONTRAT00001"));
    assert.equal(typeof first.leadRef, "string");
    assert.ok(first.leadRef.length > 0);
    assert.ok(first.scheduledFor instanceof Date);
    assert.ok(!Number.isNaN(first.scheduledFor.getTime()));
    const again = await port.addLead(lead("MSG-CONTRAT00001"));
    assert.equal(again.leadRef, first.leadRef);
    const other = await port.addLead(lead("MSG-CONTRAT00002"));
    assert.notEqual(other.leadRef, first.leadRef);
  });

  it("findLeadByRef : null pour une ref inconnue, puis scheduled, sent et stopped", async () => {
    const context = await subject();
    const { port } = context;
    assert.equal(await port.findLeadByRef("MSG-INCONNU00000"), null);
    const added = await port.addLead(lead("MSG-CONTRAT00003"));
    const scheduled = await port.findLeadByRef("MSG-CONTRAT00003");
    assert.equal(scheduled?.leadRef, added.leadRef);
    assert.equal(scheduled?.state, "scheduled");
    assert.ok(scheduled?.scheduledFor instanceof Date);
    assert.equal(
      (await port.findLeadByRef(added.leadRef))?.leadRef,
      added.leadRef
    );
    await context.setLeadState("MSG-CONTRAT00003", "sent");
    assert.equal((await port.findLeadByRef("MSG-CONTRAT00003"))?.state, "sent");
    await port.addLead(lead("MSG-CONTRAT00004"));
    await context.setLeadState("MSG-CONTRAT00004", "stopped");
    assert.equal(
      (await port.findLeadByRef("MSG-CONTRAT00004"))?.state,
      "stopped"
    );
  });

  it("addSuppression est idempotent, pour une adresse comme pour un domaine", async () => {
    const context = await subject();
    for (const entry of [
      { scope: "email", value: "oppose@exemple.test" },
      { scope: "domain", value: "clinique-exemple.test" },
    ] as const) {
      await context.port.addSuppression(entry);
      await context.port.addSuppression(entry);
      assert.equal(await context.hasSuppression(entry), true);
    }
    assert.equal(
      await context.hasSuppression({
        scope: "email",
        value: "autre@exemple.test",
      }),
      false
    );
  });

  it("listEvents rend chaque événement une fois, dans l'ordre, page après page, puis repart du dernier curseur", async () => {
    const context = await subject();
    const { port } = context;
    const start = await readAll(port, null);
    await port.addLead(lead("MSG-CONTRAT00005"));
    const types: MessageEventType[] = [];
    for (let index = 0; index < 120; index += 1) {
      const type: MessageEventType = index % 2 === 0 ? "sent" : "delivered";
      types.push(type);
      await context.emitEvent({ ref: "MSG-CONTRAT00005", type });
    }
    const read = await readAll(port, start.cursor);
    assert.deepEqual(
      read.events.map(event => event.type),
      types
    );
    assert.equal(new Set(read.events.map(event => event.id)).size, 120);
    for (const event of read.events) {
      assert.equal(event.ref, "MSG-CONTRAT00005");
      assert.ok(event.occurredAt instanceof Date);
      assert.match(event.id, SEQUENCER_EVENT_ID);
    }
    const after = await port.listEvents(read.cursor);
    assert.deepEqual(after.events, []);
    assert.equal(after.hasMore, false);
    await context.emitEvent({
      ref: "MSG-CONTRAT00005",
      type: "unsubscribed",
      email: "contrat.msg-contrat00005@exemple.test",
    });
    const next = await readAll(port, read.cursor);
    assert.deepEqual(
      next.events.map(event => [event.type, event.email]),
      [["unsubscribed", "contrat.msg-contrat00005@exemple.test"]]
    );
  });

  it("reconciliationSnapshot rend chaque lead poussé tel quel, ses envois, les campagnes et la liste d'exclusion", async () => {
    const context = await subject();
    const { port } = context;
    const pushed = lead("MSG-CONTRAT00007");
    const added = await port.addLead(pushed);
    await context.emitEvent({ ref: "MSG-CONTRAT00007", type: "sent" });
    await port.addSuppression({ scope: "domain", value: "exclu.test" });
    const snapshot = await port.reconciliationSnapshot();
    const found = snapshot.leads.find(entry => entry.leadRef === added.leadRef);
    assert.ok(found);
    // Le texte tel qu'il a été poussé : le robot en compare l'empreinte.
    assert.equal(found.ref, "MSG-CONTRAT00007");
    assert.equal(found.subject, pushed.subject);
    assert.equal(found.text, pushed.text);
    assert.equal(found.email, pushed.email);
    assert.equal(found.campaignRef, pushed.campaignRef);
    assert.equal(found.sentAt.length, 1);
    assert.ok(found.sentAt[0] instanceof Date);
    const campaign = snapshot.campaigns.find(
      entry => entry.ref === pushed.campaignRef
    );
    assert.ok(campaign);
    assert.equal(typeof campaign.openTracking, "boolean");
    assert.equal(typeof campaign.linkTracking, "boolean");
    assert.ok(
      snapshot.suppressions.some(
        entry => entry.scope === "domain" && entry.value === "exclu.test"
      )
    );
  });

  it("pauseAll met tout en pause et peut être rappelé", async () => {
    const context = await subject();
    await context.port.pauseAll();
    assert.equal(await context.isPaused(), true);
    await context.port.pauseAll();
    assert.equal(await context.isPaused(), true);
  });

  it("le webhook accepte une requête signée et récente, refuse toute autre", async () => {
    const context = await subject();
    const { webhook } = context.port;
    if (context.signWebhook === null) {
      assert.equal(webhook, null);
      return;
    }
    assert.ok(webhook);
    const now = context.now();
    const events: SequencerEvent[] = [
      {
        id: "evt-contrat-1",
        type: "replied",
        ref: "MSG-CONTRAT00006",
        occurredAt: new Date(now.getTime() - 1000),
      },
    ];
    const signed = context.signWebhook(events, now);
    assert.deepEqual(webhook.verify(signed, now), events);
    // Corps modifié, signature d'un autre corps, en-têtes absents, horodatage trop ancien ou trop loin.
    assert.equal(
      webhook.verify(
        { ...signed, body: signed.body.replace("replied", "sent") },
        now
      ),
      null
    );
    const other = context.signWebhook(
      [{ ...events[0]!, id: "evt-contrat-2" }],
      now
    );
    assert.equal(
      webhook.verify({ headers: other.headers, body: signed.body }, now),
      null
    );
    assert.equal(
      webhook.verify({ headers: new Headers(), body: signed.body }, now),
      null
    );
    const stale = context.signWebhook(
      events,
      new Date(now.getTime() - 6 * 60_000)
    );
    assert.equal(webhook.verify(stale, now), null);
    const future = context.signWebhook(
      events,
      new Date(now.getTime() + 6 * 60_000)
    );
    assert.equal(webhook.verify(future, now), null);
    assert.equal(webhook.verify({ ...signed, body: "pas du json" }, now), null);
    // Un identifiant hors de la forme du port (espace, caractère non ASCII) :
    // refusé, ou ramené à cette forme ; jamais rendu tel quel.
    for (const id of ["evt contrat 7", "évt-contrat-8"]) {
      const odd = webhook.verify(
        context.signWebhook([{ ...events[0]!, id }], now),
        now
      );
      assert.ok(
        odd === null || odd.every(event => SEQUENCER_EVENT_ID.test(event.id)),
        id
      );
    }
  });
}
