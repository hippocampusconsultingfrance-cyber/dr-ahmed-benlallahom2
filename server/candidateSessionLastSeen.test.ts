import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { candidateSessions } from "../drizzle/schema";
import { hashCandidateToken } from "./candidateAuth";
import type { InMemoryDrizzle } from "./testSupport/inMemoryDrizzle";
import { TEST_PEPPER, freshCandidateDb } from "./testSupport/candidatePortal";
import { seedVerifiedCandidate } from "./testSupport/candidateUploadApp";

process.env.CANDIDATE_AUTH_PEPPER ||= TEST_PEPPER;

// REC-5 : la « Dernière activité » d’une session de l’espace candidat suit
// l’usage de l’espace, et plus seulement l’heure de connexion. Elle est écrite
// au plus toutes les 10 minutes, pour la seule session qui sert la requête.

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("./db", () => ({ getDb: async () => state.db }));
vi.mock("./_core/notification", () => ({
  notifyOwner: vi.fn(async () => true),
}));

const { candidatePortalRouter, getCandidateSession } = await import(
  "./candidatePortalRouter"
);

const LAPTOP = "nadia-laptop-session-token-for-last-seen";
const PHONE = "nadia-phone-session-token-for-last-seen";
const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

function db() {
  return state.db as InMemoryDrizzle;
}

function caller(sessionToken: string) {
  return candidatePortalRouter.createCaller({
    user: null,
    req: {
      protocol: "https",
      headers: {
        cookie: `candidate_portal_session=${sessionToken}`,
        "x-forwarded-for": "203.0.113.60",
      },
    },
    res: { cookie: vi.fn(), clearCookie: vi.fn() },
  } as never);
}

function seedSession(candidateId: number, token: string, lastSeenAt: Date) {
  return db().seed(candidateSessions, {
    candidateId,
    tokenHash: hashCandidateToken(token, "session"),
    deviceLabel: "Chrome (Windows)",
    expiresAt: new Date(Date.now() + 3 * DAY),
    createdAt: lastSeenAt,
    lastSeenAt,
  }) as { id: number };
}

const lastSeenOf = (id: number) =>
  (
    db()
      .rows(candidateSessions)
      .find(row => row.id === id) as { lastSeenAt: Date }
  ).lastSeenAt;

let nadia: { id: number };

beforeEach(() => {
  state.db = freshCandidateDb();
  nadia = seedVerifiedCandidate(db(), {
    email: "nadia@example.test",
    sessionToken: "nadia-first-session-token-for-last-seen",
  }) as { id: number };
  // That first session was opened two days ago and not used since.
  for (const row of db().rows(candidateSessions))
    row.lastSeenAt = new Date(Date.now() - 2 * DAY);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("REC-5 — dernière activité d’une session candidate", () => {
  it("avance la date d’une session utilisée quatre jours après la connexion, et elle seule, puis la liste en tête", async () => {
    const signedInAt = new Date(Date.now() - 4 * DAY);
    const phoneSeenAt = new Date(Date.now() - DAY);
    const laptop = seedSession(nadia.id, LAPTOP, signedInAt);
    const phone = seedSession(nadia.id, PHONE, phoneSeenAt);

    const before = Date.now();
    const sessions = await caller(LAPTOP).sessions();

    expect(lastSeenOf(laptop.id).getTime()).toBeGreaterThanOrEqual(before);
    // The other device was not used: its date stays where it was.
    expect(lastSeenOf(phone.id).getTime()).toBe(phoneSeenAt.getTime());
    // Listed by last activity, the session in use comes before the phone seen yesterday.
    expect(sessions.map(session => session.id)).toEqual([
      laptop.id,
      phone.id,
      expect.any(Number),
    ]);
    expect(sessions[0]).toMatchObject({ id: laptop.id, current: true });
    expect(new Date(sessions[0]!.lastSeenAt).getTime()).toBeGreaterThanOrEqual(
      before
    );
    expect(new Date(sessions[0]!.createdAt).getTime()).toBe(
      signedInAt.getTime()
    );
  });

  it("n’écrit pas la date plus d’une fois toutes les 10 minutes", async () => {
    const recently = new Date(Date.now() - 9 * MINUTE);
    const laptop = seedSession(nadia.id, LAPTOP, recently);
    const update = vi.spyOn(db(), "update");

    await caller(LAPTOP).me();
    await caller(LAPTOP).documents();

    expect(update).not.toHaveBeenCalled();
    expect(lastSeenOf(laptop.id).getTime()).toBe(recently.getTime());

    const longAgo = new Date(Date.now() - 11 * MINUTE);
    const phone = seedSession(nadia.id, PHONE, longAgo);
    await caller(PHONE).me();
    await caller(PHONE).me();

    expect(update).toHaveBeenCalledTimes(1);
    expect(lastSeenOf(phone.id).getTime()).toBeGreaterThan(longAgo.getTime());
  });

  it("garde la session valable quand la date ne peut pas être écrite", async () => {
    const yesterday = new Date(Date.now() - DAY);
    const laptop = seedSession(nadia.id, LAPTOP, yesterday);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.spyOn(db(), "update").mockImplementation(() => {
      throw new Error("database unavailable");
    });

    await expect(
      getCandidateSession({
        headers: { cookie: `candidate_portal_session=${LAPTOP}` },
      })
    ).resolves.toMatchObject({ id: nadia.id });
    expect(lastSeenOf(laptop.id).getTime()).toBe(yesterday.getTime());
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("ne touche ni une session révoquée ni une session expirée", async () => {
    const longAgo = new Date(Date.now() - 2 * DAY);
    const revoked = db().seed(candidateSessions, {
      candidateId: nadia.id,
      tokenHash: hashCandidateToken(LAPTOP, "session"),
      expiresAt: new Date(Date.now() + DAY),
      revokedAt: new Date(Date.now() - DAY),
      lastSeenAt: longAgo,
    }) as { id: number };
    const expired = db().seed(candidateSessions, {
      candidateId: nadia.id,
      tokenHash: hashCandidateToken(PHONE, "session"),
      expiresAt: new Date(Date.now() - MINUTE),
      lastSeenAt: longAgo,
    }) as { id: number };

    await expect(caller(LAPTOP).me()).resolves.toBeNull();
    await expect(caller(PHONE).me()).resolves.toBeNull();

    expect(lastSeenOf(revoked.id).getTime()).toBe(longAgo.getTime());
    expect(lastSeenOf(expired.id).getTime()).toBe(longAgo.getTime());
  });
});
