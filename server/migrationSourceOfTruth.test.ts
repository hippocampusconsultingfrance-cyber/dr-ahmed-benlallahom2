import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as prospectionSchema from "../drizzle/prospectionSchema";
import * as schema from "../drizzle/schema";

const read = (relative: string) =>
  readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

type SnapshotTable = {
  name: string;
  columns: Record<string, { name: string; type: string; notNull: boolean }>;
  indexes: Record<string, unknown>;
};
type Snapshot = { dialect: string; tables: Record<string, SnapshotTable> };

function latestPgSnapshot(): Snapshot {
  const journal = JSON.parse(read("drizzle/pg/meta/_journal.json")) as {
    dialect: string;
    entries: { idx: number; tag: string }[];
  };
  expect(journal.dialect).toBe("postgresql");
  const last = [...journal.entries].sort((a, b) => b.idx - a.idx)[0];
  return JSON.parse(
    read(`drizzle/pg/meta/${String(last.idx).padStart(4, "0")}_snapshot.json`)
  ) as Snapshot;
}

const tablesOf = (module: Record<string, unknown>) =>
  Object.values(module)
    .filter((value): value is PgTable => value instanceof PgTable)
    .map(table => getTableConfig(table));

/** Les tables du site (drizzle/schema.ts). */
const siteTables = tablesOf(schema);
/** Toutes les tables que drizzle-kit suit : le site et le schéma prospection du robot. */
const allTables = [...siteTables, ...tablesOf(prospectionSchema)];
const snapshotKey = (table: (typeof allTables)[number]) =>
  `${table.schema ?? "public"}.${table.name}`;

/**
 * Les migrations publiées, figées : 0006 et 0007 (schéma prospection)
 * appliquées en production le 2026-12-28 ; 0000 à 0005, celles du site,
 * dont l'application en production reste à confirmer par les contrôles de
 * MIGRATION_SOURCE_OF_TRUTH.md (« Utilisation de la baseline »).
 */
const PRODUCTION_MIGRATIONS = [
  {
    tag: "0000_baseline",
    when: 1792174348887,
    sha256: "4bea432d702fa570656168b850c3c4d0edcc75021b824599082f09e4bec6975b",
  },
  {
    tag: "0001_appointment_invoices",
    when: 1792177809116,
    sha256: "c7c06b4f2430cacb24acfe10602fcd79050dc5db68ee0f046b2b30177b4da0fa",
  },
  {
    tag: "0002_language_columns",
    when: 1792937705446,
    sha256: "b6c5bb19ac92c7512b7a468111162d05e035ccd1849a8ae2b24e2a4bd3a5f423",
  },
  {
    tag: "0003_mission_shortlist_columns",
    when: 1792989524778,
    sha256: "af04859b4d2565fe1e05c54ec2e46bd868e7fb5daecf01abe7c3430428d7a09b",
  },
  {
    tag: "0004_integrity_constraints",
    when: 1793035571045,
    sha256: "5df06614727f1a5cef48227e98ad2866389c0264dc2eebd19063ce24ee1a2b4e",
  },
  {
    tag: "0005_country_codes",
    when: 1794141835459,
    sha256: "e38d320a4380b884bb6abf0f925b9165b677adf95b5bc0d295ea59a4ce432ecf",
  },
  {
    tag: "0006_prospection_schema",
    when: 1798154174914,
    sha256: "8838b124e3f845384cbb939c597b6fb492de8ae077b766ff2d1e52bbbc2b4b5b",
  },
  {
    tag: "0007_prospection_roles_rules",
    when: 1798154176089,
    sha256: "15cfdb8989f09132b3f2f9cc8196b31e12e64fc905f806b680edd9f7a446a321",
  },
] as const;

describe("source de vérité des migrations Drizzle (M32)", () => {
  it("fait écrire à drizzle-kit les migrations PostgreSQL dans drizzle/pg, depuis drizzle/schema.ts et drizzle/prospectionSchema.ts", async () => {
    const { default: config } = await import("../drizzle.config");
    expect(config).toMatchObject({
      schema: ["./drizzle/schema.ts", "./drizzle/prospectionSchema.ts"],
      out: "./drizzle/pg",
      dialect: "postgresql",
    });
  });

  it("isole l'historique MySQL, jamais lu par drizzle-kit", () => {
    const legacyJournal = JSON.parse(
      read("drizzle/legacy-mysql/meta/_journal.json")
    ) as { dialect: string };
    expect(legacyJournal.dialect).toBe("mysql");
    expect(read("drizzle/legacy-mysql/README.md")).toMatch(/NE PAS EXÉCUTER/);
    expect(existsSync(new URL("../drizzle/meta", import.meta.url))).toBe(false);
    expect(
      readdirSync(new URL("../drizzle", import.meta.url)).filter(name =>
        name.endsWith(".sql")
      )
    ).toEqual([]);
    expect(read("package.json")).not.toContain("db:push");
  });

  it("ne contient que du SQL PostgreSQL dans drizzle/pg", () => {
    const folder = new URL("../drizzle/pg/", import.meta.url);
    const files = readdirSync(folder).filter(name => name.endsWith(".sql"));
    expect(files[0]).toBe("0000_baseline.sql");
    for (const file of files) {
      const sql = readFileSync(new URL(file, folder), "utf8");
      expect(sql, file).not.toMatch(/AUTO_INCREMENT|\bENUM\(|MODIFY COLUMN|`/i);
    }
  });

  it("couvre chaque table et chaque colonne de drizzle/schema.ts (sinon : pnpm db:generate)", () => {
    const snapshot = latestPgSnapshot();
    expect(snapshot.dialect).toBe("postgresql");
    expect(siteTables.length).toBeGreaterThanOrEqual(36);

    const missing: string[] = [];
    for (const table of allTables) {
      const snapshotTable = snapshot.tables[snapshotKey(table)];
      if (!snapshotTable) {
        missing.push(table.name);
        continue;
      }
      const columns = new Set(
        Object.values(snapshotTable.columns).map(column => column.name)
      );
      for (const column of table.columns)
        if (!columns.has(column.name))
          missing.push(`${table.name}.${column.name}`);
      for (const index of table.indexes) {
        const name = index.config.name;
        if (name && !(name in snapshotTable.indexes))
          missing.push(`${table.name} index ${name}`);
      }
    }
    expect(
      missing,
      "drizzle/pg est en retard sur drizzle/schema.ts : lancer pnpm db:generate"
    ).toEqual([]);

    const extra = Object.keys(snapshot.tables).filter(
      name => !allTables.some(table => snapshotKey(table) === name)
    );
    expect(extra).toEqual([]);
  });

  it("0001 crée appointment_invoices de façon idempotente, avec le même DDL que l'application (B3)", async () => {
    const migration = read("drizzle/pg/0001_appointment_invoices.sql");
    const normalize = (text: string) =>
      text
        .replace(/--[^\n]*\n/g, "")
        .replace(/\s+/g, " ")
        .replace(/ ?statement-breakpoint ?/g, "")
        .replace(/;/g, "")
        .trim();
    expect(migration).not.toMatch(/CREATE (UNIQUE )?(TABLE|INDEX) "/);
    const { APPOINTMENT_INVOICE_DDL } = await import("./invoiceNumbering");
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const dialect = new PgDialect();
    const body = normalize(migration);
    for (const statement of APPOINTMENT_INVOICE_DDL)
      expect(body).toContain(normalize(dialect.sqlToQuery(statement).sql));
  });

  it("0002 ajoute la colonne language de façon idempotente, avec le même DDL que l'application (EN-01, EN-02)", async () => {
    const migration = read("drizzle/pg/0002_language_columns.sql");
    const normalize = (text: string) =>
      text
        .replace(/--[^\n]*\n/g, "")
        .replace(/\s+/g, " ")
        .replace(/ ?statement-breakpoint ?/g, "")
        .replace(/;/g, "")
        .trim();
    expect(migration).not.toMatch(/ADD COLUMN "/);
    const { LANGUAGE_COLUMN_DDL } = await import("./languageColumns");
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const dialect = new PgDialect();
    const body = normalize(migration);
    for (const statement of LANGUAGE_COLUMN_DDL)
      expect(body).toContain(normalize(dialect.sqlToQuery(statement).sql));
  });

  it("0003 ajoute confirmed_at et candidate_consent_at de façon idempotente, avec le même DDL que l'application (IA-02, RGPD-03)", async () => {
    const migration = read("drizzle/pg/0003_mission_shortlist_columns.sql");
    const normalize = (text: string) =>
      text
        .replace(/--[^\n]*\n/g, "")
        .replace(/\s+/g, " ")
        .replace(/ ?statement-breakpoint ?/g, "")
        .replace(/;/g, "")
        .trim();
    expect(migration).not.toMatch(/ADD COLUMN "/);
    const { MISSION_COLUMN_DDL } = await import("./languageColumns");
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const dialect = new PgDialect();
    const body = normalize(migration);
    expect(MISSION_COLUMN_DDL).toHaveLength(2);
    for (const statement of MISSION_COLUMN_DDL)
      expect(body).toContain(normalize(dialect.sqlToQuery(statement).sql));
    const journal = JSON.parse(read("drizzle/pg/meta/_journal.json")) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find(entry => entry.idx === 3)).toMatchObject({
      idx: 3,
      tag: "0003_mission_shortlist_columns",
    });
  });

  it("0004 pose chaque clé étrangère et CHECK du schéma NOT VALID puis VALIDATE, et ses index uniques sans supprimer de candidature (DATA-01, DATA-11)", () => {
    const migration = read("drizzle/pg/0004_integrity_constraints.sql");
    const statements = migration.split("--> statement-breakpoint");
    const constraints = siteTables.flatMap(table => [
      ...table.foreignKeys.map(key => key.getName()),
      ...table.checks.map(check => check.name),
    ]);
    expect(constraints.sort()).toEqual([
      "appointments_appointment_status_check",
      "appointments_payment_status_check",
      "candidate_documents_candidate_id_fk",
    ]);
    for (const name of constraints) {
      const added = statements.findIndex(statement =>
        new RegExp(`ADD CONSTRAINT ${name}\\b[^;]*NOT VALID;`).test(statement)
      );
      const validated = statements.findIndex(statement =>
        statement.trim().endsWith(`VALIDATE CONSTRAINT ${name};`)
      );
      expect(added, name).toBeGreaterThanOrEqual(0);
      expect(validated, name).toBeGreaterThan(added);
    }
    for (const name of [
      "client_brief_candidates_pair_unique",
      "cv_applications_submission_unique",
    ]) {
      expect(migration).toContain(`IF to_regclass('${name}') IS NULL THEN`);
      expect(migration).toContain(`CREATE UNIQUE INDEX ${name} ON`);
    }
    expect(migration).not.toMatch(/DELETE FROM cv_applications/i);
    const journal = JSON.parse(read("drizzle/pg/meta/_journal.json")) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find(entry => entry.idx === 4)).toMatchObject({
      idx: 4,
      tag: "0004_integrity_constraints",
    });
  });

  it("0005 change les noms de pays du diplôme en codes ISO par un seul UPDATE, sans toucher au schéma (EN-11)", async () => {
    const migration = read("drizzle/pg/0005_country_codes.sql");
    const statements = migration
      .replace(/--[^\n]*\n/g, "")
      .split(";")
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /^UPDATE cv_applications AS application SET diploma_country = country\.code\s+FROM \(VALUES/
    );
    expect(migration).not.toMatch(
      /\b(ALTER|CREATE|DROP|DELETE|INSERT|TRUNCATE)\b/i
    );

    const { countryCodeOf, WORLDWIDE_COUNTRY_CODES } =
      await import("../client/src/lib/countrySubmission");
    const pairs = [
      ...migration.matchAll(/\('((?:[^']|'')+)', '([A-Z]{2})'\)/g),
    ].map(([, name, code]) => ({ name: name.replace(/''/g, "'"), code }));
    // Compared as the UPDATE does, with lower() on both sides.
    expect(
      new Set(pairs.map(pair => pair.name.toLowerCase())).size,
      "un nom, un seul code"
    ).toBe(pairs.length);
    // Each country of the forms' list, under its French, English, German and Chinese names (one when they agree).
    expect(new Set(pairs.map(pair => pair.code))).toEqual(
      new Set(WORLDWIDE_COUNTRY_CODES)
    );
    expect(
      pairs
        .filter(pair => pair.code === "TN")
        .map(pair => pair.name)
        .sort()
    ).toEqual(["Tunesien", "Tunisia", "Tunisie", "突尼斯"]);
    expect(
      pairs.filter(pair => pair.code === "CI").map(pair => pair.name)
    ).toEqual(expect.arrayContaining(["Côte d’Ivoire", "Côte d'Ivoire"]));
    // The site reads the codes the migration writes and never gives a name another code than it does.
    for (const { name, code } of pairs)
      expect([code, null], name).toContain(countryCodeOf(name));

    const journal = JSON.parse(read("drizzle/pg/meta/_journal.json")) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.at(-1)).toMatchObject({
      idx: 7,
      tag: "0007_prospection_roles_rules",
    });
    const withoutIds = (file: string) => {
      const {
        id: _id,
        prevId: _prevId,
        ...snapshot
      } = JSON.parse(read(file)) as Record<string, unknown>;
      return snapshot;
    };
    expect(withoutIds("drizzle/pg/meta/0005_snapshot.json")).toEqual(
      withoutIds("drizzle/pg/meta/0004_snapshot.json")
    );
  });

  it("fige les migrations publiées (0000 à 0007) : même contenu, même date de journal", () => {
    // Publiées, et pour 0006 puis 0007 appliquées en production le 2026-12-28 :
    // un changement passe par une nouvelle migration, jamais par la retouche de l'une d'elles.
    // L'empreinte est celle que drizzle-kit migrate inscrit dans
    // drizzle.__drizzle_migrations (SHA-256 du fichier), la date celle du journal.
    const journal = JSON.parse(read("drizzle/pg/meta/_journal.json")) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    const applied = journal.entries
      .filter(entry => entry.idx <= 7)
      .map(entry => ({
        tag: entry.tag,
        when: entry.when,
        sha256: createHash("sha256")
          .update(read(`drizzle/pg/${entry.tag}.sql`))
          .digest("hex"),
      }));
    expect(applied).toEqual(PRODUCTION_MIGRATIONS);
  });

  it("donne, pour marquer la production comme migrée, une ligne par migration (0000 à 0007), avec son empreinte et sa date écrites en toutes lettres", () => {
    const guide = read("drizzle/MIGRATION_SOURCE_OF_TRUTH.md");
    const section = guide.slice(guide.indexOf("## Utilisation de la baseline"));
    const rows = [
      ...section.matchAll(
        /\('([0-9a-f]{64})', (\d+)\)[,;] -- ([0-9a-z_]+)\.sql/g
      ),
    ].map(match => ({
      tag: match[3],
      when: Number(match[2]),
      sha256: match[1],
    }));
    expect(rows).toEqual(PRODUCTION_MIGRATIONS);
    // Aucune empreinte à recopier à la main.
    expect(section).not.toMatch(/<sha256/);
  });

  it("n'inscrit rien si drizzle.__drizzle_migrations a déjà une ligne, ni si un objet de 0001 à 0007 manque : la vérification et l'insertion forment une seule instruction", () => {
    const guide = read("drizzle/MIGRATION_SOURCE_OF_TRUTH.md");
    const section = guide.slice(guide.indexOf("## Utilisation de la baseline"));
    const block = section.slice(
      section.indexOf("DO $$"),
      section.indexOf("END $$;")
    );
    const insert = block.indexOf("INSERT INTO drizzle.__drizzle_migrations");
    expect(insert).toBeGreaterThan(0);
    expect(
      block.indexOf("IF EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations)")
    ).toBeGreaterThan(0);
    expect(
      block.indexOf("IF EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations)")
    ).toBeLessThan(insert);
    expect(block.match(/RAISE EXCEPTION/g)).toHaveLength(2);
    // Plus de « SELECT count(*) » à lire après coup, ni de BEGIN … COMMIT qui insère quoi qu'il rende.
    expect(section).not.toMatch(/^\s*(BEGIN|COMMIT);/m);
    // Comportement sur un vrai PostgreSQL : server/robot/db/baselineMarking.pg.test.ts.
  });

  it("la baseline crée les 36 tables du schéma", () => {
    const baseline = read("drizzle/pg/0000_baseline.sql");
    const created = [...baseline.matchAll(/CREATE TABLE "([a-z_]+)"/g)].map(
      match => match[1]
    );
    expect(created).toHaveLength(36);
    expect(created).toEqual(
      expect.arrayContaining([
        "appointments",
        "cv_applications",
        "candidate_documents",
        "users",
      ])
    );
  });
});
