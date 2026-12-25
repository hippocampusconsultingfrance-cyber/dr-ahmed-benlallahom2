import { sql } from "drizzle-orm";
import { rowsOf, type RobotDb } from "./client";

/**
 * Le rôle de la connexion du robot (design § 4.3), en une requête : refusé
 * dès qu'il peut plus que ce que prosp_worker accorde.
 *  - il possède une relation ou un schéma ;
 *  - il n'est pas membre direct de prosp_worker, ou il est membre de prosp_site ;
 *  - il est membre de neon_superuser (rôles de la console de Neon) ;
 *  - il est membre, directement ou non, avec ou sans héritage, d'un autre rôle
 *    que prosp_worker : les rôles prédéfinis (pg_execute_server_program,
 *    pg_read_server_files, pg_read_all_stats…) donnent des pouvoirs sur le
 *    serveur qu'aucun droit sur une table ne montre ;
 *  - il a SUPERUSER, CREATEROLE, CREATEDB, BYPASSRLS ou REPLICATION ;
 *  - il peut créer dans le schéma prospection ;
 *  - il a un droit sur une table hors de prospection, hors catalogues et hors
 *    objets d'une extension (pg_stat_statements est lisible par PUBLIC) ;
 *  - la base ne le reconnaît pas comme le robot (is_robot_role) : une
 *    connexion NOINHERIT, par exemple, serait traitée comme le site.
 * Un statement_timeout nul n'est qu'un avertissement.
 */

export type RoleCheckResult = {
  ok: boolean;
  /** Codes de refus : role_check_failed:<raison>. */
  codes: string[];
  warnings: string[];
};

type RoleCheckRow = {
  owns_objects: boolean;
  worker_member: boolean;
  site_member: boolean;
  neon_superuser: boolean;
  other_membership: boolean;
  attributes: boolean;
  schema_create: boolean;
  foreign_privilege: boolean;
  no_statement_timeout: boolean;
};

const REASONS: readonly (keyof RoleCheckRow)[] = [
  "owns_objects",
  "site_member",
  "neon_superuser",
  "other_membership",
  "attributes",
  "schema_create",
  "foreign_privilege",
];

export async function checkRobotRole(db: RobotDb): Promise<RoleCheckResult> {
  let row: RoleCheckRow | undefined;
  try {
    [row] = rowsOf<RoleCheckRow>(
      await db.execute(sql`
        WITH me AS (SELECT * FROM pg_catalog.pg_roles WHERE rolname = current_user)
        SELECT
          EXISTS (SELECT 1 FROM pg_catalog.pg_class c, me WHERE c.relowner = me.oid)
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n, me WHERE n.nspowner = me.oid) AS owns_objects,
          EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
                  JOIN pg_catalog.pg_roles g ON g.oid = m.roleid, me
                  WHERE m.member = me.oid AND g.rolname = 'prosp_worker') AS worker_member,
          CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'prosp_site')
               THEN pg_catalog.pg_has_role(current_user, 'prosp_site', 'MEMBER') ELSE false END AS site_member,
          CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'neon_superuser')
               THEN pg_catalog.pg_has_role(current_user, 'neon_superuser', 'MEMBER') ELSE false END AS neon_superuser,
          EXISTS (SELECT 1 FROM pg_catalog.pg_roles g, me
                  WHERE g.oid <> me.oid AND g.rolname NOT IN ('prosp_worker', 'prosp_site', 'neon_superuser')
                    AND pg_catalog.pg_has_role(me.oid, g.oid, 'MEMBER')) AS other_membership,
          (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication FROM me) AS attributes,
          CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'prospection')
               THEN pg_catalog.has_schema_privilege('prospection', 'CREATE') ELSE false END AS schema_create,
          EXISTS (
            SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
              AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'prospection')
              AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
              AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                              WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
              AND (pg_catalog.has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                   OR pg_catalog.has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
          ) AS foreign_privilege,
          pg_catalog.current_setting('statement_timeout') IN ('0', '0ms') AS no_statement_timeout`)
    );
  } catch {
    return { ok: false, codes: ["role_check_failed:unreadable"], warnings: [] };
  }
  if (!row)
    return { ok: false, codes: ["role_check_failed:unreadable"], warnings: [] };
  const codes = REASONS.filter(reason => row[reason]).map(
    reason => `role_check_failed:${reason}`
  );
  if (!row.worker_member) codes.unshift("role_check_failed:not_worker_member");
  if (codes.length === 0) {
    // La même identité que celle des déclencheurs (is_robot_role).
    try {
      const [identity] = rowsOf<{ robot: boolean }>(
        await db.execute(sql`SELECT prospection.is_robot_role() AS robot`)
      );
      if (identity?.robot !== true)
        codes.push("role_check_failed:not_recognised_as_robot");
    } catch {
      codes.push("role_check_failed:not_recognised_as_robot");
    }
  }
  return {
    ok: codes.length === 0,
    codes,
    warnings: row.no_statement_timeout ? ["statement_timeout_unset"] : [],
  };
}
