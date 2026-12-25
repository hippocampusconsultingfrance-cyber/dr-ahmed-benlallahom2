import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isForbiddenVariable } from "./config";
import { useNoNetwork } from "./testing/noNetwork";
import * as handlers from "./vercel/handlers";

useNoNetwork();

/**
 * Design § 3.2: the robot's Vercel project, Root Directory deploy/robot, in
 * its own team (decision 9). Its configuration is pinned here as a whole;
 * the site's root vercel.json is pinned by its own tests and never names
 * the robot.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const DEPLOY = path.join(ROOT, "deploy", "robot");
const STAGE_SCRIPT = "scripts/stage-robot-bundle.mjs";

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

const EXPECTED_CONFIG = {
  $schema: "https://openapi.vercel.sh/vercel.json",
  framework: null,
  installCommand: "cd ../.. && pnpm install --frozen-lockfile",
  buildCommand:
    "cd ../.. && pnpm run build:robot && node scripts/stage-robot-bundle.mjs",
  outputDirectory: "public",
  regions: ["fra1"],
  functions: {
    "api/tick.mjs": { maxDuration: 60 },
    "api/health.mjs": { maxDuration: 10 },
    "api/sequencer-webhook.mjs": { maxDuration: 30 },
    "api/stop.mjs": { maxDuration: 30 },
    "api/work.mjs": { maxDuration: 300 },
    "api/daily.mjs": { maxDuration: 300 },
  },
  crons: [
    { path: "/api/tick", schedule: "* * * * *" },
    { path: "/api/work", schedule: "*/10 * * * *" },
    { path: "/api/daily", schedule: "10 5 * * *" },
  ],
  ignoreCommand:
    "cd ../.. && git diff --quiet HEAD^ HEAD -- server/robot server/guardrails server/exclusionHandoff.ts server/_core/secureReference.ts server/_core/logError.ts server/_core/scheduledJobMonitor.ts server/_core/cronAuth.ts server/processingDeadline.ts server/dbMutation.ts server/pdfExtractionSandbox.ts server/pdfVisibleText.ts server/documentDecompressionLimits.ts server/pdfStreamDictionaries.ts shared drizzle/prospectionSchema.ts drizzle/pg deploy/robot scripts/stage-robot-bundle.mjs package.json pnpm-lock.yaml",
  headers: [
    {
      source: "/(.*)",
      headers: [
        { key: "Cache-Control", value: "no-store" },
        { key: "X-Robots-Tag", value: "noindex, nofollow" },
      ],
    },
  ],
};

/** Each function of deploy/robot/api and the handler of the bundle it serves. */
const FUNCTIONS = {
  "api/tick.mjs": { exported: "tickGET", method: "GET" },
  "api/work.mjs": { exported: "workGET", method: "GET" },
  "api/daily.mjs": { exported: "dailyGET", method: "GET" },
  "api/health.mjs": { exported: "healthGET", method: "GET" },
  "api/sequencer-webhook.mjs": { exported: "webhookPOST", method: "POST" },
  "api/stop.mjs": { exported: "stopPOST", method: "POST" },
} as const;

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(
      entry =>
        entry.isFile() &&
        !path.relative(DEPLOY, entry.parentPath).startsWith("_bundle")
    )
    .map(entry => path.join(entry.parentPath, entry.name));
}

describe("projet Vercel du robot (deploy/robot)", () => {
  const config = JSON.parse(read("deploy/robot/vercel.json"));

  it("garde la configuration du design : fra1, installation figée, build du robot, trois tâches, aucune indexation", () => {
    expect(config).toEqual(EXPECTED_CONFIG);
  });

  it("ne reconstruit que pour un commit qui touche le robot ou ses dépendances", () => {
    const paths = config.ignoreCommand.split(" -- ")[1].split(" ");
    // The site's helpers in the bundle too (robotBundle.test.ts checks every input).
    for (const file of [
      "server/robot",
      "server/exclusionHandoff.ts",
      "server/_core/cronAuth.ts",
      "server/_core/scheduledJobMonitor.ts",
      "shared",
      "deploy/robot",
      STAGE_SCRIPT,
      "package.json",
      "pnpm-lock.yaml",
    ])
      expect(paths).toContain(file);
  });

  it("sert chaque fonction par une seule ligne qui ré-exporte le gestionnaire du bundle", () => {
    expect(Object.keys(config.functions).sort()).toEqual(
      Object.keys(FUNCTIONS).sort()
    );
    expect(readdirSync(path.join(DEPLOY, "api")).sort()).toEqual(
      Object.keys(FUNCTIONS)
        .map(file => path.basename(file))
        .sort()
    );
    for (const [file, { exported, method }] of Object.entries(FUNCTIONS)) {
      expect(read(`deploy/robot/${file}`), file).toBe(
        `export { ${exported} as ${method} } from "../_bundle/handlers.mjs";\n`
      );
      expect(typeof handlers[exported], exported).toBe("function");
    }
  });

  it("planifie chaque passe sur une fonction GET qui existe", () => {
    for (const { path: route } of config.crons) {
      const file = `api${route.slice("/api".length)}.mjs`;
      expect(Object.hasOwn(FUNCTIONS, file), route).toBe(true);
      expect(FUNCTIONS[file as keyof typeof FUNCTIONS].method).toBe("GET");
    }
  });

  it("interdit l’indexation par robots.txt", () => {
    expect(read("deploy/robot/public/robots.txt")).toBe(
      "User-agent: *\nDisallow: /\n"
    );
  });

  it("ne nomme aucune variable du site dans deploy/robot", () => {
    const named = filesUnder(DEPLOY).flatMap(file =>
      (readFileSync(file, "utf8").match(/\b[A-Z][A-Z0-9_]{2,}\b/g) ?? [])
        .filter(isForbiddenVariable)
        .map(name => `${path.relative(ROOT, file)}: ${name}`)
    );
    expect(named).toEqual([]);
  });

  it("laisse le déploiement du site intact : le vercel.json de la racine ne nomme pas le robot", () => {
    const site = read("vercel.json");
    expect(site.replaceAll("X-Robots-Tag", "")).not.toMatch(/robot|deploy\//i);
    expect(JSON.parse(site).crons).toHaveLength(7);
    expect(read(".gitignore").split("\n")).toContain("deploy/robot/_bundle/");
  });
});

describe("copie du bundle dans le Root Directory (scripts/stage-robot-bundle.mjs)", () => {
  /** A copy of the script in an empty repository layout, run by Node. */
  function stage(options: { vercel?: string; withBundle: boolean }) {
    const directory = mkdtempSync(path.join(tmpdir(), "robot-stage-"));
    try {
      mkdirSync(path.join(directory, "scripts"));
      copyFileSync(
        path.join(ROOT, STAGE_SCRIPT),
        path.join(directory, STAGE_SCRIPT)
      );
      if (options.withBundle) {
        mkdirSync(path.join(directory, "dist", "robot"), { recursive: true });
        writeFileSync(
          path.join(directory, "dist", "robot", "handlers.mjs"),
          "export const marker = 1;\n"
        );
      }
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.VERCEL;
      if (options.vercel !== undefined) env.VERCEL = options.vercel;
      // Run from elsewhere: the script takes its paths from its own location.
      const run = spawnSync(
        process.execPath,
        [path.join(directory, STAGE_SCRIPT)],
        { cwd: tmpdir(), encoding: "utf8", env }
      );
      const staged = path.join(
        directory,
        "deploy",
        "robot",
        "_bundle",
        "handlers.mjs"
      );
      return {
        status: run.status,
        stderr: run.stderr,
        staged: existsSync(staged) ? readFileSync(staged, "utf8") : null,
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it("refuse de tourner hors d’un build Vercel (sans VERCEL=1)", () => {
    for (const vercel of [undefined, "", "0", "true"]) {
      const result = stage({ vercel, withBundle: true });
      expect(result.status, String(vercel)).toBe(1);
      expect(result.stderr).toContain("VERCEL=1");
      expect(result.staged).toBeNull();
    }
  });

  it("refuse sans bundle construit, et copie le bundle dans deploy/robot/_bundle sous VERCEL=1", () => {
    const missing = stage({ vercel: "1", withBundle: false });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("pnpm build:robot");
    expect(stage({ vercel: "1", withBundle: true })).toEqual({
      status: 0,
      stderr: "",
      staged: "export const marker = 1;\n",
    });
  });

  it("n’a jamais copié de bundle dans ce dépôt", () => {
    const bundle = path.join(DEPLOY, "_bundle");
    if (existsSync(bundle)) expect(statSync(bundle).isDirectory()).toBe(true);
    expect(
      spawnSync("git", ["ls-files", "deploy/robot/_bundle"], {
        cwd: ROOT,
        encoding: "utf8",
      }).stdout
    ).toBe("");
  });
});
