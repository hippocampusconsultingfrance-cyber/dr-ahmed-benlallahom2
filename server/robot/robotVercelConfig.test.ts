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
const IGNORE_SCRIPT = "scripts/robot-ignored-build-step.mjs";

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** The paths the Ignored Build Step compares: ROBOT_PATHS of its script. */
function robotPaths(): string[] {
  const list = /const ROBOT_PATHS = \[([^\]]*)\];/.exec(
    read(IGNORE_SCRIPT)
  )?.[1];
  expect(list, IGNORE_SCRIPT).toBeDefined();
  return [...list!.matchAll(/"([^"]+)"/g)].map(match => match[1]!);
}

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
  ignoreCommand: "node ../../scripts/robot-ignored-build-step.mjs",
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
    const paths = robotPaths();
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
      // Read by pnpm install (overrides, allowed builds) and by esbuild (tsconfig.json).
      "pnpm-workspace.yaml",
      "tsconfig.json",
    ])
      expect(paths).toContain(file);
    // A misspelt or moved path would match nothing, silently.
    expect(paths.filter(entry => !existsSync(path.join(ROOT, entry)))).toEqual(
      []
    );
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

describe("étape de build ignorée du robot (scripts/robot-ignored-build-step.mjs)", () => {
  /**
   * A scratch repository holding the script, in which each commit changes
   * the given files; the script is run by Node from deploy/robot, as Vercel
   * runs the ignoreCommand, with only the given VERCEL_GIT_PREVIOUS_SHA.
   */
  function scratchRepository() {
    const directory = mkdtempSync(path.join(tmpdir(), "robot-ignore-"));
    const gitEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: directory,
      GIT_CONFIG_GLOBAL: path.join(directory, "absent-gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Robot Test",
      GIT_AUTHOR_EMAIL: "robot-test@example.invalid",
      GIT_COMMITTER_NAME: "Robot Test",
      GIT_COMMITTER_EMAIL: "robot-test@example.invalid",
    };
    const git = (...args: string[]) => {
      const run = spawnSync("git", args, {
        cwd: directory,
        encoding: "utf8",
        env: gitEnv,
      });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout.trim();
    };
    let revision = 0;
    const commit = (...files: string[]) => {
      for (const file of files) {
        mkdirSync(path.dirname(path.join(directory, file)), {
          recursive: true,
        });
        revision += 1;
        writeFileSync(path.join(directory, file), `révision ${revision}\n`);
      }
      git("add", "-A");
      git("commit", "-q", "-m", files.join(" "));
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    mkdirSync(path.join(directory, "scripts"));
    copyFileSync(
      path.join(ROOT, IGNORE_SCRIPT),
      path.join(directory, IGNORE_SCRIPT)
    );
    const first = commit("deploy/robot/vercel.json", "README.md");
    const decide = (previous?: string) => {
      const run = spawnSync(
        process.execPath,
        [path.join(directory, IGNORE_SCRIPT)],
        {
          cwd: path.join(directory, "deploy", "robot"),
          encoding: "utf8",
          env: {
            ...gitEnv,
            ...(previous === undefined
              ? {}
              : { VERCEL_GIT_PREVIOUS_SHA: previous }),
          },
        }
      );
      expect(run.stderr).toBe("");
      return { status: run.status, log: run.stdout.trim() };
    };
    /** Exit status of `git diff --quiet` between two revisions, on the robot's paths. */
    const diffQuiet = (from: string, to: string) =>
      spawnSync("git", ["diff", "--quiet", from, to, "--", ...robotPaths()], {
        cwd: directory,
        env: gitEnv,
      }).status;
    return {
      first,
      commit,
      decide,
      diffQuiet,
      cleanup: () => rmSync(directory, { recursive: true, force: true }),
    };
  }

  it("ne compare jamais HEAD^ à HEAD : la commande lance le script, qui part du dernier commit déployé", () => {
    expect(JSON.parse(read("deploy/robot/vercel.json")).ignoreCommand).toBe(
      `node ../../${IGNORE_SCRIPT}`
    );
    const script = read(IGNORE_SCRIPT);
    expect(script).toContain("process.env.VERCEL_GIT_PREVIOUS_SHA");
    expect(script).not.toMatch(/HEAD\s*[\^~]/);
  });

  it("construit sans dernier commit déployé à comparer, ou quand ce commit manque au clone", () => {
    const repository = scratchRepository();
    try {
      for (const previous of [undefined, "", "  ", "--output=/tmp/x", "HEAD"]) {
        const { status, log } = repository.decide(previous);
        expect(status, String(previous)).toBe(1);
        expect(log).toBe(
          "[robot] Build du robot : aucun déploiement précédent à comparer (VERCEL_GIT_PREVIOUS_SHA)."
        );
      }
      const absent = "0".repeat(40);
      expect(repository.decide(absent)).toEqual({
        status: 1,
        log: `[robot] Build du robot : le dernier commit déployé ${absent} manque au clone.`,
      });
    } finally {
      repository.cleanup();
    }
  }, 30_000);

  it("construit quand le robot a changé avant le dernier commit : plusieurs commits poussés ensemble, ou un déploiement du robot en échec", () => {
    const repository = scratchRepository();
    try {
      const robotChange = repository.commit("server/robot/runtime.ts");
      const docs = repository.commit("docs/robot/EXPLOITATION.md");
      // Le seul dernier commit ne touche pas le robot : HEAD^..HEAD aurait sauté le build.
      expect(repository.diffQuiet(robotChange, docs)).toBe(0);
      expect(repository.decide(repository.first)).toEqual({
        status: 1,
        log: `[robot] Build du robot : fichiers du robot changés depuis le dernier commit déployé ${repository.first}.`,
      });
    } finally {
      repository.cleanup();
    }
  }, 30_000);

  it("saute le build quand aucun fichier du robot n’a changé depuis le dernier commit déployé", () => {
    const repository = scratchRepository();
    try {
      const deployed = repository.commit("server/robot/runtime.ts");
      const head = repository.commit(
        "docs/robot/EXPLOITATION.md",
        "client/src/App.tsx",
        "server/routers.ts"
      );
      for (const previous of [deployed, head, deployed.slice(0, 12)])
        expect(repository.decide(previous)).toEqual({
          status: 0,
          log: `[robot] Build sauté : aucun fichier du robot n'a changé depuis le dernier commit déployé ${previous}.`,
        });
    } finally {
      repository.cleanup();
    }
  }, 30_000);

  it("construit pour un changement de chacun des chemins du robot", () => {
    const repository = scratchRepository();
    try {
      for (const entry of robotPaths()) {
        const deployed = repository.commit("docs/autre.md");
        // Un dossier : un fichier dedans ; un fichier : lui-même.
        const changed = path.extname(entry) ? entry : `${entry}/fichier.ts`;
        repository.commit(changed);
        expect(repository.decide(deployed).status, entry).toBe(1);
      }
    } finally {
      repository.cleanup();
    }
  }, 30_000);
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
