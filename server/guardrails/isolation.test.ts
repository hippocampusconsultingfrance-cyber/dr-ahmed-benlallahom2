import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The guardrails are shared by the site and the robot, two processes that
 * import nothing of each other (design § 2): they import only Node's own
 * modules and each other, never a package, a site module or the robot's.
 * Their tests may import more.
 */

const GUARDRAILS = import.meta.dirname;

/** Every module a source names: static and dynamic imports, re-exports, `import x = require()`, `require()` and `import("…")` types. */
function moduleSpecifiers(fileName: string, source: string) {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      found.push(node.moduleSpecifier.text);
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    )
      found.push(node.moduleReference.expression.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    ) {
      const [first] = node.arguments;
      found.push(
        first && ts.isStringLiteralLike(first) ? first.text : "<computed>"
      );
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      found.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * The modules a guardrail may not import: neither a Node built-in nor a file
 * of server/guardrails, at any depth (a relative path is read from the file
 * that names it).
 */
function forbiddenImports(fileName: string, source: string) {
  return moduleSpecifiers(fileName, source).filter(specifier => {
    if (specifier.startsWith("node:")) return !isBuiltin(specifier);
    if (!specifier.startsWith("./") && !specifier.startsWith("../"))
      return true;
    const target = path.relative(
      GUARDRAILS,
      path.resolve(path.dirname(fileName), specifier)
    );
    return (
      target === "" ||
      target.split(path.sep)[0] === ".." ||
      path.isAbsolute(target)
    );
  });
}

/** Every file TypeScript or Node could load as code. */
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /\.test\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The source files under `root`, in its subfolders too, but the tests (and their snapshots, which are not code). */
function sourceFiles(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(
      entry =>
        entry.isFile() &&
        SOURCE_FILE.test(entry.name) &&
        !TEST_FILE.test(entry.name)
    )
    .map(entry => path.join(entry.parentPath, entry.name))
    .sort();
}

const sources = sourceFiles(GUARDRAILS);

describe("isolement des garde-fous partagés (server/guardrails)", () => {
  it("lit les deux modules partagés", () => {
    expect(sources.map(file => path.relative(GUARDRAILS, file))).toEqual(
      expect.arrayContaining(["evidence.ts", "externalText.ts"])
    );
  });

  it("n’importe que les modules de Node et les autres garde-fous", () => {
    for (const file of sources)
      expect([
        path.relative(GUARDRAILS, file),
        forbiddenImports(file, readFileSync(file, "utf8")),
      ]).toEqual([path.relative(GUARDRAILS, file), []]);
  });

  it("lit aussi les sous-dossiers et chaque extension de code, sans les tests", () => {
    const root = mkdtempSync(path.join(tmpdir(), "guardrails-"));
    try {
      mkdirSync(path.join(root, "web", "deep"), { recursive: true });
      mkdirSync(path.join(root, "__snapshots__"));
      mkdirSync(path.join(root, "folder.ts"));
      for (const name of [
        "evidence.ts",
        "evidence.test.ts",
        "view.tsx",
        "notes.md",
        "web/reader.mts",
        "web/legacy.cts",
        "web/deep/plain.js",
        "web/deep/module.mjs",
        "web/deep/common.cjs",
        "web/deep/page.test.mts",
        "__snapshots__/evidence.test.ts.snap",
      ])
        writeFileSync(path.join(root, name), "");
      expect(
        sourceFiles(root).map(file =>
          path.relative(root, file).split(path.sep).join("/")
        )
      ).toEqual([
        "evidence.ts",
        "view.tsx",
        "web/deep/common.cjs",
        "web/deep/module.mjs",
        "web/deep/plain.js",
        "web/legacy.cts",
        "web/reader.mts",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lit chaque chemin relatif depuis le fichier qui le nomme, à toute profondeur", () => {
    expect(
      forbiddenImports(
        path.join(GUARDRAILS, "web", "leak.ts"),
        [
          'import { locateQuote } from "../evidence";',
          'import { visibleText } from "./visibleText";',
          'import { getDb } from "../../db";',
          'import { config } from "../../robot/config";',
          'import { other } from "../../guardrailsCopy/evidence";',
        ].join("\n")
      )
    ).toEqual([
      "../../db",
      "../../robot/config",
      "../../guardrailsCopy/evidence",
    ]);
  });

  it("repère tout autre import, sous chacune de ses formes", () => {
    const file = path.join(GUARDRAILS, "example.ts");
    expect(
      forbiddenImports(
        file,
        [
          'import { randomBytes } from "node:crypto";',
          'import { normalizeEvidenceText } from "./evidence";',
          'import { getDb } from "../db";',
          'import { z } from "zod";',
          'import crypto from "crypto";',
          'export { sql } from "drizzle-orm";',
          'import fs = require("fs-extra");',
          'const robot = await import("../robot/config");',
          'const legacy = require("../recruitmentAnalysis");',
          "const computed = require(name);",
          'type Schema = import("../../drizzle/schema").CvApplication;',
          'import "./nested/inner";',
          'import { same } from "../guardrails/externalText";',
          'import { parent } from "..";',
          'import { folder } from "./";',
          'import { missing } from "node:not-a-module";',
        ].join("\n")
      )
    ).toEqual([
      "../db",
      "zod",
      "crypto",
      "drizzle-orm",
      "fs-extra",
      "../robot/config",
      "../recruitmentAnalysis",
      "<computed>",
      "../../drizzle/schema",
      "..",
      "./",
      "node:not-a-module",
    ]);
  });
});
