import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  codeFilesUnder,
  moduleSpecifiers,
  resolvedRepositoryPath,
  variableNamesUsed,
} from "../testing/moduleSpecifiers";

/**
 * Design § 2 and decision 9: the site and the robot share a repository,
 * never code at run time nor configuration. No file of the site imports
 * the robot's code (server/robot), and none reads one of the robot's
 * variables: the site's project holds none of them, and the robot's
 * secrets must never be needed to build or run the site.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const ROBOT_CODE = "server/robot/";
/** Built here so that this file names no variable of the robot itself. */
const ROBOT_VARIABLE = new RegExp(`^${["ROBOT", ""].join("_")}[A-Z0-9_]+$`);

/** The robot's own scripts, which run its code on a developer's machine or in its build. */
const ROBOT_SCRIPTS = new Set([
  "scripts/robot-dev.ts",
  "scripts/robot-handoff-keypair.ts",
  "scripts/stage-robot-bundle.mjs",
]);

function siteFiles(): string[] {
  return [
    ...["client/src", "server", "shared", "api", "e2e", "scripts", "drizzle"]
      .flatMap(directory => codeFilesUnder(ROOT, directory))
      .filter(file => !file.includes("/legacy-mysql/")),
    "vite.config.ts",
    "vitest.config.ts",
    "drizzle.config.ts",
    "playwright.e2e.config.ts",
    "eslint.config.js",
  ].filter(file => !file.startsWith(ROBOT_CODE) && !ROBOT_SCRIPTS.has(file));
}

/** The specifiers of a site file that load the robot's code. */
function robotImports(file: string, source: string): string[] {
  return moduleSpecifiers(file, source).filter(specifier => {
    const target = resolvedRepositoryPath(file, specifier);
    return target === null
      ? /(?:^|\/)server\/robot(?:\/|$)/.test(specifier)
      : target === "server/robot" || target.startsWith(ROBOT_CODE);
  });
}

describe("le site n’importe pas le robot et ne lit aucune de ses variables", () => {
  const files = siteFiles();

  it("lit tout le code du site, sans celui du robot", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "server/routers.ts",
        "server/_core/env.ts",
        "server/exclusionHandoff.ts",
        "shared/prospection/constants.ts",
        "client/src/App.tsx",
        "api/index.js",
        "server/prospectionAdmin/siteDoesNotImportRobot.test.ts",
      ])
    );
    expect(files.filter(file => file.startsWith(ROBOT_CODE))).toEqual([]);
  });

  it("n’importe aucun fichier de server/robot", () => {
    const found = files.flatMap(file =>
      robotImports(file, readFileSync(path.join(ROOT, file), "utf8")).map(
        specifier => `${file}: ${specifier}`
      )
    );
    expect(found).toEqual([]);
    // Reads every site file: close to vitest's 5 s default on a CI runner.
  }, 30_000);

  it("ne lit aucune variable du robot", () => {
    const found = files.flatMap(file =>
      variableNamesUsed(
        file,
        readFileSync(path.join(ROOT, file), "utf8"),
        ROBOT_VARIABLE
      ).map(name => `${file}: ${name}`)
    );
    expect(found).toEqual([]);
  }, 30_000);

  it("repère un import du robot et une variable du robot, sous chaque forme", () => {
    const variable = ["ROBOT", "DATABASE", "URL"].join("_");
    expect(
      robotImports(
        "server/routers/admin/prospection.ts",
        [
          'import { readRobotConfig } from "../../robot/config";',
          'export * from "../../robot";',
          'const lazy = await import("../../robot/runtime");',
          'import type { RobotConfig } from "../../../server/robot/config";',
          'import { sealForRobot } from "../../exclusionHandoff";',
          'import { SUPPRESSION_SCOPES } from "../../../shared/prospection/constants";',
          'import { robotish } from "../../robotish";',
        ].join("\n")
      )
    ).toEqual([
      "../../robot/config",
      "../../robot",
      "../../robot/runtime",
      "../../../server/robot/config",
    ]);
    expect(
      variableNamesUsed(
        "server/example.ts",
        `const a = process.env.${variable}; const b = env["${variable}_X"]; const c = "${variable}_Y"; const d = "ROBOTIQUE";`,
        ROBOT_VARIABLE
      )
    ).toEqual([variable, `${variable}_X`, `${variable}_Y`]);
  });
});
