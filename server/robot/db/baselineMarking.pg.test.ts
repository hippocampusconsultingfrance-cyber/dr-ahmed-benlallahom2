import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useNoNetwork } from "../testing/noNetwork";
import {
  startTestPostgres,
  testPostgresPlan,
  type TestPostgres,
} from "../testing/postgres";
import {
  createRobotTestDb,
  migrateAs,
  type RobotTestDb,
} from "../testing/robotTestDb";

useNoNetwork();

/**
 * La recette qui marque la production comme migrée (drizzle/
 * MIGRATION_SOURCE_OF_TRUTH.md, « Utilisation de la baseline »), collée
 * telle quelle sur un vrai PostgreSQL : elle n'inscrit rien quand
 * drizzle.__drizzle_migrations a déjà une ligne ni quand un objet d'une
 * migration manque ; sinon elle inscrit exactement les lignes qu'aurait
 * écrites drizzle-kit migrate (même empreinte, même date), et
 * drizzle-kit migrate ne rejoue ensuite rien.
 */

const plan = testPostgresPlan();
const describePg =
  plan.kind === "missing" && !plan.required ? describe.skip : describe;

/** Le bloc SQL de la recette, tel que le propriétaire le colle dans l'éditeur SQL de Neon. */
function markingRecipe(): string {
  const guide = readFileSync(
    new URL("../../../drizzle/MIGRATION_SOURCE_OF_TRUTH.md", import.meta.url),
    "utf8"
  );
  const section = guide.slice(guide.indexOf("## Utilisation de la baseline"));
  const recipes = [...section.matchAll(/```sql\n([\s\S]*?)\n\s*```/g)]
    .map(match => match[1]!)
    .filter(block =>
      block.includes("INSERT INTO drizzle.__drizzle_migrations")
    );
  expect(recipes).toHaveLength(1);
  return recipes[0]!;
}

describePg(
  "marquer la production comme migrée (MIGRATION_SOURCE_OF_TRUTH.md)",
  { timeout: 180_000 },
  () => {
    let server: TestPostgres;
    let t: RobotTestDb;

    beforeAll(async () => {
      server = (await startTestPostgres(plan))!;
      t = await createRobotTestDb(server);
    }, 180_000);

    afterAll(async () => {
      await t?.close();
      await server?.stop();
    }, 60_000);

    const marked = async () =>
      (
        await t.owner.query<{ hash: string; created_at: string }>(
          "SELECT hash, created_at::text AS created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id"
        )
      ).rows;

    it("n'inscrit rien sur une base où drizzle-kit migrate a déjà tourné, puis, la table vide, les mêmes lignes que lui ; drizzle-kit migrate ne rejoue ensuite rien", async () => {
      // La base de test est migrée par le migrateur de drizzle : ses lignes font référence.
      const byDrizzle = await marked();
      expect(byDrizzle).toHaveLength(8);

      await expect(t.owner.query(markingRecipe())).rejects.toThrow(
        /drizzle\.__drizzle_migrations n'est pas vide : rien n'est inscrit/
      );
      expect(await marked()).toEqual(byDrizzle);

      await t.owner.query("DELETE FROM drizzle.__drizzle_migrations");
      await t.owner.query(markingRecipe());
      expect(await marked()).toEqual(byDrizzle);

      await migrateAs(t.urls.owner);
      expect(await marked()).toEqual(byDrizzle);
    });

    it("n'inscrit rien quand un objet d'une migration manque (index de 0004, schéma de 0006)", async () => {
      await t.owner.query("DELETE FROM drizzle.__drizzle_migrations");
      await t.owner.query(
        "ALTER INDEX client_brief_candidates_pair_unique RENAME TO client_brief_candidates_pair_unique_old"
      );
      await expect(t.owner.query(markingRecipe())).rejects.toThrow(
        /un objet de 0001 à 0007 manque : rien n'est inscrit/
      );
      expect(await marked()).toEqual([]);

      await t.owner.query(
        "ALTER INDEX client_brief_candidates_pair_unique_old RENAME TO client_brief_candidates_pair_unique"
      );
      await t.superuser.query("DROP SCHEMA prospection CASCADE");
      await expect(t.owner.query(markingRecipe())).rejects.toThrow(
        /un objet de 0001 à 0007 manque : rien n'est inscrit/
      );
      expect(await marked()).toEqual([]);
    });
  }
);
