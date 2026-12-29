import { spawnSync } from "node:child_process";
import { builtinModules } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Metafile } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * Design § 2 and § 3.1: the robot ships as one self-contained bundle,
 * written by `pnpm build:robot`. It must hold none of the site's secrets
 * paths (database, environment, mail, payments, storage, candidates, the
 * site's AI) nor the site's admin code, and Node must load it.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** The esbuild command of `pnpm build:robot`, read from package.json. */
function robotBuildCommand() {
  const script: string = JSON.parse(
    readFileSync(path.join(ROOT, "package.json"), "utf8")
  ).scripts["build:robot"];
  return {
    script,
    entry: /^esbuild (\S+)/.exec(script)?.[1],
    banner: /--banner:js="([^"]+)"/.exec(script)?.[1],
    outfile: /--outfile=(\S+)/.exec(script)?.[1],
    externals: [...script.matchAll(/--external:(\S+)/g)].map(match => match[1]),
  };
}

/**
 * Repository files whose presence in the bundle would carry the site into
 * the robot. Each rule matches at least one file of the repository (checked below), so
 * a misspelt or moved path cannot turn a rule off.
 */
const FORBIDDEN_INPUTS = [
  /^server\/db\.ts$/,
  /^server\/_core\/env\.ts$/,
  /^server\/_core\/notifications?\.ts$/,
  /^server\/_core\/resendDelivery\.ts$/,
  /^server\/_core\/llm\.ts$/,
  /^server\/storage\.ts$/,
  /^server\/candidateSecurity\.ts$/,
  /^server\/candidateDocumentEncryption\.ts$/,
  /^server\/recruitmentAnalysis\.ts$/,
  /^drizzle\/schema\.ts$/,
  /^server\/routers(?:\.ts$|\/)/,
  /^server\/prospectionAdmin\//,
  /^server\/robot\/testing\//,
  /\.test\.ts$/,
];
const FORBIDDEN_PACKAGES = ["stripe", "resend", "@clerk/", "@vercel/blob"];

/** The repository's files (tracked, or new and not ignored), as paths from its root. */
function repositoryFiles(): string[] {
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: ROOT,
      encoding: "utf8",
    }
  );
  expect(listed.status).toBe(0);
  return listed.stdout.split("\0").filter(Boolean);
}

/** The paths the robot's Ignored Build Step compares (ROBOT_PATHS of its script, the ignoreCommand of deploy/robot/vercel.json). */
function ignoreCommandPaths(): string[] {
  const list = /const ROBOT_PATHS = \[([^\]]*)\];/.exec(
    readFileSync(
      path.join(ROOT, "scripts", "robot-ignored-build-step.mjs"),
      "utf8"
    )
  )?.[1];
  expect(list).toBeDefined();
  return [...list!.matchAll(/"([^"]+)"/g)].map(match => match[1]!);
}

const packageOf = (input: string) =>
  /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(
    input.replace(/^.*node_modules\/\.pnpm\/[^/]+\//, "")
  )?.[1] ?? null;

let metafile: Metafile;
let code: string;

beforeAll(async () => {
  const { entry, banner, outfile, externals } = robotBuildCommand();
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [entry!],
    platform: "node",
    target: "node22",
    bundle: true,
    format: "esm",
    external: externals,
    banner: { js: banner! },
    outfile: outfile!,
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  metafile = result.metafile;
  code = result.outputFiles[0]!.text;
}, 30_000);

describe("bundle du robot (pnpm build:robot → dist/robot/handlers.mjs)", () => {
  it("se construit comme le prévoit le design : un seul fichier ESM pour Node 22, pdf-parse à part", () => {
    const { script, entry, banner, outfile, externals } = robotBuildCommand();
    expect(entry).toBe("server/robot/vercel/handlers.ts");
    expect(outfile).toBe("dist/robot/handlers.mjs");
    expect(script).toContain(
      "--platform=node --target=node22 --bundle --format=esm"
    );
    expect(script).not.toMatch(/--minify|--packages=external/);
    expect(externals).toEqual(["pdf-parse"]);
    expect(banner).toBe(
      "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
    );
  });

  it("ne contient aucun fichier du site interdit au robot", () => {
    const inputs = Object.keys(metafile.inputs);
    expect(inputs).toContain("server/robot/vercel/handlers.ts");
    expect(
      inputs.filter(input => FORBIDDEN_INPUTS.some(rule => rule.test(input)))
    ).toEqual([]);
  });

  it("garde des règles d’exclusion qui visent chacune un fichier du dépôt", () => {
    const files = repositoryFiles();
    expect(files).toContain("server/_core/resendDelivery.ts");
    expect(
      FORBIDDEN_INPUTS.filter(rule => !files.some(file => rule.test(file))).map(
        String
      )
    ).toEqual([]);
  });

  it("redéploie le robot pour tout commit qui touche un fichier de son bundle (ignoreCommand)", () => {
    const paths = ignoreCommandPaths();
    const covered = (input: string) =>
      paths.some(entry => input === entry || input.startsWith(`${entry}/`));
    const repositoryInputs = Object.keys(metafile.inputs).filter(
      input => packageOf(input) === null
    );
    expect(repositoryInputs).toEqual(
      expect.arrayContaining([
        "server/_core/cronAuth.ts",
        "server/processingDeadline.ts",
      ])
    );
    expect(repositoryInputs.filter(input => !covered(input))).toEqual([]);
    // Packages come from the lockfile, which the command watches too.
    expect(paths).toEqual(
      expect.arrayContaining(["package.json", "pnpm-lock.yaml"])
    );
  });

  it("ne contient ni stripe, ni resend, ni @clerk/*, ni @vercel/blob", () => {
    const packages = Object.keys(metafile.inputs)
      .map(packageOf)
      .filter((name): name is string => name !== null);
    expect(
      packages.filter(name =>
        FORBIDDEN_PACKAGES.some(
          forbidden => name === forbidden || name.startsWith(forbidden)
        )
      )
    ).toEqual([]);
  });

  it("reconnaît le paquet d’un fichier installé par pnpm", () => {
    expect(
      [
        "node_modules/.pnpm/stripe@1.0.0/node_modules/stripe/esm/index.js",
        "node_modules/.pnpm/@clerk+backend@1.0.0/node_modules/@clerk/backend/dist/index.mjs",
        "node_modules/@vercel/blob/dist/index.js",
        "server/robot/config.ts",
      ].map(packageOf)
    ).toEqual(["stripe", "@clerk/backend", "@vercel/blob", null]);
  });

  it("ne laisse au chargement que des modules de Node et pdf-parse", () => {
    const builtins = new Set(builtinModules);
    const externals = Object.values(metafile.outputs).flatMap(output =>
      output.imports.filter(entry => entry.external).map(entry => entry.path)
    );
    expect(externals.length).toBeGreaterThan(0);
    expect(
      externals.filter(
        specifier =>
          !(
            specifier === "pdf-parse" ||
            (specifier.startsWith("node:") &&
              builtins.has(specifier.slice("node:".length))) ||
            builtins.has(specifier)
          )
      )
    ).toEqual([]);
  });

  it("passe node --check, et Node le charge avec ses six gestionnaires", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "robot-bundle-"));
    try {
      const bundle = path.join(directory, "dist", "robot", "handlers.mjs");
      mkdirSync(path.dirname(bundle), { recursive: true });
      writeFileSync(bundle, code);
      const check = spawnSync(process.execPath, ["--check", bundle], {
        encoding: "utf8",
      });
      expect(check.stderr).toBe("");
      expect(check.status).toBe(0);

      // Loaded by Node itself, outside Vitest, with an empty environment: no request, no network.
      const script = `const module = await import(${JSON.stringify(pathToFileURL(bundle).href)}); console.log(Object.keys(module).sort().join(","));`;
      const run = spawnSync(
        process.execPath,
        ["--input-type=module", "--eval", script],
        { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } }
      );
      expect(run.stderr).toBe("");
      expect(run.stdout.trim()).toBe(
        "createRobotHandlers,dailyGET,healthGET,stopPOST,tickGET,webhookPOST,workGET"
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
