import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { codeFilesUnder, TEST_FILE } from "../testing/moduleSpecifiers";

/**
 * Design § 7.5.4 : une opposition n'entre dans la boîte scellée du robot que
 * par les chemins du site prévus, chacun avec sa règle patient. Seuls ces
 * modules appellent prospectionHandOffInsert ou sealForHandOff ; aucun autre
 * code du site ne nomme prosp_suppression_inbox (ni l'objet drizzle, ni le
 * nom de la table dans un texte ou un gabarit SQL) ni ne scelle une adresse
 * lui-même.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const HANDOFF_MODULE = "server/prospectionAdmin/handoff.ts";

/** Les appelants permis : effacement RGPD, oppositions (ajout manuel), sources du site, droits, « Exclure ce contact ». */
const ALLOWED_CALLERS = [
  "server/personalDataAdmin.ts",
  "server/prospectionAdmin/oppositions.ts",
  "server/prospectionAdmin/siteOppositions.ts",
  "server/prospectionAdmin/rights.ts",
  "server/prospectionAdmin/exclusions.ts",
];

/** Le code du site, sans ses tests ni le code du robot. */
function siteCodeFiles(): string[] {
  return ["server", "shared", "client/src", "api", "scripts", "drizzle"]
    .flatMap(directory => codeFilesUnder(ROOT, directory))
    .filter(
      file =>
        !TEST_FILE.test(file) &&
        !file.startsWith("server/robot/") &&
        !file.includes("/legacy-mysql/")
    );
}

/** Les modules du site dont un texte peut nommer la table : sa définition et le module de transmission. */
const INBOX_TEXT_ALLOWED = ["drizzle/prospectionSchema.ts", HANDOFF_MODULE];

/** Les identifiants d'un fichier (hors commentaires et textes), ceux qu'il appelle, et ses textes (chaînes et gabarits). */
function identifiers(file: string) {
  const source = ts.createSourceFile(
    file,
    readFileSync(path.join(ROOT, file), "utf8"),
    ts.ScriptTarget.Latest,
    true
  );
  const named = new Set<string>();
  const called = new Set<string>();
  const texts: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) named.add(node.text);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression))
      called.add(node.expression.text);
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      texts.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { named, called, texts };
}

describe("transmission scellée : les seuls appelants du site", () => {
  const files = siteCodeFiles();
  const scanned = new Map(files.map(file => [file, identifiers(file)]));

  it("lit le code du site, effacement RGPD et module de transmission compris", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        HANDOFF_MODULE,
        "server/personalDataAdmin.ts",
        "server/exclusionHandoff.ts",
        "drizzle/prospectionSchema.ts",
      ])
    );
    expect(files.some(file => file.startsWith("server/robot/"))).toBe(false);
  });

  it("n’appelle prospectionHandOffInsert et sealForHandOff que depuis les modules listés", () => {
    for (const name of ["prospectionHandOffInsert", "sealForHandOff"]) {
      const users = files.filter(
        file => file !== HANDOFF_MODULE && scanned.get(file)!.named.has(name)
      );
      expect(
        users.filter(file => !ALLOWED_CALLERS.includes(file)),
        name
      ).toEqual([]);
    }
    // L'effacement RGPD l'appelle déjà ; les autres viennent avec la suite (I5, I6).
    expect(
      scanned
        .get("server/personalDataAdmin.ts")!
        .called.has("prospectionHandOffInsert")
    ).toBe(true);
  });

  it("n’écrit dans la boîte scellée et ne scelle que par le module de transmission", () => {
    const inboxUsers = files.filter(file =>
      scanned.get(file)!.named.has("prospSuppressionInbox")
    );
    expect(inboxUsers.sort()).toEqual(
      ["drizzle/prospectionSchema.ts", HANDOFF_MODULE].sort()
    );
    // Du SQL écrit à la main (sql`INSERT INTO prospection.prosp_suppression_inbox …`) passerait sans l'objet drizzle.
    const inboxTexts = files.filter(
      file =>
        !INBOX_TEXT_ALLOWED.includes(file) &&
        scanned
          .get(file)!
          .texts.some(text =>
            text.toLowerCase().includes("prosp_suppression_inbox")
          )
    );
    expect(inboxTexts).toEqual([]);
    // Témoin : les textes sont bien lus (le nom de la table dans sa définition).
    expect(
      scanned
        .get("drizzle/prospectionSchema.ts")!
        .texts.includes("prosp_suppression_inbox")
    ).toBe(true);
    const sealers = files.filter(file =>
      scanned.get(file)!.named.has("sealForRobot")
    );
    expect(sealers.sort()).toEqual(
      ["server/exclusionHandoff.ts", HANDOFF_MODULE].sort()
    );
  });
});
