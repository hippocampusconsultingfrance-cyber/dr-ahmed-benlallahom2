import { and, eq, exists, inArray, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { clientBriefs } from "../../drizzle/schema";
import {
  prospSuppressionInbox,
  prospSuppressions,
} from "../../drizzle/prospectionSchema";
import { postgresErrorCode } from "../languageColumns";
import { createMemoryPg } from "./memoryPgProxy";

/**
 * Noms qualifiés par leur schéma (design § 10, I4) : drizzle écrit
 * `"prospection"."prosp_suppression_inbox"` et ses colonnes
 * `"prospection"."prosp_suppression_inbox"."status"`. Le double en mémoire
 * les lit, et refuse une table non inscrite comme PostgreSQL refuse une
 * relation absente (42P01), ce dont dépend le repli de l'effacement RGPD.
 */

const SEALED = `v1.${"A".repeat(43)}.${"B".repeat(16)}.${"C".repeat(24)}`;
const FINGERPRINT = "a".repeat(64);

function inboxRow(sourceRef: string) {
  return {
    sealedAddress: SEALED,
    scope: "email",
    reason: "erasure",
    origin: "site_erasure",
    sourceRef,
    requestedBy: "admin:owner",
  };
}

describe("memoryPgProxy : tables d'un schéma PostgreSQL", () => {
  it("insère, lit, modifie et supprime dans une table qualifiée", async () => {
    const memory = createMemoryPg([prospSuppressionInbox, prospSuppressions]);
    await memory.db
      .insert(prospSuppressionInbox)
      .values([inboxRow("BRIEF-1"), inboxRow("BRIEF-2")]);

    expect(
      memory.statements.map(statement => statement.sql).join("\n")
    ).toContain('insert into "prospection"."prosp_suppression_inbox"');
    const pending = await memory.db
      .select({
        id: prospSuppressionInbox.id,
        status: prospSuppressionInbox.status,
        attempts: prospSuppressionInbox.forwardAttempts,
      })
      .from(prospSuppressionInbox)
      .where(
        and(
          eq(prospSuppressionInbox.status, "pending"),
          isNull(prospSuppressionInbox.suppressionId)
        )
      );
    expect(pending).toEqual([
      { id: 1, status: "pending", attempts: 0 },
      { id: 2, status: "pending", attempts: 0 },
    ]);

    await memory.db
      .update(prospSuppressionInbox)
      .set({ status: "registered", suppressionId: 7 })
      .where(eq(prospSuppressionInbox.id, 1));
    await memory.db
      .delete(prospSuppressionInbox)
      .where(eq(prospSuppressionInbox.id, 2));
    expect(
      memory.rows(prospSuppressionInbox).map(row => [row.id, row.status])
    ).toEqual([[1, "registered"]]);
    // La clé du registre est schema.table, pour rows() comme pour seed().
    expect(memory.rows("prospection.prosp_suppression_inbox")).toHaveLength(1);
  });

  it("lit EXISTS et IN (SELECT …) entre tables qualifiées, et ON CONFLICT", async () => {
    const memory = createMemoryPg([prospSuppressionInbox, prospSuppressions]);
    memory.seed(prospSuppressions, [
      {
        reference: "OPP-AAAAAAAAAAAA",
        scope: "email",
        fingerprint: FINGERPRINT,
        reason: "erasure",
        origin: "site_erasure",
      },
    ]);
    const inserted = await memory.db
      .insert(prospSuppressions)
      .values({
        reference: "OPP-BBBBBBBBBBBB",
        scope: "email",
        fingerprint: FINGERPRINT,
        reason: "opposition",
        origin: "robot",
      })
      .onConflictDoNothing()
      .returning({ id: prospSuppressions.id });
    expect(inserted).toEqual([]);
    memory.seed(prospSuppressionInbox, [
      {
        ...dbColumns(inboxRow("BRIEF-1")),
        status: "registered",
        suppression_id: 1,
      },
    ]);

    const linked = await memory.db
      .select({ reference: prospSuppressions.reference })
      .from(prospSuppressions)
      .where(
        exists(
          memory.db
            .select({ id: prospSuppressionInbox.id })
            .from(prospSuppressionInbox)
            .where(
              eq(prospSuppressionInbox.suppressionId, prospSuppressions.id)
            )
        )
      );
    expect(linked).toEqual([{ reference: "OPP-AAAAAAAAAAAA" }]);

    const viaIn = await memory.db
      .select({ id: prospSuppressionInbox.id })
      .from(prospSuppressionInbox)
      .where(
        inArray(
          prospSuppressionInbox.suppressionId,
          memory.db
            .select({ id: prospSuppressions.id })
            .from(prospSuppressions)
            .where(eq(prospSuppressions.fingerprint, FINGERPRINT))
        )
      );
    expect(viaIn).toEqual([{ id: 1 }]);
  });

  it("une table non inscrite lève le code 42P01, y compris enveloppé par drizzle et dans un lot", async () => {
    const memory = createMemoryPg([clientBriefs]);
    const error = await memory.db
      .insert(prospSuppressionInbox)
      .values(inboxRow("BRIEF-1"))
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(error).toBeInstanceOf(Error);
    expect(postgresErrorCode(error)).toBe("42P01");

    const selectError = await memory.db
      .select()
      .from(prospSuppressions)
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(postgresErrorCode(selectError)).toBe("42P01");

    // Dans un lot, rien de ce qui précède l'instruction refusée ne reste.
    const batchError = await (
      memory.db as unknown as {
        batch: (queries: PromiseLike<unknown>[]) => Promise<unknown[]>;
      }
    )
      .batch([
        memory.db.insert(clientBriefs).values(briefValues()),
        memory.db.insert(prospSuppressionInbox).values(inboxRow("BRIEF-1")),
      ])
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(postgresErrorCode(batchError)).toBe("42P01");
    expect(memory.rows(clientBriefs)).toEqual([]);
  });

  it("garde les tables du site sans schéma sous leur seul nom", async () => {
    const memory = createMemoryPg([clientBriefs]);
    await memory.db.insert(clientBriefs).values(briefValues());
    expect(memory.rows("client_briefs")).toHaveLength(1);
    expect(memory.rows(clientBriefs)).toHaveLength(1);
  });
});

/** Les noms des colonnes de la base d'une ligne de la boîte scellée (pour seed). */
function dbColumns(row: ReturnType<typeof inboxRow>) {
  return {
    sealed_address: row.sealedAddress,
    scope: row.scope,
    reason: row.reason,
    origin: row.origin,
    source_ref: row.sourceRef,
    requested_by: row.requestedBy,
  };
}

function briefValues(): typeof clientBriefs.$inferInsert {
  return {
    briefId: "BRIEF-RGPD00000001",
    organizationName: "Clinique du Golfe",
    contactName: "Service RH",
    email: "rh.golfe@test.local",
    targetEnvironment: "Clinique privée",
    specialtyNeeded: "Anesthésie-réanimation",
    country: "Émirats arabes unis",
  };
}
