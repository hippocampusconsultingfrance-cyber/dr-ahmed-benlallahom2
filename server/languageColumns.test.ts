import { eq, sql } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const neonDriver = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@neondatabase/serverless", async importOriginal => ({
  ...(await importOriginal<typeof import("@neondatabase/serverless")>()),
  neon: vi.fn(() => neonDriver.client),
}));

import { neon } from "@neondatabase/serverless";
import {
  appointments,
  availabilitySlots,
  candidateAccounts,
  clientBriefCandidates,
  clientBriefs,
  cvApplications,
  cvCandidateCertifications,
  users,
} from "../drizzle/schema";
import {
  getDb,
  LANGUAGE_COLUMNS_MAX_RETRY_DELAY_MS,
  LANGUAGE_COLUMNS_RETRY_DELAY_MS,
  resetDbForTests,
} from "./db";
import {
  ensureLanguageColumns,
  LANGUAGE_COLUMN_DDL,
  LANGUAGE_COLUMN_TABLES,
  MISSION_COLUMN_DDL,
  MISSION_COLUMNS,
  resetLanguageColumnsMemo,
  RUNTIME_COLUMNS,
} from "./languageColumns";

// EN-01 / EN-02 — colonne « language » ajoutée à l’exécution tant que la
// migration 0002 n’est pas appliquée, une seule fois par instance, sans faire
// attendre les requêtes qui ne lisent ni n’écrivent cette colonne.

const dialect = new PgDialect();
const textOf = (query: Parameters<PgDialect["sqlToQuery"]>[0]) =>
  dialect.sqlToQuery(query).sql;
const alteredTable = (text: string) =>
  /ALTER TABLE "([a-z_]+)"/.exec(text)?.[1];
const isCheck = (text: string) => text.includes("to_regclass");

/** Database double: `missing` lists the tables still without the column; ALTER adds it. */
function fakeDatabase(options: {
  missing: string[];
  alterFailures?: Record<string, unknown>;
}) {
  const missing = new Set(options.missing);
  const executed: string[] = [];
  const db = {
    execute: vi.fn(async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
      const text = textOf(query);
      executed.push(text);
      const table = alteredTable(text);
      if (table) {
        const failure = options.alterFailures?.[table];
        if (failure) {
          if ((failure as { addsColumn?: boolean }).addsColumn)
            missing.delete(table);
          throw (failure as { error: unknown }).error;
        }
        missing.delete(table);
        return { rows: [] };
      }
      return { rows: [...missing].map(name => ({ name })) };
    }),
  };
  return { db, executed, missing };
}

type Reply = { rows: unknown[] };
type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
};

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/**
 * Neon HTTP double behind the real Drizzle driver. Like a NeonQueryPromise, a
 * query is sent (recorded in `sent`) only when awaited; `transaction` receives
 * the queries built by `db.batch`. A query naming the column of a table
 * without it fails as PostgreSQL would (42703); `alter` can hold or fail the
 * ALTER of a table.
 */
function neonDatabase(
  options: { missing?: string[]; alter?: (table: string) => Promise<void> } = {}
) {
  const missing = new Set(options.missing ?? []);
  const sent: string[] = [];
  const answer = async (text: string): Promise<Reply> => {
    if (isCheck(text)) return { rows: [...missing].map(name => ({ name })) };
    const altered = alteredTable(text);
    if (altered) {
      await options.alter?.(altered);
      missing.delete(altered);
      return { rows: [] };
    }
    const named = RUNTIME_COLUMNS.find(
      ({ table, column }) =>
        new RegExp(`\\b${table}\\b`).test(text) &&
        new RegExp(`\\b${column}\\b`).test(text) &&
        missing.has(table)
    );
    if (named)
      throw Object.assign(
        new Error(
          `column "${named.column}" of relation "${named.table}" does not exist`
        ),
        { code: "42703" }
      );
    return { rows: [] };
  };
  const send = (text: string) => {
    sent.push(text);
    return answer(text);
  };
  neonDriver.client = {
    query: vi.fn((text: string) => ({
      text,
      then: (
        onFulfilled?: (value: Reply) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) => send(text).then(onFulfilled, onRejected),
    })),
    transaction: vi.fn((queries: Array<{ text: string }>) =>
      Promise.all(queries.map(query => send(query.text)))
    ),
  };
  return { sent, missing };
}

const lockTimeout = Object.assign(
  new Error("canceling statement due to lock timeout"),
  { code: "55P03" }
);
const notOwner = Object.assign(
  new Error("must be owner of table appointments"),
  { code: "42501" }
);

/** Label, error name and SQLSTATE of each failed check console.error logged (logError's JSON lines). */
const checkFailures = (error: { mock: { calls: unknown[][] } }) =>
  error.mock.calls.map(([line]) => {
    const { label, name, code } = JSON.parse(String(line)) as Record<
      string,
      string | undefined
    >;
    return [label, name, code ?? ""];
  });
const CHECK_FAILED = "[Database] Language columns check failed";

beforeEach(() => {
  vi.clearAllMocks();
  resetLanguageColumnsMemo();
  resetDbForTests();
  vi.stubEnv("DATABASE_URL", "postgresql://user:pass@db.example.test/app");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("colonnes de langue créées à l’exécution", () => {
  it("reprend exactement la déclaration Drizzle : varchar(10), 'fr' par défaut, non nulle", () => {
    for (const table of [appointments, cvApplications, candidateAccounts]) {
      const config = getTableConfig(table);
      const column = config.columns.find(item => item.name === "language")!;
      expect(column.getSQLType(), config.name).toBe("varchar(10)");
      expect(column.default).toBe("fr");
      expect(column.notNull).toBe(true);
      expect(LANGUAGE_COLUMN_TABLES).toContain(config.name);
    }
    for (const statement of LANGUAGE_COLUMN_DDL) {
      expect(textOf(statement)).toMatch(
        /^ALTER TABLE "[a-z_]+" ADD COLUMN IF NOT EXISTS "language" varchar\(10\) DEFAULT 'fr' NOT NULL$/
      );
    }
  });

  it("n’envoie aucune DDL quand les colonnes existent (0002 appliquée, rôle sans droit de modification)", async () => {
    const { db, executed } = fakeDatabase({ missing: [] });
    await ensureLanguageColumns(db);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain("to_regclass");
    expect(executed[0]).toContain("pg_attribute");
  });

  it("ajoute seulement les colonnes manquantes, une seule fois par instance, avec une attente du verrou bornée à 2 s", async () => {
    const { db, executed } = fakeDatabase({
      missing: ["appointments", "cv_applications"],
    });
    await ensureLanguageColumns(db);
    await ensureLanguageColumns(db);
    const alters = executed.filter(text => alteredTable(text));
    // neon-http has no interactive transaction: SET LOCAL and the ALTER share one DO block.
    expect(alters).toEqual([
      `DO $$ BEGIN SET LOCAL lock_timeout = '2s'; ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "language" varchar(10) DEFAULT 'fr' NOT NULL; END $$`,
      `DO $$ BEGIN SET LOCAL lock_timeout = '2s'; ALTER TABLE "cv_applications" ADD COLUMN IF NOT EXISTS "language" varchar(10) DEFAULT 'fr' NOT NULL; END $$`,
    ]);
    expect(executed.filter(isCheck)).toHaveLength(1);
  });

  it("considère un ajout concurrent par une autre instance comme réussi, et propage les autres erreurs", async () => {
    const concurrent = {
      error: Object.assign(new Error("Failed query"), {
        cause: { code: "42701" },
      }),
      addsColumn: true,
    };
    await expect(
      ensureLanguageColumns(
        fakeDatabase({
          missing: ["candidate_accounts"],
          alterFailures: { candidate_accounts: concurrent },
        }).db
      )
    ).resolves.toBeUndefined();

    for (const error of [notOwner, lockTimeout]) {
      resetLanguageColumnsMemo();
      const failing = fakeDatabase({
        missing: ["appointments"],
        alterFailures: { appointments: { error } },
      });
      await expect(ensureLanguageColumns(failing.db)).rejects.toBe(error);
      // A failure is not memoised: the next call checks again.
      await expect(ensureLanguageColumns(failing.db)).rejects.toBe(error);
      expect(failing.executed.filter(isCheck)).toHaveLength(2);
    }
  });

  it("ajoute les colonnes des autres tables quand le verrou d’une seule est pris, puis relance le verrou non obtenu, sinon la première erreur", async () => {
    const alterFailures = {
      appointments: { error: lockTimeout },
      candidate_accounts: { error: notOwner },
    };
    const { db, executed, missing } = fakeDatabase({
      missing: [...LANGUAGE_COLUMN_TABLES],
      alterFailures,
    });
    await expect(ensureLanguageColumns(db)).rejects.toBe(lockTimeout);
    expect(executed.map(alteredTable).filter(Boolean)).toEqual([
      "appointments",
      "candidate_accounts",
      "cv_applications",
    ]);
    expect([...missing]).toEqual(["appointments", "candidate_accounts"]);

    // The lock of a later table comes first: the delay before the next attempt depends on it.
    resetLanguageColumnsMemo();
    const network = new TypeError("fetch failed");
    const later = fakeDatabase({
      missing: [...LANGUAGE_COLUMN_TABLES],
      alterFailures: {
        appointments: { error: notOwner },
        cv_applications: { error: lockTimeout },
      },
    });
    await expect(ensureLanguageColumns(later.db)).rejects.toBe(lockTimeout);
    resetLanguageColumnsMemo();
    const withoutLock = fakeDatabase({
      missing: [...LANGUAGE_COLUMN_TABLES],
      alterFailures: {
        candidate_accounts: { error: network },
        cv_applications: { error: notOwner },
      },
    });
    await expect(ensureLanguageColumns(withoutLock.db)).rejects.toBe(network);
  });
});

describe("getDb() : seules les requêtes sur ces tables attendent les colonnes", () => {
  it("colonnes présentes : aucune DDL, une seule lecture du catalogue, et seulement à la première requête sur ces tables", async () => {
    const { sent } = neonDatabase();
    const db = (await getDb())!;
    await db.select().from(availabilitySlots);
    await db.execute(sql`select 1`);
    // Booked slots (availability.getBookedSlots) read appointment_date only.
    await db
      .select({ appointmentDate: appointments.appointmentDate })
      .from(appointments);
    await db.delete(cvApplications).where(eq(cvApplications.id, 1));
    expect(sent.filter(isCheck)).toHaveLength(0);

    await db.select().from(appointments);
    await db
      .select()
      .from(candidateAccounts)
      .where(eq(candidateAccounts.id, 1));
    await db
      .update(cvApplications)
      .set({ language: "en" })
      .where(eq(cvApplications.id, 1));
    expect(sent.filter(isCheck)).toHaveLength(1);
    expect(sent.filter(text => alteredTable(text))).toEqual([]);
    expect(sent.filter(text => text.includes('"appointments"'))).toHaveLength(
      2
    );
  });

  it("colonnes absentes : un seul ALTER par table pour des requêtes simultanées, envoyées après lui", async () => {
    const { sent, missing } = neonDatabase({
      missing: [...LANGUAGE_COLUMN_TABLES],
    });
    const db = (await getDb())!;
    await expect(
      Promise.all([
        db.select().from(appointments),
        db
          .select()
          .from(appointments)
          .where(eq(appointments.trackingId, "APT1")),
        db.select().from(cvApplications),
        db
          .update(candidateAccounts)
          .set({ language: "en" })
          .where(eq(candidateAccounts.id, 1)),
        db.execute(
          sql`INSERT INTO cv_applications (tracking_id, language) VALUES (${"CV1"}, ${"en"})`
        ),
        db.batch([
          db
            .update(cvApplications)
            .set({ language: "zh" })
            .where(eq(cvApplications.id, 2)),
          db.select().from(users),
        ]),
      ])
    ).resolves.toHaveLength(6);

    expect(missing.size).toBe(0);
    expect(sent.filter(isCheck)).toHaveLength(1);
    const alters = sent
      .map((text, index) => [alteredTable(text), index] as const)
      .filter(([table]) => table);
    expect(alters.map(([table]) => table)).toEqual([
      "appointments",
      "candidate_accounts",
      "cv_applications",
    ]);
    const lastAlter = alters.at(-1)![1];
    sent.forEach((text, index) => {
      if (!isCheck(text) && !alteredTable(text) && !text.includes('"users"'))
        expect(index, text).toBeGreaterThan(lastAlter);
    });
  });

  it("verrou indisponible : pas de blocage global, les requêtes sur ces tables repartent après l’échec, journalisé une fois", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const lockWait = deferred();
    let lock: "held" | "timeout" | "free" = "held";
    const alter = () =>
      lock === "held"
        ? lockWait.promise
        : lock === "timeout"
          ? Promise.reject(lockTimeout)
          : Promise.resolve();
    const { sent } = neonDatabase({ missing: ["appointments"], alter });
    const db = (await getDb())!;

    // Two bookings wait for the ALTER, which waits for the lock held by a long query.
    const first = db.select().from(appointments);
    const second = db.select().from(appointments).where(eq(appointments.id, 2));
    const settled = Promise.allSettled([first, second]);
    await vi.waitFor(() =>
      expect(sent.some(text => alteredTable(text))).toBe(true)
    );

    // Meanwhile the rest of the site answers: availability, health check, users.
    await expect(db.select().from(availabilitySlots)).resolves.toEqual([]);
    await expect(db.execute(sql`select 1`)).resolves.toEqual({ rows: [] });
    await expect(db.select().from(users)).resolves.toEqual([]);
    expect(
      sent.filter(
        text => text.includes('"appointments"') && !alteredTable(text)
      )
    ).toHaveLength(0);

    // PostgreSQL gives up after lock_timeout (55P03): the bookings are sent at once,
    // without the column (the owner applies 0002), and nothing stays stuck.
    lockWait.reject(lockTimeout);
    const columnMissing = {
      status: "rejected",
      reason: { cause: { code: "42703" } },
    };
    expect(await settled).toMatchObject([columnMissing, columnMissing]);
    expect(checkFailures(error)).toEqual([[CHECK_FAILED, "Error", "55P03"]]);

    // Within the delay, no new check or ALTER: the queries go straight through.
    await expect(db.select().from(appointments)).rejects.toThrow();
    expect(sent.filter(isCheck)).toHaveLength(1);
    expect(sent.filter(text => alteredTable(text))).toHaveLength(1);

    // After the delay, the next query on the table checks again. A second
    // timeout is not logged again (and spaces the attempts out to a minute);
    // once the lock is free the column is added.
    lock = "timeout";
    vi.setSystemTime(Date.now() + LANGUAGE_COLUMNS_RETRY_DELAY_MS);
    await expect(db.select().from(appointments)).rejects.toThrow();
    lock = "free";
    vi.setSystemTime(Date.now() + LANGUAGE_COLUMNS_MAX_RETRY_DELAY_MS);
    await expect(db.select().from(appointments)).resolves.toEqual([]);
    expect(sent.filter(isCheck)).toHaveLength(3);
    expect(sent.filter(text => alteredTable(text))).toHaveLength(3);
    expect(error).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "[Database] Language columns check succeeded after a failure"
    );
  });

  it("verrou pris sur appointments seulement : la candidature et le compte candidat fonctionnent, la grille des créneaux aussi", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let appointmentsLock: "held" | "free" = "held";
    const alter = (table: string) =>
      table === "appointments" && appointmentsLock === "held"
        ? Promise.reject(lockTimeout)
        : Promise.resolve();
    const { sent, missing } = neonDatabase({
      missing: [...LANGUAGE_COLUMN_TABLES],
      alter,
    });
    const db = (await getDb())!;

    // A long query holds appointments while a candidate applies: the ALTER of
    // appointments gives up (55P03), the other two tables still get the column.
    await expect(
      db.execute(
        sql`INSERT INTO cv_applications (tracking_id, language) VALUES (${"CV1"}, ${"en"})`
      )
    ).resolves.toEqual({ rows: [] });
    await expect(
      db.select().from(candidateAccounts).where(eq(candidateAccounts.id, 1))
    ).resolves.toEqual([]);
    expect(sent.map(alteredTable).filter(Boolean)).toEqual([
      "appointments",
      "candidate_accounts",
      "cv_applications",
    ]);
    expect([...missing]).toEqual(["appointments"]);

    // Until the next attempt, bookings fail at once; the slot grid does not need the column.
    await expect(db.select().from(appointments)).rejects.toThrow();
    await expect(
      db
        .select({ appointmentDate: appointments.appointmentDate })
        .from(appointments)
    ).resolves.toEqual([]);

    // The next attempt alters appointments only.
    appointmentsLock = "free";
    vi.setSystemTime(Date.now() + LANGUAGE_COLUMNS_RETRY_DELAY_MS);
    await expect(db.select().from(appointments)).resolves.toEqual([]);
    expect(sent.map(alteredTable).filter(Boolean)).toEqual([
      "appointments",
      "candidate_accounts",
      "cv_applications",
      "appointments",
    ]);
    expect(missing.size).toBe(0);
  });

  it("verrou libéré : la requête suivante, quelques secondes après l’échec, ajoute la colonne au lieu d’échouer une minute", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let lock: "held" | "free" = "held";
    const { sent, missing } = neonDatabase({
      missing: ["appointments"],
      alter: () =>
        lock === "held" ? Promise.reject(lockTimeout) : Promise.resolve(),
    });
    const db = (await getDb())!;

    // A long admin query holds appointments: the booking fails (42703), the
    // webhook and the reminder cron arriving just after fail at once too.
    await expect(db.select().from(appointments)).rejects.toThrow();
    lock = "free";
    vi.setSystemTime(Date.now() + 4_000);
    await expect(
      db.select().from(appointments).where(eq(appointments.id, 2))
    ).rejects.toThrow();
    expect(sent.filter(text => alteredTable(text))).toHaveLength(1);

    // Five seconds after the failure, the next booking adds the column (still
    // with the 2 s bound on the lock wait) and goes through.
    vi.setSystemTime(Date.now() + 1_000);
    await expect(db.select().from(appointments)).resolves.toEqual([]);
    await expect(
      db.insert(appointments).values({
        trackingId: "APT2",
        customerName: "John Smith",
        customerEmail: "john@example.test",
        customerPhone: "+971500000000",
        requestDetails: "-",
        appointmentDate: new Date("2026-11-05T20:00:00Z"),
        basePrice: "100",
        finalPrice: "100",
        language: "en",
      })
    ).resolves.toBeDefined();
    const alters = sent.filter(text => alteredTable(text));
    expect(alters).toHaveLength(2);
    expect(alters[1]).toContain("SET LOCAL lock_timeout = '2s'");
    expect(missing.size).toBe(0);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("verrou durable : un nouvel essai 5 s après le premier échec, puis une minute après chaque essai qui attend encore le verrou", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const start = Date.now();
    let lockReleasedAt = Infinity;
    // Like PostgreSQL, the queued ALTER waits lock_timeout (2 s) before giving up;
    // meanwhile it holds back the readers of the table (getBookedSlots).
    const readersHeldBack: number[] = [];
    const alter = async () => {
      readersHeldBack.push(Date.now() - start);
      if (Date.now() >= lockReleasedAt) return;
      vi.setSystemTime(Date.now() + 2_000);
      throw lockTimeout;
    };
    const { missing } = neonDatabase({ missing: ["appointments"], alter });
    const db = (await getDb())!;

    // Two bookings share the first check: its failure counts once.
    expect(
      await Promise.allSettled([
        db.select().from(appointments),
        db.select().from(appointments).where(eq(appointments.id, 2)),
      ])
    ).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    expect(readersHeldBack).toHaveLength(1);

    // A long admin query holds appointments for 100 s, a booking comes every second.
    while (Date.now() - start < 100_000) {
      vi.setSystemTime(Date.now() + 1_000);
      await expect(db.select().from(appointments)).rejects.toThrow();
    }
    // Attempts at 0 s, 5 s after the first failure, then a minute after each
    // failure: the readers are held back 3 times in 100 s (2 s each), not 5.
    expect(readersHeldBack).toEqual([0, 7_000, 69_000]);

    // Once the lock is released, the next attempt (within a minute) adds the column.
    lockReleasedAt = Date.now();
    while (missing.size > 0) {
      vi.setSystemTime(Date.now() + 1_000);
      await db
        .select()
        .from(appointments)
        .catch(() => undefined);
    }
    expect(readersHeldBack).toEqual([0, 7_000, 69_000, 131_000]);
    await expect(db.select().from(appointments)).resolves.toEqual([]);
  });

  it("échecs sans attente du verrou (réseau, droits) : le délai double de 5 s à une minute, mais passe à une minute dès qu’un nouvel essai attend le verrou", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const network = new TypeError("fetch failed");
    const scenarios: Array<{ failures: unknown[]; delays: number[] }> = [
      // Network, then 42501 (role not owner)…: none waits for the lock.
      {
        failures: [network, notOwner, network, notOwner, network, notOwner],
        delays: [5_000, 10_000, 20_000, 40_000, 60_000],
      },
      // A retry waiting for the lock (55P03): a minute, and the failures after it keep a minute.
      {
        failures: [network, lockTimeout, network, notOwner],
        delays: [5_000, 60_000, 60_000],
      },
    ];
    for (const { failures, delays } of scenarios) {
      resetLanguageColumnsMemo();
      resetDbForTests();
      const { sent } = neonDatabase({
        missing: ["appointments"],
        alter: () =>
          failures.length > 0
            ? Promise.reject(failures.shift())
            : Promise.resolve(),
      });
      const db = (await getDb())!;
      const alters = () => sent.filter(text => alteredTable(text)).length;

      await expect(db.select().from(appointments)).rejects.toThrow();
      for (const delay of delays) {
        const before = alters();
        vi.setSystemTime(Date.now() + delay - 1);
        await expect(db.select().from(appointments)).rejects.toThrow();
        expect(alters(), `${delay - 1} ms`).toBe(before);
        vi.setSystemTime(Date.now() + 1);
        await expect(db.select().from(appointments)).rejects.toThrow();
        expect(alters(), `${delay} ms`).toBe(before + 1);
      }
      expect(failures).toEqual([]);
      vi.setSystemTime(Date.now() + LANGUAGE_COLUMNS_MAX_RETRY_DELAY_MS);
      await expect(db.select().from(appointments)).resolves.toEqual([]);
    }
  });

  it("une table sans droit et une autre qui attend le verrou au même essai : une minute entre les essais, comme pour un verrou seul", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const start = Date.now();
    // appointments, checked first, does not belong to the role (42501); a long
    // query holds cv_applications, whose readers wait behind each queued ALTER.
    const readersHeldBack: number[] = [];
    const alter = async (table: string) => {
      if (table === "appointments") throw notOwner;
      readersHeldBack.push(Date.now() - start);
      throw lockTimeout;
    };
    neonDatabase({ missing: ["appointments", "cv_applications"], alter });
    const db = (await getDb())!;

    // A candidate applies every second for 100 s.
    for (let elapsed = 0; elapsed <= 100_000; elapsed += 1_000) {
      vi.setSystemTime(start + elapsed);
      await expect(db.select().from(cvApplications)).rejects.toThrow();
    }
    // 0 s, 5 s after the first failure, then a minute: not 0, 5, 15, 35 and 75 s.
    expect(readersHeldBack).toEqual([0, 5_000, 65_000]);
  });

  it("des échecs de types alternés, à chaque nouvel essai, ne sont journalisés qu’une fois chacun", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const network = new TypeError("fetch failed");
    const failures: unknown[] = [
      lockTimeout,
      network,
      lockTimeout,
      network,
      lockTimeout,
      network,
    ];
    const { sent } = neonDatabase({
      missing: ["appointments"],
      alter: () =>
        failures.length > 0
          ? Promise.reject(failures.shift())
          : Promise.resolve(),
    });
    const db = (await getDb())!;

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(db.select().from(appointments)).rejects.toThrow();
      vi.setSystemTime(Date.now() + LANGUAGE_COLUMNS_MAX_RETRY_DELAY_MS);
    }
    expect(sent.filter(text => alteredTable(text))).toHaveLength(6);
    expect(checkFailures(error)).toEqual([
      [CHECK_FAILED, "Error", "55P03"],
      [CHECK_FAILED, "Error", ""],
    ]);

    // Back to normal: logged once.
    await expect(db.select().from(appointments)).resolves.toEqual([]);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "[Database] Language columns check succeeded after a failure"
    );
  });

  it("journalise chaque nouveau type d’échec, pas sa répétition, puis le retour à la normale", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-25T10:00:00Z"),
      toFake: ["Date"],
    });
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const network = new TypeError("fetch failed");
    const failures: unknown[] = [network, notOwner, notOwner];
    neonDatabase({
      missing: ["appointments"],
      alter: () =>
        failures.length > 0
          ? Promise.reject(failures.shift())
          : Promise.resolve(),
    });
    const db = (await getDb())!;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(db.select().from(appointments)).rejects.toThrow();
      vi.setSystemTime(Date.now() + LANGUAGE_COLUMNS_MAX_RETRY_DELAY_MS);
    }
    // The owner sees the 42501 (role not owner) even though a network error came
    // first (Drizzle wraps both in an Error; only the SQLSTATE tells them apart).
    expect(checkFailures(error)).toEqual([
      [CHECK_FAILED, "Error", ""],
      [CHECK_FAILED, "Error", "42501"],
    ]);
    expect(log).not.toHaveBeenCalled();

    await expect(db.select().from(appointments)).resolves.toEqual([]);
    await expect(db.select().from(appointments)).resolves.toEqual([]);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "[Database] Language columns check succeeded after a failure"
    );
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("ne fait rien sans base configurée", async () => {
    vi.stubEnv("DATABASE_URL", "");
    neonDatabase();
    await expect(getDb()).resolves.toBeNull();
  });

  it("chaîne de connexion invalide : pas de base, et ni la chaîne ni son mot de passe au journal (EXPL-11)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv(
      "DATABASE_URL",
      "postgresql://app_user:synthetic-db-password@db host.example.test/app"
    );
    await expect(getDb()).resolves.toBeNull();
    // Refused before the client: neon() 1.2 would take it and refuse it at the first query, repeating it.
    expect(neon).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const [line] = warn.mock.calls[0] as [string];
    expect(JSON.parse(line)).toEqual({
      label: "[Database] Failed to connect",
      name: "Error",
      message:
        "Database connection string provided to `neon()` is not a valid URL.",
    });
    expect(line).not.toMatch(/synthetic-db-password|app_user|example\.test/);
  });

  it("chaîne de connexion sans base, sans utilisateur, ou que seul neon() 1.1 refusait : pas de base non plus, rien d’elle au journal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [connectionString, message] of [
      [
        // neon() 1.1 took it; 1.2 refuses it at the first query.
        "postgresql://app_user:synthetic-db-password@db.example.test",
        "Database connection string for `neon()` must be a postgresql: or postgres: URL with a user, a host and a database.",
      ],
      [
        "postgresql://db.example.test/app?password=synthetic-db-password",
        "Database connection string for `neon()` must be a postgresql: or postgres: URL with a user, a host and a database.",
      ],
      [
        // neon() 1.1 refused it when created; 1.2 would send it.
        "postgresql://app_user:synthetic-db%zzpassword@db.example.test/app",
        "Database connection string provided to `neon()` is not a valid URL.",
      ],
    ] as const) {
      resetDbForTests();
      warn.mockClear();
      vi.stubEnv("DATABASE_URL", connectionString);
      await expect(getDb()).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      const [line] = warn.mock.calls[0] as [string];
      expect(JSON.parse(line)).toEqual({
        label: "[Database] Failed to connect",
        name: "Error",
        message,
      });
      expect(line).not.toMatch(/synthetic-db|app_user|example\.test/);
    }
    expect(neon).not.toHaveBeenCalled();
  });

  it("donne à neon() la chaîne de la production telle quelle", async () => {
    const connectionString =
      "postgresql://neondb_owner:synthetic-db-password@ep-cool-name-a1b2c3d4-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require";
    vi.stubEnv("DATABASE_URL", connectionString);
    neonDatabase();
    await expect(getDb()).resolves.not.toBeNull();
    expect(neon).toHaveBeenCalledExactlyOnceWith(connectionString);
  });
});

// IA-02 / RGPD-03 — confirmed_at et candidate_consent_at (0003) suivent le même
// chemin que « language » : un déploiement avant la migration ne casse ni la
// shortlist d’une mission ni les certifications, et ne retient rien d’autre.
describe("colonnes des missions (0003) créées à l’exécution", () => {
  it("reprennent exactement la déclaration Drizzle : timestamp nullable, sans valeur par défaut", () => {
    for (const [table, name] of [
      [cvCandidateCertifications, "confirmed_at"],
      [clientBriefCandidates, "candidate_consent_at"],
    ] as const) {
      const config = getTableConfig(table);
      const column = config.columns.find(item => item.name === name)!;
      expect(column.getSQLType(), config.name).toBe("timestamp");
      expect(column.notNull).toBe(false);
      expect(column.hasDefault).toBe(false);
      expect(MISSION_COLUMNS).toContainEqual({
        table: config.name,
        column: name,
        definition: "timestamp",
      });
    }
    expect(MISSION_COLUMN_DDL.map(textOf)).toEqual([
      `ALTER TABLE "cv_candidate_certifications" ADD COLUMN IF NOT EXISTS "confirmed_at" timestamp`,
      `ALTER TABLE "client_brief_candidates" ADD COLUMN IF NOT EXISTS "candidate_consent_at" timestamp`,
    ]);
    // The check answers with table names: one runtime column per table at most.
    expect(new Set(RUNTIME_COLUMNS.map(({ table }) => table)).size).toBe(
      RUNTIME_COLUMNS.length
    );
  });

  it("vérifie chaque table avec sa propre colonne, en une seule lecture du catalogue", async () => {
    const { db, executed } = fakeDatabase({
      missing: ["client_brief_candidates"],
    });
    await ensureLanguageColumns(db);
    expect(executed.filter(isCheck)).toHaveLength(1);
    const check = dialect.sqlToQuery(db.execute.mock.calls[0]![0]);
    expect(check.sql).toContain("unnest(ARRAY[");
    expect(check.sql).toContain("attname = attribute");
    expect(check.params).toEqual([
      ...RUNTIME_COLUMNS.map(({ table }) => table),
      ...RUNTIME_COLUMNS.map(({ column }) => column),
    ]);
    expect(executed.filter(text => alteredTable(text))).toEqual([
      `DO $$ BEGIN SET LOCAL lock_timeout = '2s'; ALTER TABLE "client_brief_candidates" ADD COLUMN IF NOT EXISTS "candidate_consent_at" timestamp; END $$`,
    ]);
  });

  it("colonnes absentes : la shortlist et les certifications attendent l’ALTER, le reste du site part aussitôt", async () => {
    const { sent, missing } = neonDatabase({
      missing: ["cv_candidate_certifications", "client_brief_candidates"],
    });
    const db = (await getDb())!;

    // Neither the missions list, nor erasing a certification, nor the slot grid names those columns.
    await db.select().from(clientBriefs);
    await db
      .delete(cvCandidateCertifications)
      .where(eq(cvCandidateCertifications.applicationId, 1));
    await db
      .select({ applicationId: clientBriefCandidates.applicationId })
      .from(clientBriefCandidates);
    await db
      .select({ appointmentDate: appointments.appointmentDate })
      .from(appointments);
    expect(sent.filter(isCheck)).toEqual([]);

    await expect(
      Promise.all([
        db
          .select()
          .from(clientBriefCandidates)
          .where(eq(clientBriefCandidates.briefId, 1)),
        db
          .update(cvCandidateCertifications)
          .set({ confirmedAt: new Date("2026-10-26T10:00:00Z") })
          .where(eq(cvCandidateCertifications.id, 1)),
        db.insert(cvCandidateCertifications).values({
          applicationId: 1,
          name: "BLS",
          source: "declared",
          confirmedAt: new Date("2026-10-26T10:00:00Z"),
        }),
      ])
    ).resolves.toHaveLength(3);
    expect(missing.size).toBe(0);
    expect(sent.map(alteredTable).filter(Boolean)).toEqual([
      "cv_candidate_certifications",
      "client_brief_candidates",
    ]);
  });

  it("verrou pris sur client_brief_candidates : les certifications reçoivent leur colonne, la shortlist échoue sans bloquer, puis repart", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-26T10:00:00Z"),
      toFake: ["Date"],
    });
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let lock: "held" | "free" = "held";
    const alter = (table: string) =>
      table === "client_brief_candidates" && lock === "held"
        ? Promise.reject(lockTimeout)
        : Promise.resolve();
    const { missing } = neonDatabase({
      missing: ["cv_candidate_certifications", "client_brief_candidates"],
      alter,
    });
    const db = (await getDb())!;

    await expect(db.select().from(clientBriefCandidates)).rejects.toThrow();
    expect([...missing]).toEqual(["client_brief_candidates"]);
    await expect(db.select().from(cvCandidateCertifications)).resolves.toEqual(
      []
    );
    expect(checkFailures(error)).toContainEqual([
      CHECK_FAILED,
      "Error",
      "55P03",
    ]);

    lock = "free";
    vi.setSystemTime(Date.now() + LANGUAGE_COLUMNS_RETRY_DELAY_MS);
    await expect(db.select().from(clientBriefCandidates)).resolves.toEqual([]);
    expect(missing.size).toBe(0);
  });
});
