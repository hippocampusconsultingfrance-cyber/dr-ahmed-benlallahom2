import { neon } from "@neondatabase/serverless";
import { drizzle, type NeonHttpDatabase } from "drizzle-orm/neon-http";
import { keepPasswordOutOfLogs } from "../../_core/logError";
import { secureReference } from "../../_core/secureReference";
import { connectionStringProblem } from "../../guardrails/connectionString";
import {
  REFERENCE_PREFIXES,
  REFERENCE_RANDOM_LENGTH,
} from "../../../shared/prospection/constants";

/**
 * La base du robot (design § 6.1) : drizzle sur le pilote HTTP de Neon,
 * connecté avec le rôle du robot (prosp_robot, membre de prosp_worker
 * seulement). Rien d'autre du site n'est importé.
 */
export type RobotDb = NeonHttpDatabase;

/** Fabrique de la base : la vraie en production, celle d'un test sinon. */
export type RobotDbFactory = (url: string) => RobotDb;

export const createRobotDb: RobotDbFactory = url => {
  keepPasswordOutOfLogs(url);
  // neon() accepte toute chaîne depuis la 1.2 et ne la refuse qu'à la première
  // requête, en la répétant : vérifiée d'abord, une chaîne invalide fait encore
  // refuser le client aussitôt (« database client refused », sans elle).
  const problem = connectionStringProblem(url);
  if (problem) throw new Error(problem);
  return drizzle({ client: neon(url) });
};

/** Une référence publique (CTC-…, ALR-…) : 12 caractères tirés comme ceux du site. */
export function newReference(
  prefix: (typeof REFERENCE_PREFIXES)[number]
): string {
  return secureReference(prefix, REFERENCE_RANDOM_LENGTH);
}

/**
 * L'erreur de PostgreSQL derrière une erreur de requête (drizzle enveloppe
 * celle du pilote dans `cause`) : son code SQLSTATE (40P01 : interblocage)
 * et son message (`send_refused:general_stop`…), ou null.
 */
export function databaseError(
  error: unknown
): { code: string; message: string } | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object" || current === null) return null;
    const { code, message } = current as { code?: unknown; message?: unknown };
    if (
      typeof code === "string" &&
      /^[0-9A-Z]{5}$/.test(code) &&
      typeof message === "string"
    )
      return { code, message };
    current = "cause" in current ? current.cause : null;
  }
  return null;
}

/** Les lignes d'un `db.execute` (le pilote HTTP rend `{ rows }`). */
export function rowsOf<Row>(result: unknown): Row[] {
  if (result && typeof result === "object" && "rows" in result)
    return (result as { rows: Row[] }).rows;
  return Array.isArray(result) ? (result as Row[]) : [];
}
