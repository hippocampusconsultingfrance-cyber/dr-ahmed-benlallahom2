import { neon, neonConfig, NeonDbError } from "@neondatabase/serverless";
import { DrizzleQueryError } from "drizzle-orm";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestContext } from "../testSupport/trpcContext";
import { keepPasswordOutOfLogs, logError, runWithRequestLog } from "./logError";
import { formatTrpcErrorShape, publicProcedure, router } from "./trpc";

// EXPL-11 : une seule forme de ligne d’erreur pour tout le serveur, en JSON sur
// une ligne, assez riche pour dire quoi réparer, sans les paramètres d’une
// requête SQL, une adresse email ni un mot de passe.

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function loggedLines(spy: ReturnType<typeof vi.spyOn> = consoleError) {
  return spy.mock.calls.map(call => {
    expect(call).toHaveLength(1);
    const [line] = call as [string];
    expect(line).not.toContain("\n");
    return JSON.parse(line) as Record<string, string>;
  });
}

/** The error Drizzle throws for a refused query: the SQL, then its parameters, in its message. */
function failedQuery() {
  const lockTimeout = Object.assign(
    new Error("canceling statement due to lock timeout"),
    { code: "55P03" }
  );
  return new DrizzleQueryError(
    'select "id" from "candidate_accounts" where "candidate_accounts"."email" = $1 and "candidate_accounts"."password_hash" = $2',
    ["camille.candidate@example.test", "scrypt$synthetic-password-hash"],
    lockTimeout
  );
}

/**
 * How the installed neon() refuses `connectionString`: when it is created
 * (1.1), or at the first query (1.2). No request leaves this machine: the
 * driver's fetch is replaced while the query runs.
 */
async function neonRefusal(
  connectionString: string
): Promise<{ when: "created" | "queried"; error: unknown }> {
  let query: ReturnType<typeof neon>;
  try {
    query = neon(connectionString);
  } catch (error) {
    return { when: "created", error };
  }
  const sent = new Error("request reached fetch");
  const previous = neonConfig.fetchFunction;
  neonConfig.fetchFunction = () => Promise.reject(sent);
  try {
    await query`select 1`;
  } catch (error) {
    if ((error as { sourceError?: unknown }).sourceError !== sent)
      return { when: "queried", error };
  } finally {
    neonConfig.fetchFunction = previous;
  }
  throw new Error("neon() accepted the connection string");
}

describe("logError", () => {
  it("écrit une ligne JSON : libellé, référence, nom, SQLSTATE, requête sans ses paramètres et cause", () => {
    logError("[Reminder] Vercel cron error", failedQuery(), {
      ref: "ab12cd34",
    });
    expect(loggedLines()).toEqual([
      {
        label: "[Reminder] Vercel cron error",
        ref: "ab12cd34",
        name: "Error",
        code: "55P03",
        message:
          'Failed query: select "id" from "candidate_accounts" where "candidate_accounts"."email" = $1 and "candidate_accounts"."password_hash" = $2',
        cause: "Error: canceling statement due to lock timeout",
      },
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /camille|synthetic-password-hash|params:/
    );
  });

  it("garde le code d’une erreur Stripe et le nom d’erreur répondu par Resend", () => {
    logError(
      "Stripe webhook processing failed",
      new Stripe.errors.StripeInvalidRequestError({
        message: "No such checkout.session: 'cs_test_123'",
        code: "resource_missing",
        type: "invalid_request_error",
      })
    );
    // As notifications.ts keeps Resend's answer (PostPaymentEmailError.providerError).
    const resendRefusal = Object.assign(
      new Error("confirmation_email_rejected:rate limited"),
      { providerError: { name: "rate_limit_exceeded", statusCode: 429 } }
    );
    logError(
      "[AppointmentFulfillment] Delivery failed",
      new Error("confirmation_email_failed", { cause: resendRefusal })
    );
    expect(loggedLines()).toEqual([
      {
        label: "Stripe webhook processing failed",
        name: "Error",
        code: "resource_missing",
        message: "No such checkout.session: 'cs_test_123'",
      },
      {
        label: "[AppointmentFulfillment] Delivery failed",
        name: "Error",
        code: "rate_limit_exceeded",
        message: "confirmation_email_failed",
        cause: "Error: confirmation_email_rejected:rate limited",
      },
    ]);
  });

  it("laisse de côté les adresses email d’un message et la chaîne de connexion que neon() répète", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logError(
      "Resend refusal",
      new Error(
        "You can only send testing emails to your own email address (owner.synthetic@example.test)."
      )
    );
    const refusal = await neonRefusal(
      "postgresql://app_user:synthetic-db-password@db host.example.test/app"
    );
    logError("[Database] Failed to connect", refusal.error, { level: "warn" });
    expect(loggedLines()).toEqual([
      {
        label: "Resend refusal",
        name: "Error",
        message:
          "You can only send testing emails to your own email address ([email]).",
      },
    ]);
    // neon() 1.1 refuses the string when created, 1.2 at the first query: each in its own words.
    expect(loggedLines(warn)).toEqual([
      refusal.when === "created"
        ? {
            label: "[Database] Failed to connect",
            name: "Error",
            message:
              "Database connection string provided to `neon()` is not a valid URL.",
          }
        : {
            label: "[Database] Failed to connect",
            name: "NeonDbError",
            message:
              "Database connection string provided to neon() is not a valid URL",
          },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /synthetic-db-password|app_user/
    );
  });

  it("coupe la chaîne de connexion quelle que soit la façon dont neon la nomme, aussi derrière l’erreur de Drizzle", () => {
    const url =
      "postgresql://app_user:synthetic-db-password@db host.example.test/app";
    for (const message of [
      // neon() 1.1, at its creation.
      `Database connection string provided to \`neon()\` is not a valid URL. Connection string: ${url}`,
      // neon() 1.2, at the first query.
      `Database connection string provided to neon() is not a valid URL (connection string: ${url})`,
      `Database connection string provided to neon() is not a valid URL (CONNECTION STRING: ${url})`,
      `request refused, Neon-Connection-String: ${url}`,
      `invalid options connectionString=${url}`,
    ])
      logError("[Database] Failed to connect", new Error(message));
    // As the health check and every query see it from 1.2: Drizzle's error, neon's as its cause.
    logError(
      "[Health] Database check failed",
      new DrizzleQueryError(
        "select 1",
        [],
        new NeonDbError(
          `Database connection string provided to neon() is not a valid URL (connection string: ${url})`
        )
      )
    );
    expect(loggedLines()).toEqual([
      {
        label: "[Database] Failed to connect",
        name: "Error",
        message:
          "Database connection string provided to `neon()` is not a valid URL.",
      },
      {
        label: "[Database] Failed to connect",
        name: "Error",
        message:
          "Database connection string provided to neon() is not a valid URL",
      },
      {
        label: "[Database] Failed to connect",
        name: "Error",
        message:
          "Database connection string provided to neon() is not a valid URL",
      },
      {
        label: "[Database] Failed to connect",
        name: "Error",
        message: "request refused,",
      },
      {
        label: "[Database] Failed to connect",
        name: "Error",
        message: "invalid options",
      },
      {
        label: "[Health] Database check failed",
        name: "Error",
        message: "Failed query: select 1",
        cause:
          "NeonDbError: Database connection string provided to neon() is not a valid URL",
      },
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /synthetic-db-password|app_user|example\.test/
    );
  });

  it("coupe une URL postgres:// ou postgresql://, avec ou sans identifiants, toute URL qui en porte, et un mot de passe donné par mot-clé", () => {
    for (const message of [
      "connect failed for postgres://app_user:synthetic-db-password@db.example.test:5432/app",
      "connect failed for POSTGRESQL://app_user:synthetic-db-password@db.example.test/app",
      "connect failed for postgresql://:synthetic-db-password@db.example.test/app",
      "connect failed for postgresql://db.example.test/app?password=synthetic-db-password",
      "upload failed for https://app_user:synthetic-db-password@blob.example.test/file",
      "connect failed: host=db.example.test password=synthetic-db-password dbname=app",
      "connect failed: Password: synthetic-db-password",
    ])
      logError("[Test] Connection failed", new Error(message));
    expect(loggedLines().map(line => line.message)).toEqual([
      "connect failed for",
      "connect failed for",
      "connect failed for",
      "connect failed for",
      "upload failed for",
      "connect failed: host=db.example.test",
      "connect failed:",
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "synthetic-db-password"
    );
  });

  it("ne montre jamais le mot de passe d’une chaîne de connexion en usage, même seul, sous chacune de ses formes", () => {
    keepPasswordOutOfLogs(
      "postgresql://app_user:kept%2Fout%40password-1@db.example.test/app"
    );
    // Not readable as a URL (a space in its host): its password is found as written.
    keepPasswordOutOfLogs(
      "postgresql://robot_user:kept-out-password-2@db robot.example.test/robot"
    );
    // Too short to be looked for alone: it would hide words.
    keepPasswordOutOfLogs("postgresql://smoke:smoke@localhost/smoke");
    logError(
      "[Test] Authentication failed",
      new Error(
        "password authentication failed: kept/out@password-1 (sent as kept%2Fout%40password-1)",
        { cause: new Error("server said kept-out-password-2 is wrong") }
      )
    );
    logError("[Test] Smoke", new Error("smoke test refused"));
    expect(loggedLines()).toEqual([
      {
        label: "[Test] Authentication failed",
        name: "Error",
        message:
          "password authentication failed: [redacted] (sent as [redacted])",
        cause: "Error: server said [redacted] is wrong",
      },
      { label: "[Test] Smoke", name: "Error", message: "smoke test refused" },
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /kept.out|password-[12]/
    );
  });

  it("retire le mot de passe du message entier avant de le couper : il n’en reste aucun morceau", () => {
    const password = "kept-out-password-3-long-enough";
    keepPasswordOutOfLogs(
      `postgresql://app_user:${password}@db.example.test/app`
    );
    logError("[Test] Long", new Error(`${"x".repeat(290)}${password}`));
    const [line] = loggedLines();
    // Cut after the password was replaced: 300 characters, of which no part of it.
    expect(line.message).toBe(`${"x".repeat(290)}[redacted]`);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "kept-out-pass"
    );
  });

  it("cherche où couper dans le message tel qu’écrit : un mot de passe en usage que contient un repère ne le cache pas", async () => {
    // A module of its own: the passwords registered here would hide words
    // in the other tests.
    vi.resetModules();
    const fresh = await import("./logError");
    // The local, CI and end-to-end password, held by « postgres:// ».
    fresh.keepPasswordOutOfLogs(
      "postgresql://postgres:postgres@127.0.0.1:5432/e2e"
    );
    // One held by « password= ».
    fresh.keepPasswordOutOfLogs(
      "postgresql://app_user:password@db.example.test/app"
    );
    for (const message of [
      "failed postgres://other:other-synthetic-secret@db.example.test/db",
      "connect failed: password=other-synthetic-secret",
      "role postgres refused",
    ])
      fresh.logError("[Test] Marker", new Error(message));
    expect(loggedLines().map(line => line.message)).toEqual([
      "failed",
      "connect failed:",
      "role [redacted] refused",
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "other-synthetic-secret"
    );
  });

  it("ne laisse aucun morceau d’un mot de passe en usage qui contient lui-même un repère ou que la coupe partagerait", async () => {
    vi.resetModules();
    const fresh = await import("./logError");
    const holdsMarker = "kept:password=synthetic-long";
    fresh.keepPasswordOutOfLogs(
      `postgresql://app_user:${holdsMarker}@db.example.test/app`
    );
    const straddles = "kept-out-straddling-password";
    fresh.keepPasswordOutOfLogs(
      `postgresql://robot_user:${straddles}@db.example.test/robot`
    );
    fresh.logError(
      "[Test] Holds",
      new Error(`authentication with ${holdsMarker} refused`)
    );
    // Past the 1,000 characters read, emails shrunk to « [email] » bring it
    // within the 300 kept.
    fresh.logError(
      "[Test] Straddles",
      new Error(
        `${"camille.candidate@example.test ".repeat(32)}${straddles} refused`
      )
    );
    const [holds, straddling] = loggedLines();
    expect(holds.message).toBe("authentication with [redacted]");
    expect(straddling.message).toBe(`${"[email] ".repeat(32)}[redacted]`);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /synthetic-long|kept-out-str|kept:pass/
    );
  });

  it("trouve un repère collé derrière un mot de passe en usage, qui n’a plus de limite de mot dans le message tel qu’écrit", async () => {
    vi.resetModules();
    const fresh = await import("./logError");
    // Neon's passwords start with « npg_ »: « _ » keeps a scheme from starting inside it.
    fresh.keepPasswordOutOfLogs(
      "postgresql://app_user:npg_Glued123secret@db.example.test/app"
    );
    for (const message of [
      "query failed npg_Glued123secretparams: [camille.candidate@example.test, scrypt$synthetic-hash]",
      "auth npg_Glued123secretpassword=other-synthetic-secret rest",
      "fetch npg_Glued123secrethttps://svc:other-synthetic-token@10.0.0.5/x failed",
    ])
      fresh.logError("[Test] Glued", new Error(message));
    expect(loggedLines().map(line => line.message)).toEqual([
      "query failed [redacted]",
      "auth [redacted]",
      "fetch [redacted]",
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /synthetic|Glued123/
    );
  });

  it("laisse de côté le mot que la limite de lecture partage quand ce qui a été raccourci avant lui le ramène dans ce qui est gardé", () => {
    // 1 000 characters are read; each address shrinks to « [email] ».
    const before = `${"camille.candidate@example.test ".repeat(31)}${"y".repeat(21)} `;
    for (const straddling of [
      "jean.dupont@example-clinic.test tail",
      "https://svc:other-synthetic-token-123456@api.example.test/x",
    ])
      logError("[Test] Read limit", new Error(`${before}${straddling}`));
    expect(loggedLines().map(line => line.message)).toEqual([
      `${"[email] ".repeat(31)}${"y".repeat(21)}`,
      `${"[email] ".repeat(31)}${"y".repeat(21)}`,
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /jean|dupont|svc:|synthetic/
    );
  });

  it("laisse de côté ce morceau aussi quand il dépasse des caractères gardés, qu’un mot de passe en usage le termine ou qu’il suit des guillemets", async () => {
    vi.resetModules();
    const fresh = await import("./logError");
    const password = "npg_Straddle1234secret";
    fresh.keepPasswordOutOfLogs(
      `postgresql://neondb_owner:${password}@ep-x.example.test/neondb`
    );
    // One that ends with what reads as a scheme.
    fresh.keepPasswordOutOfLogs(
      "postgresql://robot_user:npg_Kx7Qm2Lp9Rhttps@ep-y.example.test/robot"
    );
    const emails = (count: number) =>
      "camille.candidate@example.test ".repeat(count);
    for (const message of [
      // The split word starts within the 300 characters kept and ends past them.
      `${emails(30)}${"y".repeat(41)} jean.dupont@example-clinic.test`,
      `${emails(30)}${"y".repeat(29)} https://svc:other-synthetic-token-123456@api.example.test/x tail`,
      // The read limit falls inside the password in use: what is glued before it goes too.
      `${emails(31)}${"y".repeat(11)} https://neondb_owner:${password}@ep-x.example.test/sql failed`,
      `${emails(31)}${"y".repeat(6)} jean.dupont+${password}@clinic.example.test`,
      // An address or a password took the scheme of the URL split there.
      `${emails(30)}${"y".repeat(33)} bob@clinic.fr.https://svcuser:othertoken123@host.example.test/x tail`,
      `${emails(30)}${"y".repeat(36)} npg_Kx7Qm2Lp9Rhttps://svcuser:tok_live_abcdef@api.example.test/x`,
    ])
      fresh.logError("[Test] Read limit", new Error(message));
    // A body without spaces: only the address after the last quote goes.
    const body = `{"name":"validation_error","to":[${Array(30)
      .fill('"camille.candidate.longname@example-clinic.test"')
      .join(",")}]}`;
    fresh.logError("[Test] Body", new Error(body));
    const messages = loggedLines().map(line => line.message);
    expect(messages.slice(0, 6)).toEqual([
      `${"[email] ".repeat(30)}${"y".repeat(41)}`,
      `${"[email] ".repeat(30)}${"y".repeat(29)}`,
      `${"[email] ".repeat(31)}${"y".repeat(11)} [redacted]`,
      `${"[email] ".repeat(31)}${"y".repeat(6)} [redacted]`,
      `${"[email] ".repeat(30)}${"y".repeat(33)}`,
      `${"[email] ".repeat(30)}${"y".repeat(36)} [redacted]`,
    ]);
    expect(messages[6]).toBe(
      `{"name":"validation_error","to":[${'"[email]",'.repeat(19)}"`
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /jean|dupont|svc|synthetic|neondb_owner|npg_|longname|othert|tok_/
    );
  });

  it("remplace en entier une adresse qui contient un mot de passe en usage, et ne coupe jamais au milieu d’une adresse", async () => {
    vi.resetModules();
    const fresh = await import("./logError");
    fresh.keepPasswordOutOfLogs(
      "postgresql://postgres:postgres@127.0.0.1:5432/e2e"
    );
    fresh.keepPasswordOutOfLogs(
      "postgresql://app_user:npg_Kx7Qm2Lp9Rt4@ep-x.example.test/neondb"
    );
    for (const message of [
      "bounce from postgres@clinic-sante.example.test",
      "invitation sent to alice.martin@postgresql.example.test",
      "user jean.dupontnpg_Kx7Qm2Lp9Rt4@clinic.example.test refused",
      // The credentials of a URL glued to an address start inside its domain.
      "notify bob.martin@clinic.fr-redis://default:tok123@cache.example.test",
      "user bob@clinic.fr.https://svc:tok@api.example.test/x",
    ])
      fresh.logError("[Test] Address", new Error(message));
    expect(loggedLines().map(line => line.message)).toEqual([
      "bounce from [redacted]",
      "invitation sent to [redacted]",
      "user [redacted] refused",
      "notify [email]",
      "user [email]",
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /alice|martin|bob|clinic|jean|dupont|npg_|tok/
    );
  });

  it("coupe une URL qui porte des identifiants quand le mot de passe en usage y contient une barre oblique ou une espace", async () => {
    vi.resetModules();
    const fresh = await import("./logError");
    fresh.keepPasswordOutOfLogs(
      "postgresql://app_user:kept%2Fout%40password-1@db.example.test/app"
    );
    fresh.keepPasswordOutOfLogs(
      "postgresql://robot_user:pa%20ss%20word9@db.example.test/robot"
    );
    for (const message of [
      // The password's tail and the URL's host read as an address.
      "webhook https://svc:kept/out@password-1@hooks.example.com/v1?sig=abc123 failed",
      "redis error redis://default:pa ss word9@cache.example.com:6379/0 session=sess_abcdef123456 retry",
    ])
      fresh.logError("[Test] Credentials", new Error(message));
    expect(loggedLines().map(line => line.message)).toEqual([
      "webhook",
      "redis error",
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /svc|default|kept|word9|hooks|sess_|sig=/
    );
  });

  it("trouve un repère collé au mot d’avant ou qui commence dans un mot de passe en usage, et un mot de passe donné par une clé préfixée ou entre guillemets", async () => {
    vi.resetModules();
    const fresh = await import("./logError");
    fresh.keepPasswordOutOfLogs(
      "postgresql://app_user:npg_Glued123pa@db.example.test/app"
    );
    fresh.keepPasswordOutOfLogs(
      "postgresql://robot_user:npg_Glued456passw@db.example.test/robot"
    );
    for (const message of [
      "query failed npg_Glued123params: [camille.candidate@example.test, scrypt$synthetic-hash]",
      "auth npg_Glued456password=other-synthetic-secret rest",
      "upstream REDIS_URL_rediss://default:other-synthetic-token@cache.example.test failed",
      'Resend 422: {"email":"x","password":"other-synthetic-secret"}',
      "spawn psql failed: PGPASSWORD=other-synthetic-secret psql -h db",
      "config error db_password: other-synthetic-secret",
      'Request failed: "{\\"email\\":\\"x\\",\\"password\\":\\"other-synthetic-secret\\"}"',
    ])
      fresh.logError("[Test] Marker", new Error(message));
    expect(loggedLines().map(line => line.message)).toEqual([
      "query failed [redacted]",
      "auth [redacted]",
      "upstream REDIS_URL_",
      'Resend 422: {"email":"x","',
      "spawn psql failed: PG",
      "config error db_",
      'Request failed: "{\\"email\\":\\"x\\",\\"',
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(
      /synthetic|Glued|rams:|ord=/
    );
  });

  it("garde lisibles les chemins d’un paquet scopé ou du store pnpm, où « @ » n’est pas une adresse", () => {
    logError(
      "[Reminder] Vercel cron error",
      new Error(
        "Cannot find module '/var/task/node_modules/@vercel/blob/dist/index.js' imported from /var/task/api/index.js"
      )
    );
    logError(
      "Invoice font unreadable",
      new Error(
        "ENOENT: no such file or directory, open '/var/task/node_modules/.pnpm/pdfkit@0.17.2/node_modules/pdfkit/js/data/Helvetica.afm'"
      )
    );
    expect(loggedLines().map(line => line.message)).toEqual([
      "Cannot find module '/var/task/node_modules/@vercel/blob/dist/index.js' imported from /var/task/api/index.js",
      "ENOENT: no such file or directory, open '/var/task/node_modules/.pnpm/pdfkit@0.17.2/node_modules/pdfkit/js/data/Helvetica.afm'",
    ]);
  });

  it("traite en un temps borné un très long message sans espace (jeton, corps base64)", () => {
    const startedAt = performance.now();
    logError("long token", new Error(`invalid token ${"A".repeat(50_000)}`));
    logError("long spaces", new Error(`${" ".repeat(50_000)}x`));
    // Read whole, these took seconds (quadratic patterns); read from their start, a few milliseconds.
    expect(performance.now() - startedAt).toBeLessThan(100);
    expect(loggedLines().map(line => line.message.length)).toEqual([300, 300]);
  });

  it("ne cherche un mot de passe en usage qu’où il peut commencer dans ce qui est lu, quelle que soit la longueur du message", async () => {
    vi.resetModules();
    const fresh = await import("./logError");
    fresh.keepPasswordOutOfLogs(
      "postgresql://app_user:aaaaaaab@db.example.test/app"
    );
    const message = `connect failed ${"a".repeat(20_000_000)}`;
    const startedAt = performance.now();
    fresh.logError("[Test] Huge", new Error(message));
    // Searched to its end, this took about 200 ms.
    expect(performance.now() - startedAt).toBeLessThan(50);
    expect(loggedLines()[0].message).toBe(`connect failed ${"a".repeat(285)}`);
  });

  it("coupe un message trop long et ne lit rien d’une valeur qui n’est pas une erreur", () => {
    logError("long", new Error("x".repeat(5_000)));
    logError("not an error", {
      message: "camille.candidate@example.test",
      params: ["secret"],
    });
    const [long, notAnError] = loggedLines();
    expect(long.message).toHaveLength(300);
    expect(notAnError).toEqual({ label: "not an error", name: "UnknownError" });
  });

  it("donne le x-vercel-id de la requête servie, ou de l’appel en cours", async () => {
    logError("webhook", new Error("a"), {
      req: { headers: { "x-vercel-id": "cdg1::iad1::abcde-1" } },
    });
    logError("long id", new Error("b"), {
      req: { headers: { "x-vercel-id": `cdg1::${"z".repeat(500)}` } },
    });
    await runWithRequestLog(
      { headers: { "x-vercel-id": "cdg1::iad1::call-2" } },
      async () => {
        await Promise.resolve();
        logError("inside", new Error("c"));
      }
    );
    logError("outside", new Error("d"));
    const [webhook, longId, inside, outside] = loggedLines();
    expect(webhook.vercelId).toBe("cdg1::iad1::abcde-1");
    expect(longId.vercelId).toHaveLength(128);
    expect(inside.vercelId).toBe("cdg1::iad1::call-2");
    expect(outside).not.toHaveProperty("vercelId");
  });
});

describe("logError dans tRPC", () => {
  it("une procédure journalise avec le x-vercel-id de sa requête, sans le recevoir", async () => {
    const appRouter = router({
      lookup: publicProcedure.query(async () => {
        await Promise.resolve();
        logError("[Test] Lookup failed", failedQuery());
        return "refused";
      }),
    });
    const caller = appRouter.createCaller(
      createTestContext({
        req: { headers: { "x-vercel-id": "fra1::iad1::trpc-3" } },
      })
    );
    await expect(caller.lookup()).resolves.toBe("refused");
    expect(loggedLines()).toEqual([
      expect.objectContaining({
        label: "[Test] Lookup failed",
        code: "55P03",
        vercelId: "fra1::iad1::trpc-3",
      }),
    ]);
  });

  it("une erreur interne est journalisée sous la référence donnée à l’appelant, avec le x-vercel-id", () => {
    const shape = {
      message: "Failed query: select 1 params: camille.candidate@example.test",
      code: -32603,
      data: { code: "INTERNAL_SERVER_ERROR" },
    };
    const req = createTestContext({
      req: { headers: { "x-vercel-id": "fra1::iad1::trpc-4" } },
    }).req;
    const formatted = formatTrpcErrorShape(
      shape,
      { code: "INTERNAL_SERVER_ERROR", cause: failedQuery() },
      () => "ref12345",
      req
    );
    expect(formatted.message).toContain("(réf. ref12345)");
    expect(loggedLines()).toEqual([
      expect.objectContaining({
        label: "[tRPC] Internal error",
        ref: "ref12345",
        code: "55P03",
        vercelId: "fra1::iad1::trpc-4",
      }),
    ]);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("camille");
  });
});
