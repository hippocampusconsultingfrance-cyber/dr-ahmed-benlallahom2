import { neon, neonConfig } from "@neondatabase/serverless";
import { describe, expect, it } from "vitest";
import {
  connectionStringProblem,
  INCOMPLETE_CONNECTION_STRING,
  INVALID_CONNECTION_STRING,
} from "./connectionString";

// La chaîne de connexion du pilote HTTP de Neon, vérifiée avant de créer le
// client (getDb, createRobotDb) : neon() 1.1 refusait une chaîne invalide à sa
// création, neon() 1.2 la prend et ne la refuse qu’à la première requête, en
// la répétant, mot de passe compris.

const ACCEPTED = [
  // Celle que Neon donne pour la production, et ses variantes.
  "postgresql://neondb_owner:npg_AbCdEf123456@ep-cool-name-a1b2c3d4-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
  "postgres://app_user:synthetic-db-password@db.example.test/app",
  "POSTGRESQL://app_user:synthetic-db-password@db.example.test/app",
  "postgresql://app_user@db.example.test/app",
  "postgresql://app_user:synthetic%2Fdb%40password@db.example.test/app",
  // Les bases locales : le mode local (CODE-15), les tests de bout en bout, le smoke test.
  "postgresql://postgres:postgres@127.0.0.1:5432/e2e",
  "postgresql://smoke:smoke@localhost/smoke",
  "postgresql://app_user:synthetic-db-password@[::1]:5432/app",
] as const;

const REFUSED: ReadonlyArray<readonly [string, string]> = [
  // Illisibles comme URL, telles quelles ou lues en http: (1.1 et 1.2).
  [
    "postgresql://app_user:synthetic-db-password@db host.example.test/app",
    INVALID_CONNECTION_STRING,
  ],
  [
    "postgresql://app_user:synthetic-db-password@db.example.test:99999/app",
    INVALID_CONNECTION_STRING,
  ],
  [
    "postgresql://app_user:synthetic/db-password@db.example.test/app",
    INVALID_CONNECTION_STRING,
  ],
  ["db.example.test/app", INVALID_CONNECTION_STRING],
  // Une espace en tête, d’une variable mal copiée : lue en http:, le schéma déborde.
  [
    " postgresql://app_user:synthetic-db-password@db.example.test/app",
    INVALID_CONNECTION_STRING,
  ],
  ["postgresql://", INVALID_CONNECTION_STRING],
  // Un utilisateur, un mot de passe ou une base que 1.1 ne savait pas décoder.
  [
    "postgresql://app_user:synthetic-db%zzpassword@db.example.test/app",
    INVALID_CONNECTION_STRING,
  ],
  [
    "postgresql://app%zzuser:synthetic-db-password@db.example.test/app",
    INVALID_CONNECTION_STRING,
  ],
  [
    "postgresql://app_user:synthetic-db-password@db.example.test/app%zz",
    INVALID_CONNECTION_STRING,
  ],
  // Un autre schéma, pas d’utilisateur ni d’hôte (1.1 et 1.2).
  [
    "mysql://app_user:synthetic-db-password@db.example.test/app",
    INCOMPLETE_CONNECTION_STRING,
  ],
  [
    "https://app_user:synthetic-db-password@db.example.test/app",
    INCOMPLETE_CONNECTION_STRING,
  ],
  [
    "postgresql://:synthetic-db-password@db.example.test/app",
    INCOMPLETE_CONNECTION_STRING,
  ],
  ["postgresql://db.example.test/app", INCOMPLETE_CONNECTION_STRING],
  ["postgresql:///app", INCOMPLETE_CONNECTION_STRING],
  // Pas de base, ou l’hôte « - » que 1.2 met à la place d’un hôte absent (1.2 seulement).
  [
    "postgresql://app_user:synthetic-db-password@db.example.test",
    INCOMPLETE_CONNECTION_STRING,
  ],
  [
    "postgresql://app_user:synthetic-db-password@db.example.test/",
    INCOMPLETE_CONNECTION_STRING,
  ],
  [
    "postgresql://app_user:synthetic-db-password@db.example.test:5432/",
    INCOMPLETE_CONNECTION_STRING,
  ],
  [
    "postgresql://app_user:synthetic-db-password@-/app",
    INCOMPLETE_CONNECTION_STRING,
  ],
];

/**
 * Ce que le neon() installé fait de `connectionString` : il la refuse à sa
 * création (1.1) ou à la première requête (1.2), ou bien sa requête part.
 * Aucune ne quitte la machine : la fonction fetch du pilote est remplacée.
 */
async function installedNeonVerdict(
  connectionString: string
): Promise<"accepted" | "refused"> {
  const sent = new Error("request reached fetch");
  const previous = neonConfig.fetchFunction;
  neonConfig.fetchFunction = () => Promise.reject(sent);
  try {
    await neon(connectionString)`select 1`;
  } catch (error) {
    const source = (error as { sourceError?: unknown }).sourceError;
    return source === sent ? "accepted" : "refused";
  } finally {
    neonConfig.fetchFunction = previous;
  }
  throw new Error("neon() answered without sending its request");
}

describe("chaîne de connexion de neon(), vérifiée avant le client", () => {
  it.each(ACCEPTED)("accepte %s", connectionString => {
    expect(connectionStringProblem(connectionString)).toBeNull();
  });

  it.each(REFUSED)("refuse %s", (connectionString, problem) => {
    expect(connectionStringProblem(connectionString)).toBe(problem);
  });

  it("refuse tout ce que le neon() installé refuse, et laisse passer vers lui les chaînes de la production et des bases locales", async () => {
    for (const connectionString of ACCEPTED)
      expect([
        connectionString,
        await installedNeonVerdict(connectionString),
      ]).toEqual([connectionString, "accepted"]);
    for (const [connectionString] of REFUSED)
      if ((await installedNeonVerdict(connectionString)) === "refused")
        expect(connectionStringProblem(connectionString)).not.toBeNull();
  });

  it("donne une raison qui ne nomme rien de la chaîne", () => {
    for (const [connectionString] of REFUSED)
      expect(connectionStringProblem(connectionString)).not.toMatch(
        /synthetic|app_user|example\.test|mysql|https/
      );
  });
});
