import { neonConfig } from "@neondatabase/serverless";
import { createTestPool, type TestClient, type TestPool } from "./robotTestDb";

/**
 * Le pilote Neon HTTP du robot, branché sur le PostgreSQL local des tests :
 * chaque requête est rejouée par node-postgres sur la base et sous le rôle de
 * sa chaîne de connexion (en-tête Neon-Connection-String), comme le proxy de
 * Neon y répond : une requête seule, ou un lot dans une transaction
 * (db.batch), chaque valeur en texte. Repris de answerNeonQueriesLocally
 * (server/db.ts), que le robot n'importe pas. Aucune requête ne quitte la
 * machine : la fonction fetch du pilote est remplacée, celle du processus
 * reste gardée par useNoNetwork().
 */

const POSTGRES_ERROR_FIELDS = [
  "severity",
  "code",
  "detail",
  "hint",
  "position",
  "internalPosition",
  "internalQuery",
  "where",
  "schema",
  "table",
  "column",
  "dataType",
  "constraint",
  "file",
  "line",
  "routine",
] as const;

type NeonHttpQuery = { query: string; params?: unknown[] };

type ArrayResult = {
  fields: { name: string; dataTypeID: number }[];
  rows: unknown[][];
  command: string;
  rowCount: number | null;
};

type ArrayModeClient = {
  query(config: {
    text: string;
    values: unknown[];
    rowMode: "array";
    types: { getTypeParser: () => (value: string) => string };
  }): Promise<ArrayResult>;
};

function isDatabaseError(
  error: unknown
): error is Error & Record<string, unknown> {
  return (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { severity?: unknown }).severity === "string"
  );
}

export type LocalNeon = {
  /** Requêtes reçues, pour vérifier qu'un chemin n'a rien demandé à la base. */
  readonly queries: string[];
  close(): Promise<void>;
};

let active: LocalNeon | null = null;

export function useLocalNeon(): LocalNeon {
  if (active) return active;
  const pools = new Map<string, TestPool>();
  const queries: string[] = [];
  const asText = { getTypeParser: () => (value: string) => value };
  const run = (client: TestClient, { query, params }: NeonHttpQuery) => {
    queries.push(query);
    return (client as unknown as ArrayModeClient)
      .query({
        text: query,
        values: params ?? [],
        rowMode: "array",
        types: asText,
      })
      .then(result => ({
        fields: result.fields.map(field => ({
          name: field.name,
          dataTypeID: field.dataTypeID,
        })),
        rows: result.rows,
        command: result.command,
        rowCount: result.rowCount,
      }));
  };
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const previous = {
    fetchEndpoint: neonConfig.fetchEndpoint,
    fetchFunction: neonConfig.fetchFunction,
  };
  neonConfig.fetchEndpoint = () => "http://localhost/sql";
  neonConfig.fetchFunction = async (
    _url: string,
    init: { body: string; headers: Record<string, string> }
  ) => {
    const connectionString = init.headers["Neon-Connection-String"];
    let pool = pools.get(connectionString);
    if (!pool) {
      pool = createTestPool(connectionString, 30);
      pools.set(connectionString, pool);
    }
    const body = JSON.parse(init.body) as
      | NeonHttpQuery
      | { queries: NeonHttpQuery[] };
    let client: TestClient;
    try {
      client = await pool.connect();
    } catch (error) {
      if (!isDatabaseError(error)) throw error;
      return reply(400, { message: error.message, code: error.code });
    }
    try {
      if (!("queries" in body)) return reply(200, await run(client, body));
      // Neon nomme le niveau ReadCommitted, RepeatableRead… ; PostgreSQL READ COMMITTED.
      const level = init.headers["Neon-Batch-Isolation-Level"]
        ?.replace(/([a-z])([A-Z])/g, "$1 $2")
        .toUpperCase();
      const readOnly =
        init.headers["Neon-Batch-Read-Only"] === "true" ? " READ ONLY" : "";
      const deferrable =
        init.headers["Neon-Batch-Deferrable"] === "true" ? " DEFERRABLE" : "";
      await client.query(
        `BEGIN${level ? ` ISOLATION LEVEL ${level}` : ""}${readOnly}${deferrable}`
      );
      try {
        const results = [];
        for (const query of body.queries)
          results.push(await run(client, query));
        await client.query("COMMIT");
        return reply(200, { results });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (!isDatabaseError(error)) throw error;
      return reply(
        400,
        Object.fromEntries([
          ["message", error.message],
          ...POSTGRES_ERROR_FIELDS.map(field => [field, error[field]]),
        ])
      );
    } finally {
      client.release();
    }
  };

  active = {
    queries,
    async close() {
      active = null;
      neonConfig.fetchEndpoint = previous.fetchEndpoint;
      neonConfig.fetchFunction = previous.fetchFunction;
      await Promise.all(
        [...pools.values()].map(pool => pool.end().catch(() => undefined))
      );
      pools.clear();
    },
  };
  return active;
}
