import { describe, expect, it } from "vitest";
import { runSequencerContract } from "../testing/sequencerContract";
import { useNoNetwork } from "../testing/noNetwork";
import { createSequencer } from ".";
import { createFakeSequencer } from "./fake";
import { createNoneSequencer } from "./none";
import { SequencerError, sequencerErrorCode } from "./port";

useNoNetwork();

/**
 * Le séquenceur factice passe la suite de contrat du port (design § 9.1,
 * § 13 point 8) : c'est elle que tout adaptateur réel devra passer avant
 * d'être retenu (OD-9).
 */
const NOW = new Date("2026-03-02T09:00:00.000Z");

describe("séquenceur factice — suite de contrat", () => {
  runSequencerContract(
    (name, run) => it(name, run),
    () => {
      const fake = createFakeSequencer({
        webhookSecret: "secret-de-webhook-de-test",
        now: () => NOW.getTime(),
      });
      return {
        port: fake,
        now: () => NOW,
        async emitEvent(event) {
          fake.emit(event);
        },
        async setLeadState(ref, state) {
          fake.setLeadState(ref, state);
        },
        async isPaused() {
          return fake.paused();
        },
        async hasSuppression(entry) {
          return fake.hasSuppression(entry);
        },
        signWebhook: (events, at) => fake.signWebhook(events, at),
      };
    }
  );
});

describe("séquenceur factice — sans secret de webhook", () => {
  runSequencerContract(
    (name, run) => it(name, run),
    () => {
      const fake = createFakeSequencer({ now: () => NOW.getTime() });
      return {
        port: fake,
        now: () => NOW,
        async emitEvent(event) {
          fake.emit(event);
        },
        async setLeadState(ref, state) {
          fake.setLeadState(ref, state);
        },
        async isPaused() {
          return fake.paused();
        },
        async hasSuppression(entry) {
          return fake.hasSuppression(entry);
        },
        signWebhook: null,
      };
    }
  );
});

describe("séquenceur factice — pannes et comptes", () => {
  it("failNext fait échouer les prochains appels avec un code, puis l'opération reprend", async () => {
    const fake = createFakeSequencer({ now: () => NOW.getTime() });
    fake.failNext("addSuppression", { code: "sequencer_timeout", times: 2 });
    const entry = { scope: "email", value: "x@exemple.test" } as const;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await fake.addSuppression(entry).catch(e => e);
      expect(error).toBeInstanceOf(SequencerError);
      expect(sequencerErrorCode(error)).toBe("sequencer_timeout");
    }
    await fake.addSuppression(entry);
    expect(fake.hasSuppression(entry)).toBe(true);
    expect(fake.calls.addSuppression).toBe(3);
    expect(fake.suppressionCount()).toBe(1);
  });

  it("un code d'erreur hors du motif devient sequencer_error ; une erreur quelconque aussi", () => {
    expect(new SequencerError("Adresse x@y.test refusée").code).toBe(
      "sequencer_error"
    );
    expect(sequencerErrorCode(new Error("boom"))).toBe("sequencer_error");
  });
});

describe("adaptateur none et choix de l'adaptateur", () => {
  it("none : rien n'est poussé ni transmis, la pause ne fait rien, pas de webhook", async () => {
    const none = createNoneSequencer();
    expect(none.adapter).toBe("none");
    expect(none.webhook).toBeNull();
    await expect(
      none.addSuppression({ scope: "email", value: "x@exemple.test" })
    ).rejects.toMatchObject({ code: "sequencer_unconfigured" });
    await expect(
      none.addLead({
        ref: "MSG-AAAAAAAAAAAA",
        email: "x@exemple.test",
        subject: "s",
        text: "t",
        language: "fr",
        campaignRef: "c",
      })
    ).rejects.toMatchObject({ code: "sequencer_unconfigured" });
    expect(await none.findLeadByRef("MSG-AAAAAAAAAAAA")).toBeNull();
    expect(await none.listEvents("12")).toEqual({
      events: [],
      cursor: "12",
      hasMore: false,
    });
    await none.pauseAll();
  });

  it("createSequencer suit ROBOT_SEQUENCER : none, fake (webhook seulement avec son secret), rien pour une valeur refusée", () => {
    const base = { apiKey: null, webhookSecret: null };
    expect(createSequencer({ ...base, adapter: "none" })?.adapter).toBe("none");
    expect(
      createSequencer({ ...base, adapter: "none", webhookSecret: "secret" })
        ?.webhook
    ).toBeNull();
    const fake = createSequencer({ ...base, adapter: "fake" });
    expect(fake?.adapter).toBe("fake");
    expect(fake?.webhook).toBeNull();
    const signed = createSequencer(
      { ...base, adapter: "fake", webhookSecret: "secret-du-poste" },
      { now: () => Date.parse("2027-03-01T09:00:00Z") }
    );
    expect(signed?.webhook).not.toBeNull();
    expect(createSequencer({ ...base, adapter: null })).toBeNull();
  });
});
