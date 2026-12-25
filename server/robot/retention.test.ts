import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { RobotDb } from "./db/client";
import { purgeExpiredContacts } from "./retention";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * La purge des contacts au bout de leur conservation (design § 7.9) : un
 * effacement refusé par la base est compté et laissé, sans retenir les
 * autres ; la purge s'arrête au bout de son budget de temps ; la ligne de
 * journal purge_contacts est toujours écrite, avec les effacements et les
 * refus. Une base factice répond aux trois requêtes de la purge.
 */

const dialect = new PgDialect();

function fakeDb(expired: number[], refused: ReadonlySet<number>) {
  const erased: number[] = [];
  const journal: Array<Record<string, unknown>> = [];
  const db = {
    async execute(query: SQL) {
      const { sql: text, params } = dialect.sqlToQuery(query);
      if (text.includes("erase_contact")) {
        const id = Number(params[0]);
        if (refused.has(id)) throw new Error("contact_guard");
        erased.push(id);
        return { rows: [] };
      }
      if (text.includes("FROM prospection.prosp_contacts")) {
        // Les ids laissés (NOT IN) d'abord, la taille du lot (LIMIT) en dernier.
        const skipped = params.slice(0, -1).map(Number);
        return {
          rows: expired
            .filter(id => !erased.includes(id) && !skipped.includes(id))
            .slice(0, Number(params.at(-1)))
            .map(id => ({ id, reference: `CTC-${id}` })),
        };
      }
      if (text.includes("prosp_audit_logs")) {
        journal.push({
          action: params[2],
          metadata: JSON.parse(String(params.at(-1))) as unknown,
        });
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
  return { db: db as unknown as RobotDb, erased, journal };
}

describe("purge des contacts au bout de leur conservation", () => {
  it("compte un effacement refusé, continue avec les autres et écrit toujours son journal", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { db, erased, journal } = fakeDb([1, 2, 3, 4, 5], new Set([2]));
    await expect(purgeExpiredContacts(db, { batch: 2 })).resolves.toEqual({
      erased: 4,
      failed: 1,
      complete: true,
    });
    expect(erased).toEqual([1, 3, 4, 5]);
    expect(journal).toEqual([
      {
        action: "purge_contacts",
        metadata: { rows: 4, failed: 1, complete: false },
      },
    ]);
  });

  it("s'arrête au bout de son budget de temps et le dit au journal", async () => {
    const { db, erased, journal } = fakeDb([1, 2, 3, 4, 5], new Set());
    let clock = 0;
    const now = () => (clock += 10_000);
    await expect(
      purgeExpiredContacts(db, { now, budgetMs: 35_000, batch: 200 })
    ).resolves.toEqual({ erased: 2, failed: 0, complete: false });
    expect(erased).toEqual([1, 2]);
    expect(journal[0]?.metadata).toEqual({
      rows: 2,
      failed: 0,
      complete: false,
    });
  });
});
