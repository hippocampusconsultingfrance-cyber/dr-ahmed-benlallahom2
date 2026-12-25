import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  MESSAGE_EVENT_TYPES,
  type MessageEventType,
  type SuppressionScope,
} from "../../../shared/prospection/constants";
import {
  SEQUENCER_EVENT_ID,
  SequencerError,
  type LeadStateName,
  type SequencerEvent,
  type SequencerLead,
  type SequencerPort,
  type SequencerWebhookRequest,
} from "./port";

/**
 * Le séquenceur factice (ROBOT_SEQUENCER=fake, refusé en production et en
 * préproduction) : tout en mémoire, pour les tests et `pnpm robot:dev`.
 * Il tient ses leads, sa liste d'exclusion, un journal d'événements relevé
 * par pages (curseur), son état de pause, et peut faire échouer les
 * prochains appels d'une opération. Son webhook, quand un secret lui est
 * donné à la construction (ROBOT_SEQUENCER_WEBHOOK_SECRET par
 * createSequencer, ou celui d'un test), est signé
 * HMAC-SHA256(secret, `<horodatage>.<corps>`) et refusé au-delà de 5
 * minutes d'écart.
 */

export const FAKE_WEBHOOK_TIMESTAMP_HEADER = "x-fake-sequencer-timestamp";
export const FAKE_WEBHOOK_SIGNATURE_HEADER = "x-fake-sequencer-signature";
/** Écart admis entre l'horodatage signé et l'horloge du robot. */
export const FAKE_WEBHOOK_TOLERANCE_MS = 5 * 60_000;
const WEBHOOK_MAX_EVENTS = 100;

export type FakeSequencerOperation =
  | "addLead"
  | "findLeadByRef"
  | "addSuppression"
  | "listEvents"
  | "pauseAll";

type FakeLead = SequencerLead & {
  leadRef: string;
  state: LeadStateName;
  scheduledFor: Date;
};

export type FakeSequencer = SequencerPort & {
  /** Les appels reçus, par opération. */
  readonly calls: Record<FakeSequencerOperation, number>;
  readonly paused: () => boolean;
  /** Les leads, par référence MSG-…. */
  readonly leads: ReadonlyMap<string, Readonly<FakeLead>>;
  /** Ce que la liste d'exclusion du séquenceur contient (`email:adresse`, `domain:domaine`). */
  hasSuppression(entry: { scope: SuppressionScope; value: string }): boolean;
  readonly suppressionCount: () => number;
  /** Ajoute un événement au journal relevé par `listEvents` ; rend l'événement. */
  emit(event: {
    ref: string;
    type: MessageEventType;
    email?: string;
    occurredAt?: Date;
    id?: string;
  }): SequencerEvent;
  setLeadState(ref: string, state: LeadStateName, scheduledFor?: Date): void;
  /** Les `times` prochains appels de l'opération échouent avec ce code. */
  failNext(
    operation: FakeSequencerOperation,
    options?: { code?: string; times?: number }
  ): void;
  /** Une requête de webhook signée comme le séquenceur factice la signe. */
  signWebhook(
    events: readonly SequencerEvent[],
    at?: Date
  ): SequencerWebhookRequest;
};

const webhookEvent = z.object({
  id: z.string().regex(SEQUENCER_EVENT_ID),
  type: z.enum(MESSAGE_EVENT_TYPES),
  ref: z.string().min(1).max(200),
  occurredAt: z.string().datetime({ offset: true }),
  email: z.string().min(3).max(320).optional(),
});
const webhookBody = z.object({
  events: z.array(webhookEvent).max(WEBHOOK_MAX_EVENTS),
});

function signature(secret: string, timestamp: string, body: string) {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

function sameText(left: string, right: string) {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createFakeSequencer(
  options: {
    webhookSecret?: string | null;
    now?: () => number;
    /** Événements par page de `listEvents`. */
    pageSize?: number;
    /** Délai d'envoi annoncé par `addLead`. */
    scheduleDelayMs?: number;
  } = {}
): FakeSequencer {
  const now = options.now ?? Date.now;
  const pageSize = options.pageSize ?? 50;
  const scheduleDelayMs = options.scheduleDelayMs ?? 30 * 60_000;
  const leads = new Map<string, FakeLead>();
  const suppressions = new Set<string>();
  const journal: SequencerEvent[] = [];
  const failures: Array<{
    operation: FakeSequencerOperation;
    code: string;
    remaining: number;
  }> = [];
  const calls: Record<FakeSequencerOperation, number> = {
    addLead: 0,
    findLeadByRef: 0,
    addSuppression: 0,
    listEvents: 0,
    pauseAll: 0,
  };
  let paused = false;
  let leadCount = 0;
  let eventCount = 0;

  const enter = (operation: FakeSequencerOperation) => {
    calls[operation] += 1;
    const failure = failures.find(entry => entry.operation === operation);
    if (!failure) return;
    failure.remaining -= 1;
    if (failure.remaining <= 0) failures.splice(failures.indexOf(failure), 1);
    throw new SequencerError(failure.code);
  };
  const leadOf = (ref: string) =>
    leads.get(ref) ?? [...leads.values()].find(lead => lead.leadRef === ref);

  const secret = options.webhookSecret ?? null;

  return {
    adapter: "fake",
    calls,
    paused: () => paused,
    leads,
    suppressionCount: () => suppressions.size,

    async addLead(lead) {
      enter("addLead");
      const known = leads.get(lead.ref);
      if (known)
        return { leadRef: known.leadRef, scheduledFor: known.scheduledFor };
      leadCount += 1;
      const created: FakeLead = {
        ...lead,
        leadRef: `fake_lead_${leadCount}`,
        state: "scheduled",
        scheduledFor: new Date(now() + scheduleDelayMs),
      };
      leads.set(lead.ref, created);
      return { leadRef: created.leadRef, scheduledFor: created.scheduledFor };
    },

    async findLeadByRef(ref) {
      enter("findLeadByRef");
      const lead = leadOf(ref);
      if (!lead) return null;
      return lead.state === "scheduled"
        ? {
            leadRef: lead.leadRef,
            state: lead.state,
            scheduledFor: lead.scheduledFor,
          }
        : { leadRef: lead.leadRef, state: lead.state };
    },

    async addSuppression({ scope, value }) {
      enter("addSuppression");
      suppressions.add(`${scope}:${value}`);
    },

    hasSuppression: ({ scope, value }) => suppressions.has(`${scope}:${value}`),

    async listEvents(cursor) {
      enter("listEvents");
      const start = cursor === null ? 0 : Number.parseInt(cursor, 10);
      const from = Number.isSafeInteger(start) && start >= 0 ? start : 0;
      const events = journal.slice(from, from + pageSize);
      const next = from + events.length;
      return {
        events,
        cursor: String(next),
        hasMore: next < journal.length,
      };
    },

    async pauseAll() {
      enter("pauseAll");
      paused = true;
    },

    emit(event) {
      eventCount += 1;
      const recorded: SequencerEvent = {
        id: event.id ?? `fake_evt_${eventCount}`,
        type: event.type,
        ref: event.ref,
        occurredAt: event.occurredAt ?? new Date(now()),
        ...(event.email === undefined ? {} : { email: event.email }),
      };
      journal.push(recorded);
      const lead = leadOf(event.ref);
      if (lead && event.type === "sent") lead.state = "sent";
      if (lead && event.type === "stopped") lead.state = "stopped";
      return recorded;
    },

    setLeadState(ref, state, scheduledFor) {
      const lead = leadOf(ref);
      if (!lead) throw new Error("fake_sequencer_unknown_lead");
      lead.state = state;
      if (scheduledFor) lead.scheduledFor = scheduledFor;
    },

    failNext(operation, failure = {}) {
      failures.push({
        operation,
        code: failure.code ?? "sequencer_unavailable",
        remaining: failure.times ?? 1,
      });
    },

    signWebhook(events, at = new Date(now())) {
      if (secret === null) throw new Error("fake_sequencer_no_webhook_secret");
      const body = JSON.stringify({
        events: events.map(event => ({
          ...event,
          occurredAt: event.occurredAt.toISOString(),
        })),
      });
      const timestamp = String(Math.floor(at.getTime() / 1000));
      return {
        headers: new Headers({
          "content-type": "application/json",
          [FAKE_WEBHOOK_TIMESTAMP_HEADER]: timestamp,
          [FAKE_WEBHOOK_SIGNATURE_HEADER]: signature(secret, timestamp, body),
        }),
        body,
      };
    },

    webhook:
      secret === null
        ? null
        : {
            verify({ headers, body }, at) {
              const timestamp = headers.get(FAKE_WEBHOOK_TIMESTAMP_HEADER);
              const signed = headers.get(FAKE_WEBHOOK_SIGNATURE_HEADER);
              if (!timestamp || !signed || !/^\d{1,12}$/.test(timestamp))
                return null;
              if (
                Math.abs(at.getTime() - Number(timestamp) * 1000) >
                FAKE_WEBHOOK_TOLERANCE_MS
              )
                return null;
              if (!sameText(signed, signature(secret, timestamp, body)))
                return null;
              let parsed: unknown;
              try {
                parsed = JSON.parse(body);
              } catch {
                return null;
              }
              const result = webhookBody.safeParse(parsed);
              if (!result.success) return null;
              return result.data.events.map(event => ({
                id: event.id,
                type: event.type,
                ref: event.ref,
                occurredAt: new Date(event.occurredAt),
                ...(event.email === undefined ? {} : { email: event.email }),
              }));
            },
          },
  };
}
