/**
 * Dernière étape du build du projet Vercel du robot (deploy/robot/vercel.json,
 * buildCommand) : copie le bundle écrit par `pnpm build:robot`
 * (dist/robot/handlers.mjs) dans deploy/robot/_bundle/, à l'intérieur du
 * Root Directory du projet, où les fonctions de deploy/robot/api le lisent.
 *
 * Refuse de tourner hors d'un build Vercel (VERCEL=1, posée par Vercel) :
 * en local, ce dossier ignoré par git n'a pas lieu d'exister. Les chemins
 * sont pris depuis l'emplacement de ce script, jamais depuis le dossier courant.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const source = path.join(root, "dist", "robot", "handlers.mjs");
const target = path.join(root, "deploy", "robot", "_bundle", "handlers.mjs");

if (process.env.VERCEL !== "1") {
  console.error(
    "[robot] Copie du bundle refusée : ce script ne tourne que dans le build Vercel du robot (VERCEL=1)."
  );
  process.exit(1);
}
if (!existsSync(source)) {
  console.error(
    "[robot] dist/robot/handlers.mjs est introuvable : lancez d'abord `pnpm build:robot`."
  );
  process.exit(1);
}
mkdirSync(path.dirname(target), { recursive: true });
copyFileSync(source, target);
console.log("[robot] Bundle copié dans deploy/robot/_bundle/handlers.mjs.");
