import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CSV_CELL_REFUSED,
  EXCLUSION_BACKUP_CSV_SPEC,
  isRefusedCsvCell,
  OPPOSITIONS_CSV_SPEC,
  oppositionReasonOf,
  oppositionScopeOf,
  parseCsv,
  readCsv,
} from "../../shared/prospection/csv";
import {
  generateHandoffKeyPair,
  parseHandoffPrivateKey,
  sealForRobot,
} from "../exclusionHandoff";
import type { RobotDb } from "./db/client";
import {
  drainSuppressionInbox,
  ExclusionValueError,
  fingerprint,
  FORWARD_BACKOFF_MAX_MS,
  FORWARD_ESCALATION_ATTEMPTS,
  forwardBackoffMs,
  forwardFromInbox,
  normalizeExclusionValue,
} from "./exclusion";
import { createFakeSequencer } from "./sequencer/fake";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * La liste d'exclusion côté robot (design § 7.5.1) : l'empreinte, la forme
 * normalisée, le délai des essais de transmission et la lecture des
 * fichiers d'oppositions. Les chemins sur une base réelle sont dans
 * oppositions.pg.test.ts.
 */
const PEPPER = Buffer.from("0123456789abcdef0123456789abcdef");

describe("empreinte d'une exclusion", () => {
  it("vaut hex(HMAC-SHA256(poivre, « v1:portée:forme normalisée »))", () => {
    const expected = createHmac("sha256", PEPPER)
      .update("v1:email:jean.martin@clinique-exemple.test")
      .digest("hex");
    expect(
      fingerprint(PEPPER, "email", "  Jean.Martin@Clinique-Exemple.TEST ")
    ).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint(PEPPER, "domain", "Clinique-Exemple.test.")).toBe(
      createHmac("sha256", PEPPER)
        .update("v1:domain:clinique-exemple.test")
        .digest("hex")
    );
  });

  it("dépend de la portée et du poivre", () => {
    expect(fingerprint(PEPPER, "email", "a@clinique-exemple.test")).not.toBe(
      fingerprint(randomBytes(32), "email", "a@clinique-exemple.test")
    );
    expect(fingerprint(PEPPER, "domain", "clinique-exemple.test")).not.toBe(
      fingerprint(PEPPER, "email", "clinique-exemple.test@x.test")
    );
  });

  it("refuse un domaine de messagerie publique et une valeur mal formée", () => {
    expect(() => normalizeExclusionValue("domain", "Gmail.com")).toThrow(
      ExclusionValueError
    );
    // Une adresse sur une messagerie publique reste une exclusion d'adresse.
    expect(normalizeExclusionValue("email", "Une.Personne@gmail.com")).toBe(
      "une.personne@gmail.com"
    );
    expect(() => normalizeExclusionValue("email", "pas-une-adresse")).toThrow(
      expect.objectContaining({ code: "email_invalid" })
    );
  });
});

describe("délai des essais de transmission", () => {
  it("min(5 min, 30 s × 2^(essais-1)) ; le 5e échec déclenche l'escalade", () => {
    expect([1, 2, 3, 4, 5, 6, 12].map(forwardBackoffMs)).toEqual([
      30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000,
    ]);
    expect(FORWARD_BACKOFF_MAX_MS).toBe(300_000);
    expect(FORWARD_ESCALATION_ATTEMPTS).toBe(5);
  });
});

describe("lecture CSV (fichiers d'oppositions et sauvegarde de la liste)", () => {
  it("RFC 4180 : séparateur de l'en-tête, guillemets doublés, retour à la ligne dans une cellule, BOM, CRLF", () => {
    const parsed = parseCsv(
      '\uFEFFadresse;motif\r\n"a@x.test";"refus ""net"""\r\n\r\n"b@x.test";"sur\ndeux lignes"\r\n'
    );
    expect(parsed).toEqual({
      ok: true,
      separator: ";",
      records: [
        ["adresse", "motif"],
        ["a@x.test", 'refus "net"'],
        ["b@x.test", "sur\ndeux lignes"],
      ],
    });
    expect(parseCsv("adresse,motif\na@x.test,refus")).toMatchObject({
      ok: true,
      separator: ",",
    });
  });

  it("refuse un fichier trop gros, vide, ou aux guillemets mal placés, par un code", () => {
    expect(parseCsv("a".repeat(600_001))).toEqual({
      ok: false,
      code: "csv_too_large",
    });
    expect(parseCsv("\r\n\r\n")).toEqual({ ok: false, code: "csv_empty" });
    expect(parseCsv('adresse\n"a@x.test')).toEqual({
      ok: false,
      code: "csv_unterminated_quote",
    });
    expect(parseCsv('adresse\na"b@x.test"')).toEqual({
      ok: false,
      code: "csv_quote_misplaced",
    });
  });

  it("refuse une cellule qui commencerait une formule, y compris en pleine chasse", () => {
    for (const cell of [
      "=1+1",
      "+33",
      "-2",
      "@SOMME",
      "＝1",
      "﹢1",
      "\u200b=1",
      " =1",
    ])
      expect(isRefusedCsvCell(cell), cell).toBe(true);
    for (const cell of ["a@x.test", "clinique.test", "", "opposition"])
      expect(isRefusedCsvCell(cell), cell).toBe(false);
  });

  it("oppositions : colonnes reconnues sans casse ni accents, portée déduite, refus par ligne", () => {
    const read = readCsv(
      "Adresse;Portée;Motif;Commentaire\n" +
        "a@clinique.test;;refus;rappel\n" +
        "clinique-b.test;domaine;;\n" +
        "=HYPERLINK(1);;;\n" +
        "c@clinique.test;email;inconnu;\n" +
        // Des espaces autour des valeurs : lus sans eux ; un caractère invisible devant un signe : refusé.
        " d@clinique.test ; email ; refus ;\n" +
        "\u200b=1;;;\n" +
        // Une adresse peut commencer par « - » ou « + » ; une formule dans une autre colonne reste refusée.
        "-direction@clinique.test;;;\n" +
        "+accueil@clinique.test;;=1;\n",
      OPPOSITIONS_CSV_SPEC
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.ignoredColumns).toBe(1);
    expect(read.rows.map(row => [row.line, row.cells, row.refusal])).toEqual([
      [2, { address: "a@clinique.test", reason: "refus" }, null],
      [3, { address: "clinique-b.test", scope: "domaine" }, null],
      // L'adresse n'est jamais réécrite dans un tableur : pas de refus de formule (l'adresse la refusera).
      [4, { address: "=HYPERLINK(1)" }, null],
      [
        5,
        { address: "c@clinique.test", scope: "email", reason: "inconnu" },
        null,
      ],
      [
        6,
        { address: "d@clinique.test", scope: "email", reason: "refus" },
        null,
      ],
      [7, { address: "\u200b=1" }, null],
      [8, { address: "-direction@clinique.test" }, null],
      [
        9,
        { address: "+accueil@clinique.test", reason: "=1" },
        CSV_CELL_REFUSED,
      ],
    ]);
    expect(oppositionScopeOf(undefined, "a@clinique.test")).toBe("email");
    expect(oppositionScopeOf(undefined, "clinique.test")).toBe("domain");
    expect(oppositionScopeOf("Domaine", "clinique.test")).toBe("domain");
    expect(oppositionScopeOf("autre", "clinique.test")).toBeNull();
    expect(oppositionReasonOf(undefined)).toBe("opposition");
    expect(oppositionReasonOf("Retrait du consentement")).toBe(
      "consent_withdrawal"
    );
    expect(oppositionReasonOf("inconnu")).toBeNull();
  });

  it("refuse le fichier entier sans la colonne obligatoire ou avec une colonne en double", () => {
    expect(readCsv("nom;motif\nx;y", OPPOSITIONS_CSV_SPEC)).toEqual({
      ok: false,
      code: "csv_header_missing:address",
    });
    expect(
      readCsv("email;adresse\na@x.test;b@x.test", OPPOSITIONS_CSV_SPEC)
    ).toEqual({
      ok: false,
      code: "csv_header_duplicate:address",
    });
  });

  it("sauvegarde de la liste : empreintes seules, en-têtes français ou anglais", () => {
    const value = "a".repeat(64);
    const read = readCsv(
      `reference,scope,fingerprint,domain,reason,origin,source_ref\nOPP-ABCDEFGHJKLM,email,${value},,opposition,import,IMP-ABCDEFGHJKLM\n`,
      EXCLUSION_BACKUP_CSV_SPEC
    );
    expect(read).toMatchObject({
      ok: true,
      rows: [
        {
          line: 2,
          refusal: null,
          cells: {
            reference: "OPP-ABCDEFGHJKLM",
            scope: "email",
            fingerprint: value,
            reason: "opposition",
            origin: "import",
            sourceRef: "IMP-ABCDEFGHJKLM",
          },
        },
      ],
    });
    expect(
      readCsv("portée;empreinte;motif;origine\n", EXCLUSION_BACKUP_CSV_SPEC)
    ).toMatchObject({ ok: true, rows: [] });
  });
});

describe("une ligne en échec ne retient pas les suivantes", () => {
  const keys = generateHandoffKeyPair();
  const privateKey = parseHandoffPrivateKey(keys.privateKeyPkcs8);
  const sealed = (value: string) =>
    sealForRobot({ scope: "email", value }, keys.publicKeyX);

  /** Une base simulée : `rows` répond à la première requête qui lit des lignes ; les `failing` premiers lots échouent. */
  function stubDb(rows: unknown[], failing: number) {
    const dialect = new PgDialect();
    const executed: string[] = [];
    let answered = false;
    let batches = 0;
    const db = {
      execute(query: SQL) {
        const { sql: text } = dialect.sqlToQuery(query);
        executed.push(text);
        const reads = /^\s*SELECT|RETURNING/.test(text) && !answered;
        if (reads) answered = true;
        return Promise.resolve({ rows: reads ? rows : [], rowCount: 1 });
      },
      async batch(queries: unknown[]) {
        batches += 1;
        if (batches <= failing)
          throw new Error("Failed query", {
            cause: { code: "57014", message: "statement timeout" },
          });
        return queries.map(() => ({ rows: [] }));
      },
    };
    return { db: db as unknown as RobotDb, executed };
  }

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("vidage de la boîte : la ligne dont le lot échoue reste à reprendre, la suivante s'inscrit", async () => {
    const row = (id: number, value: string) => ({
      id,
      sealed_address: sealed(value),
      scope: "email",
      reason: "opposition",
      origin: "admin_manual",
      source_ref: null,
    });
    const { db } = stubDb(
      [row(1, "un@clinique.test"), row(2, "deux@clinique.test")],
      1
    );
    expect(
      await drainSuppressionInbox(db, {
        pepper: PEPPER,
        privateKey,
        now: () => Date.parse("2027-03-01T09:00:00Z"),
      })
    ).toEqual({ recorded: 1, unreadable: 0, failed: 1 });
  });

  it("transmission : une erreur de la base sur une ligne avance son échéance, la suivante est transmise", async () => {
    const row = (id: number, value: string) => ({
      id,
      sealed_address: sealed(value),
      scope: "email",
      forward_attempts: 0,
      suppression_id: id,
      reference: `OPP-AAAAAAAAAAA${id}`,
    });
    const sequencer = createFakeSequencer();
    const { db, executed } = stubDb(
      [row(1, "un@clinique.test"), row(2, "deux@clinique.test")],
      1
    );
    expect(
      await forwardFromInbox(db, sequencer, {
        privateKey,
        now: () => Date.parse("2027-03-01T09:00:00Z"),
      })
    ).toEqual({ forwarded: 1, failed: 1 });
    expect(sequencer.suppressionCount()).toBe(2);
    expect(
      executed.some(
        text =>
          text.includes("SET next_forward_at") &&
          !text.includes("forward_attempts =")
      )
    ).toBe(true);
  });
});
