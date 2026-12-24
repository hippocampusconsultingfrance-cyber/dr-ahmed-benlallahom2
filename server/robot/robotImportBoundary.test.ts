import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  TEST_FILE,
  codeFilesUnder,
  moduleSpecifiers,
  resolvedRepositoryPath,
} from "../testing/moduleSpecifiers";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * Design § 2, « Boundaries »: the robot's code imports only its own files,
 * the shared guardrails, the sealed hand-off, the prospection constants
 * and a short list of the site's helpers that hold no secret. Never the
 * site's database, environment, mail, payments, storage or AI. Its tests
 * may use test tools; its code may not.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** The robot's code: every non-test file it owns. */
function robotCodeFiles(): string[] {
  return [
    ...codeFilesUnder(ROOT, "server/robot"),
    ...codeFilesUnder(ROOT, "shared/prospection"),
    "server/exclusionHandoff.ts",
  ].filter(file => !TEST_FILE.test(file));
}

const ALLOWED_FILES: readonly RegExp[] = [
  /^server\/robot\//,
  /^server\/guardrails\/(?!.*\.test\.ts$)/,
  /^server\/exclusionHandoff\.ts$/,
  /^shared\/prospection\//,
  /^shared\/(?:csvSafe|legalIdentity|textInputCleaning|adminSearchFolding|parisTime)\.ts$/,
  /^drizzle\/prospectionSchema\.ts$/,
  /^server\/_core\/(?:secureReference|logError|scheduledJobMonitor|cronAuth)\.ts$/,
  /^server\/(?:processingDeadline|dbMutation|pdfExtractionSandbox|pdfVisibleText|documentDecompressionLimits|pdfStreamDictionaries)\.ts$/,
];
const ALLOWED_PACKAGES = [
  "ai",
  "drizzle-orm",
  "@neondatabase/serverless",
  "zod",
];
const BUILTINS = new Set(builtinModules);

/** The file a relative specifier loads, with the extensions TypeScript tries. */
function resolvedFile(fromFile: string, specifier: string): string {
  const target = resolvedRepositoryPath(fromFile, specifier)!;
  const candidates = [
    target,
    target.replace(/\.[cm]?js$/, ".ts"),
    `${target}.ts`,
    `${target}/index.ts`,
  ];
  return (
    candidates.find(candidate => {
      const full = path.join(ROOT, candidate);
      return existsSync(full) && statSync(full).isFile();
    }) ?? `${target}.ts`
  );
}

/** Why an import of the robot's code is refused, or null when it is allowed. */
function refusal(fromFile: string, specifier: string): string | null {
  if (specifier === "<computed>") return "computed specifier";
  if (resolvedRepositoryPath(fromFile, specifier) !== null) {
    const file = resolvedFile(fromFile, specifier);
    return ALLOWED_FILES.some(rule => rule.test(file))
      ? null
      : `repository file ${file}`;
  }
  if (specifier.startsWith("node:"))
    return BUILTINS.has(specifier.slice("node:".length))
      ? null
      : `unknown built-in ${specifier}`;
  if (BUILTINS.has(specifier)) return null;
  return ALLOWED_PACKAGES.some(
    name => specifier === name || specifier.startsWith(`${name}/`)
  )
    ? null
    : `package ${specifier}`;
}

describe("frontière des imports du robot (design § 2)", () => {
  const files = robotCodeFiles();

  it("lit tout le code du robot, sans ses tests", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "server/robot/config.ts",
        "server/robot/runtime.ts",
        "server/robot/urgentChannel.ts",
        "server/robot/vercel/handlers.ts",
        "server/robot/testing/noNetwork.ts",
        "shared/prospection/constants.ts",
        "shared/prospection/normalize.ts",
        "shared/prospection/webmailDomains.ts",
        "server/exclusionHandoff.ts",
      ])
    );
    expect(files.filter(file => TEST_FILE.test(file))).toEqual([]);
  });

  it("n’importe que ses propres fichiers, les aides autorisées du site, Node et les paquets autorisés", () => {
    const refused = files.flatMap(file =>
      moduleSpecifiers(file, readFileSync(path.join(ROOT, file), "utf8"))
        .map(specifier => ({ specifier, why: refusal(file, specifier) }))
        .filter(({ why }) => why !== null)
        .map(({ specifier, why }) => `${file}: "${specifier}" (${why})`)
    );
    expect(refused).toEqual([]);
  });

  it("refuse ce qu’il doit refuser", () => {
    const from = "server/robot/example.ts";
    expect(
      [
        "../db",
        "../_core/env",
        "../_core/notification",
        "../routers/admin",
        "../prospectionAdmin/status",
        "../../drizzle/schema",
        "../../shared/const",
        "stripe",
        "resend",
        "@clerk/backend",
        "@vercel/blob",
        "aim",
        "node:nope",
        "<computed>",
      ].filter(specifier => refusal(from, specifier) === null)
    ).toEqual([]);
    expect(
      [
        "./config",
        "./db/client",
        "../exclusionHandoff",
        "../guardrails/evidence",
        "../../shared/prospection/constants",
        "../../shared/csvSafe",
        "../../drizzle/prospectionSchema",
        "../_core/cronAuth",
        "../processingDeadline",
        "node:crypto",
        "crypto",
        "ai",
        "drizzle-orm/pg-core",
        "@neondatabase/serverless",
        "zod",
      ].filter(specifier => refusal(from, specifier) !== null)
    ).toEqual([]);
    expect(refusal("shared/prospection/x.ts", "../../server/db")).toBe(
      "repository file server/db.ts"
    );
  });
});
