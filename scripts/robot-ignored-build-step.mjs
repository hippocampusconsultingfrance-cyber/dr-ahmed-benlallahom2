/**
 * Ignored Build Step du projet Vercel du robot (deploy/robot/vercel.json,
 * ignoreCommand) : sortie 0, Vercel ne construit pas ; sortie 1, il construit.
 *
 * La comparaison part de VERCEL_GIT_PREVIOUS_SHA, le commit du dernier
 * déploiement réussi du projet sur la branche, que Vercel donne à cette
 * étape : le build n'est sauté que si aucun fichier du robot n'a changé
 * depuis ce commit. Sans lui (premier déploiement), ou s'il manque au clone
 * (clone superficiel), Vercel construit. Jamais le seul dernier commit :
 * quand plusieurs commits arrivent ensemble, ou qu'un déploiement du robot a
 * échoué avant un commit qui ne le touche pas, le robot resterait sur un
 * ancien bundle. Les chemins sont pris depuis l'emplacement de ce script,
 * jamais depuis le dossier courant.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

/**
 * Ce dont dépend le robot : les fichiers de son bundle (le test
 * server/robot/robotBundle.test.ts vérifie que chacun est couvert), son build
 * et son installation. Une correction de l'un d'eux redéploie le robot.
 */
const ROBOT_PATHS = [
  "server/robot",
  "server/guardrails",
  "server/exclusionHandoff.ts",
  "server/_core/secureReference.ts",
  "server/_core/logError.ts",
  "server/_core/scheduledJobMonitor.ts",
  "server/_core/cronAuth.ts",
  "server/processingDeadline.ts",
  "server/dbMutation.ts",
  "server/pdfExtractionSandbox.ts",
  "server/pdfVisibleText.ts",
  "server/documentDecompressionLimits.ts",
  "server/pdfStreamDictionaries.ts",
  "shared",
  "drizzle/prospectionSchema.ts",
  "drizzle/pg",
  "deploy/robot",
  "scripts/stage-robot-bundle.mjs",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
];

const root = path.resolve(import.meta.dirname, "..");
const git = (...args) =>
  spawnSync("git", args, { cwd: root, stdio: "ignore" }).status;

/** Le build a lieu (sortie 1), avec sa raison au journal du build. */
function build(reason) {
  console.log(`[robot] Build du robot : ${reason}.`);
  process.exit(1);
}

const previous = process.env.VERCEL_GIT_PREVIOUS_SHA?.trim() ?? "";
if (!/^[0-9a-f]{7,64}$/i.test(previous))
  build("aucun déploiement précédent à comparer (VERCEL_GIT_PREVIOUS_SHA)");
if (git("cat-file", "-e", `${previous}^{commit}`) !== 0)
  build(`le dernier commit déployé ${previous} manque au clone`);
const diff = git("diff", "--quiet", previous, "HEAD", "--", ...ROBOT_PATHS);
if (diff !== 0)
  build(
    diff === 1
      ? `fichiers du robot changés depuis le dernier commit déployé ${previous}`
      : `comparaison avec le dernier commit déployé ${previous} impossible`
  );
console.log(
  `[robot] Build sauté : aucun fichier du robot n'a changé depuis le dernier commit déployé ${previous}.`
);
process.exit(0);
