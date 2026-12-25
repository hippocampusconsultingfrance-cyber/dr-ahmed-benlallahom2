import { randomBytes } from "node:crypto";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { TestPostgres } from "./postgres";

/**
 * Une base de test du robot, comme en production (design § 5.4, § 9) :
 *  - le superutilisateur ne fait que créer les connexions et la base ;
 *  - owner_t_<id>, rôle NON superutilisateur avec CREATEROLE (le prérequis de
 *    0007), possède la base et applique toutes les migrations de drizzle/pg ;
 *  - robot_t_<id> : connexion membre de prosp_worker seulement ;
 *  - site_t_<id> : connexion membre de prosp_site seulement.
 * Les pools viennent du pilote node-postgres de drizzle-orm (le robot
 * n'importe pas « pg » lui-même : robotImportBoundary.test.ts).
 */

export type TestQueryResult<Row> = { rows: Row[]; rowCount: number | null };

export type TestClient = {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<TestQueryResult<Row>>;
  release(error?: boolean | Error): void;
};

export type TestPool = {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<TestQueryResult<Row>>;
  connect(): Promise<TestClient>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export const MIGRATIONS_FOLDER = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "drizzle",
  "pg"
);

/** Un pool node-postgres, sans importer « pg ». */
export function createTestPool(connectionString: string, max = 10): TestPool {
  const pool = drizzle({ connection: { connectionString, max } })
    .$client as unknown as TestPool;
  // Une connexion inactive coupée par l'arrêt du serveur ne fait pas tomber le processus.
  pool.on("error", () => undefined);
  return pool;
}

/** L'URL du même serveur, pour un autre rôle ou une autre base. */
export function urlFor(
  serverUrl: string,
  user: string,
  password: string | null,
  database: string
): string {
  const url = new URL(serverUrl);
  url.username = user;
  url.password = password ?? "";
  url.pathname = `/${database}`;
  return url.href;
}

const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

export type RobotTestRoles = {
  owner: string;
  robot: string;
  site: string;
};

export type RobotTestDb = {
  readonly database: string;
  readonly roles: RobotTestRoles;
  readonly urls: Record<"superuser" | keyof RobotTestRoles, string>;
  readonly superuser: TestPool;
  readonly owner: TestPool;
  readonly robot: TestPool;
  readonly site: TestPool;
  /** Crée une connexion de plus (membre des groupes donnés), supprimée à la fin. */
  createLogin(options: {
    label: string;
    groups?: readonly string[];
    attributes?: string;
  }): Promise<{ role: string; url: string; pool: TestPool }>;
  close(): Promise<void>;
};

export async function migrateAs(url: string): Promise<void> {
  const pool = createTestPool(url, 2);
  try {
    await migrate(drizzle({ client: pool as never }), {
      migrationsFolder: MIGRATIONS_FOLDER,
    });
  } finally {
    await pool.end();
  }
}

export async function createRobotTestDb(
  server: TestPostgres,
  options: {
    migrate?: boolean;
    /** Réglages du rôle propriétaire posés avant les migrations (ALTER ROLE … SET). */
    ownerSettings?: Readonly<Record<string, string>>;
  } = {}
): Promise<RobotTestDb> {
  const id = randomBytes(4).toString("hex");
  const database = `robot_test_${id}`;
  const roles: RobotTestRoles = {
    owner: `owner_t_${id}`,
    robot: `robot_t_${id}`,
    site: `site_t_${id}`,
  };
  const passwords = {
    owner: randomBytes(12).toString("hex"),
    robot: randomBytes(12).toString("hex"),
    site: randomBytes(12).toString("hex"),
  };
  const superuserAdmin = createTestPool(server.url, 4);
  const extraRoles: string[] = [];
  const pools: TestPool[] = [];

  await superuserAdmin.query(
    `CREATE ROLE ${quoteIdentifier(roles.owner)} LOGIN CREATEROLE PASSWORD '${passwords.owner}'`
  );
  await superuserAdmin.query(
    `CREATE DATABASE ${quoteIdentifier(database)} OWNER ${quoteIdentifier(roles.owner)} ENCODING 'UTF8' TEMPLATE template0`
  );
  const superUrl = urlFor(
    server.url,
    new URL(server.url).username,
    decodeURIComponent(new URL(server.url).password) || null,
    database
  );
  const urls = {
    superuser: superUrl,
    owner: urlFor(server.url, roles.owner, passwords.owner, database),
    robot: urlFor(server.url, roles.robot, passwords.robot, database),
    site: urlFor(server.url, roles.site, passwords.site, database),
  };
  for (const [name, value] of Object.entries(options.ownerSettings ?? {})) {
    if (!/^[a-z_]+$/.test(name)) throw new Error(`réglage refusé : ${name}`);
    await superuserAdmin.query(
      `ALTER ROLE ${quoteIdentifier(roles.owner)} SET ${name} = '${value.replaceAll("'", "''")}'`
    );
  }
  if (options.migrate !== false) await migrateAs(urls.owner);
  // Les groupes existent (0007) : les connexions du robot et du site en sont membres, rien d'autre.
  await superuserAdmin.query(
    `CREATE ROLE ${quoteIdentifier(roles.robot)} LOGIN PASSWORD '${passwords.robot}' IN ROLE prosp_worker`
  );
  await superuserAdmin.query(
    `CREATE ROLE ${quoteIdentifier(roles.site)} LOGIN PASSWORD '${passwords.site}' IN ROLE prosp_site`
  );

  const pool = (url: string, max = 25) => {
    const created = createTestPool(url, max);
    pools.push(created);
    return created;
  };
  const result: RobotTestDb = {
    database,
    roles,
    urls,
    superuser: pool(urls.superuser, 5),
    owner: pool(urls.owner),
    robot: pool(urls.robot),
    site: pool(urls.site),
    async createLogin({ label, groups = [], attributes = "" }) {
      const role = `${label}_${id}`;
      const password = randomBytes(12).toString("hex");
      await superuserAdmin.query(
        `CREATE ROLE ${quoteIdentifier(role)} LOGIN PASSWORD '${password}' ${attributes}${groups.length ? ` IN ROLE ${groups.map(quoteIdentifier).join(", ")}` : ""}`
      );
      extraRoles.push(role);
      const url = urlFor(server.url, role, password, database);
      return { role, url, pool: pool(url, 5) };
    },
    async close() {
      await Promise.all(pools.map(item => item.end().catch(() => undefined)));
      await superuserAdmin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [database]
      );
      await superuserAdmin.query(
        `DROP DATABASE IF EXISTS ${quoteIdentifier(database)}`
      );
      for (const role of [...extraRoles, roles.robot, roles.site, roles.owner])
        await superuserAdmin
          .query(`DROP ROLE IF EXISTS ${quoteIdentifier(role)}`)
          .catch(() => undefined);
      await superuserAdmin.end();
    },
  };
  return result;
}
