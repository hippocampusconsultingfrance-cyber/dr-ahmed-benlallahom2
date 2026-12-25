import { readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Helpers of the tests that hold the boundaries between the site and the
 * prospection robot (design § 2): what a source imports, and which
 * variables of the environment it reads by name.
 */

/** Every module a source names: static and dynamic imports, re-exports, `import x = require()`, `require()` and `import("…")` types. */
export function moduleSpecifiers(fileName: string, source: string): string[] {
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
 * The names a source uses as names of variables: a property `X` read on
 * any object (`process.env.X`, `env.X`), a key `["X"]`, and any string
 * literal that is a name of this shape. `shape` selects the names.
 */
export function variableNamesUsed(
  fileName: string,
  source: string,
  shape: RegExp
): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest);
  const found = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && shape.test(node.name.text))
      found.add(node.name.text);
    if (ts.isStringLiteralLike(node) && shape.test(node.text))
      found.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found].sort();
}

/** Every file TypeScript or Node could load as code. */
export const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
export const TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The code files under `directory` (relative to `root`), recursively, as `/`-separated paths relative to `root`. */
export function codeFilesUnder(root: string, directory: string): string[] {
  return readdirSync(path.join(root, directory), {
    recursive: true,
    withFileTypes: true,
  })
    .filter(entry => entry.isFile() && SOURCE_FILE.test(entry.name))
    .map(entry =>
      path
        .relative(root, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join("/")
    )
    .sort();
}

/** The repository path a relative specifier names from `fromFile` (both `/`-separated, relative to the root), or null for a package or built-in. */
export function resolvedRepositoryPath(
  fromFile: string,
  specifier: string
): string | null {
  const relative =
    specifier === "." ||
    specifier === ".." ||
    specifier.startsWith("./") ||
    specifier.startsWith("../");
  return relative
    ? path.posix.normalize(
        path.posix.join(path.posix.dirname(fromFile), specifier)
      )
    : null;
}
