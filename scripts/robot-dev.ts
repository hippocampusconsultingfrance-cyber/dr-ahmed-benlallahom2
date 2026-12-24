/**
 * Une passe du robot sur ce poste, sans réseau (design § 3.5) :
 * `pnpm robot:dev tick|work|daily`.
 *
 *  - variables lues dans .env.robot à la racine s'il existe (ignoré par git),
 *    puis dans l'environnement du terminal : une variable du site présente
 *    (DATABASE_URL, STRIPE_…) fait refuser le démarrage, comme sur Vercel ;
 *  - ROBOT_ENV=development obligatoire, et une base ROBOT_DATABASE_URL sur
 *    cette machine (localhost, 127.x.x.x, [::1]) ;
 *  - ROBOT_HANDOFF_PRIVATE_KEY : la clé privée d'une paire propre au poste
 *    (même commande que la paire de production) ; la clé de production, qui
 *    ne quitte jamais le coffre et le projet du robot, est refusée ici ;
 *  - séquenceur factice par défaut, alertes urgentes gardées en mémoire et
 *    affichées, aucune connexion vers une autre machine (useNoNetwork).
 * La passe est appelée directement, sans serveur HTTP ni sonde.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { ROBOT_PASSES, type RobotPass } from "../server/robot/config";
import { createRobotRuntime } from "../server/robot/runtime";
import { useNoNetwork } from "../server/robot/testing/noNetwork";
import { createMemoryUrgentChannel } from "../server/robot/urgentChannel";

const pass = process.argv[2];
if (!(ROBOT_PASSES as readonly string[]).includes(pass ?? "")) {
  console.error("Usage : pnpm robot:dev tick|work|daily");
  process.exit(2);
}

const network = useNoNetwork();
const envFile = path.resolve(import.meta.dirname, "..", ".env.robot");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const urgent = createMemoryUrgentChannel();
const runtime = createRobotRuntime({
  env: {
    ...process.env,
    ROBOT_SEQUENCER: process.env.ROBOT_SEQUENCER ?? "fake",
  },
  context: "dev",
  urgentChannel: urgent,
});

const state = await runtime.gates();
console.log(
  JSON.stringify(
    {
      porte_principale: state.core,
      porte_complete: state.full,
      avertissements: state.warnings,
    },
    null,
    2
  )
);
if (!state.core.ok) {
  console.error("Démarrage refusé : voir les codes de la porte principale.");
  for (const alert of urgent.sent)
    console.error(`Alerte urgente (en mémoire) : ${JSON.stringify(alert)}`);
  process.exit(1);
}

const result = await runtime.runPass(pass as RobotPass, state);
console.log(JSON.stringify(result, null, 2));
if (network.refused.length > 0)
  console.warn(`Connexions refusées : ${network.refused.join(", ")}`);
