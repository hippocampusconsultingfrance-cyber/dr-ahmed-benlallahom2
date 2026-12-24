import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * Decision 11 and design § 4.1: the robot's model ids come from its
 * configuration only (ROBOT_AI_EXTRACTION_MODEL, ROBOT_AI_FALLBACK_MODELS),
 * priced in ROBOT_AI_PRICES. None is written in its code, tests, scripts,
 * deployment files or guide: a model the owner has not chosen and priced
 * could never be called, and none goes stale in the code.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** Everything of the robot, the site-side prospection code included. */
const SCANNED = [
  "server/robot",
  "server/prospectionAdmin",
  "shared/prospection",
  "deploy/robot",
  "docs/robot",
  "server/exclusionHandoff.ts",
  "server/exclusionHandoff.test.ts",
  "server/prospectionNormalize.test.ts",
  "scripts/robot-dev.ts",
  "scripts/robot-handoff-keypair.ts",
  "scripts/stage-robot-bundle.mjs",
];
/** Built there by Vercel only, from the scanned sources. */
const SKIPPED_DIRECTORIES = new Set(["_bundle", "__snapshots__"]);

const TEXT_FILE = /\.(?:[cm]?[jt]s|tsx|json|md|txt|sql)$/;

function filesOf(entry: string): string[] {
  const full = path.join(ROOT, entry);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [entry];
  return readdirSync(full, { withFileTypes: true }).flatMap(child =>
    child.isDirectory()
      ? SKIPPED_DIRECTORIES.has(child.name)
        ? []
        : filesOf(path.posix.join(entry, child.name))
      : TEXT_FILE.test(child.name)
        ? [path.posix.join(entry, child.name)]
        : []
  );
}

/** Model creators and providers as a gateway names them, then `/` and a model. */
const PROVIDERS = [
  "openai",
  "anthropic",
  "google",
  "vertex",
  "bedrock",
  "azure",
  "mistral",
  "mistralai",
  "meta",
  "meta-llama",
  "xai",
  "deepseek",
  "cohere",
  "amazon",
  "alibaba",
  "groq",
  "perplexity",
  "moonshotai",
];
/** Families of models, which a version number follows. */
const FAMILIES = [
  "gpt",
  "claude",
  "gemini",
  "gemma",
  "llama",
  "mistral",
  "mixtral",
  "codestral",
  "grok",
  "deepseek",
  "qwen",
  "sonnet",
  "opus",
  "haiku",
  "nova",
];
const MODEL_ID_PATTERNS = [
  new RegExp(`\\b(?:${PROVIDERS.join("|")})\\/[a-z0-9][\\w.:-]*`, "i"),
  new RegExp(`\\b(?:${FAMILIES.join("|")})(?:-[a-z]+)?[-_ ]?\\d`, "i"),
  /\bo[1-9]-(?:mini|pro|preview)\b/i,
];

function modelIdsIn(text: string): string[] {
  return MODEL_ID_PATTERNS.flatMap(pattern => {
    const match = pattern.exec(text);
    return match ? [match[0]] : [];
  });
}

describe("aucun identifiant de modèle d’IA écrit dans le code du robot", () => {
  const files = SCANNED.flatMap(filesOf);

  it("lit le code, les tests, les scripts, le déploiement et le guide du robot", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "server/robot/config.ts",
        "server/robot/vercel/handlers.ts",
        "shared/prospection/constants.ts",
        "deploy/robot/vercel.json",
        "docs/robot/EXPLOITATION.md",
        "scripts/robot-dev.ts",
        "server/robot/noHardcodedModels.test.ts",
      ])
    );
  });

  it("n’en trouve aucun", () => {
    const found = files.flatMap(file =>
      readFileSync(path.join(ROOT, file), "utf8")
        .split("\n")
        .flatMap((line, index) =>
          modelIdsIn(line).map(id => `${file}:${index + 1}: ${id}`)
        )
    );
    expect(found).toEqual([]);
  });

  it("reconnaît un identifiant sous la forme d’une passerelle comme sous celle d’une famille", () => {
    // Fictitious ids, put together here so that this file holds none.
    const gateway = ["anthropic", "modele-fictif"].join("/");
    const family = ["gemini", "0", "fictif"].join("-");
    const named = ["claude", "exemple", "0"].join("-");
    expect(modelIdsIn(`model: "${gateway}"`)).toEqual([gateway]);
    expect(modelIdsIn(`const id = '${family}';`)).toEqual([
      family.replace(/-fictif$/, ""),
    ]);
    expect(modelIdsIn(named)).toEqual([named]);
    expect(
      modelIdsIn(
        "ROBOT_AI_EXTRACTION_MODEL, createur-a/modele-extraction, gateway, opusculaire, googleapis.com/x"
      )
    ).toEqual([]);
  });
});
