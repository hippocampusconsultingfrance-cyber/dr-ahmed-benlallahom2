/**
 * Génère la paire de clés de la transmission scellée site → robot
 * (server/exclusionHandoff.ts, OD-25). À lancer une seule fois, par le
 * propriétaire, sur son poste : `pnpm tsx scripts/robot-handoff-keypair.ts`.
 *
 * Le script n'écrit aucun fichier et n'envoie rien : il affiche
 *  - la clé publique (`x`), à inscrire dans EXCLUSION_HANDOFF_PUBLIC_KEY par
 *    une PR, avant toute migration du schéma prospection ;
 *  - la clé privée (PKCS#8, base64), à ranger au coffre avec une sauvegarde
 *    séparée, puis à copier dans la variable ROBOT_HANDOFF_PRIVATE_KEY du seul
 *    projet Vercel du robot. Elle n'est jamais changée : une nouvelle paire
 *    rendrait illisibles les oppositions déjà transmises.
 * Un poste de développement (`pnpm robot:dev`) se génère sa propre paire
 * par la même commande : sa clé privée va dans .env.robot, sa clé publique
 * ne s'inscrit nulle part.
 * Procédure complète : docs/robot/EXPLOITATION.md.
 */
import { generateHandoffKeyPair } from "../server/exclusionHandoff";

const { publicKeyX, privateKeyPkcs8 } = generateHandoffKeyPair();

console.log(
  [
    "Paire de clés de la transmission scellée (X25519)",
    "",
    "1. Clé publique, à inscrire dans server/exclusionHandoff.ts (EXCLUSION_HANDOFF_PUBLIC_KEY) par une PR :",
    `   ${publicKeyX}`,
    "",
    "2. Clé privée, au coffre (avec une sauvegarde séparée), puis dans ROBOT_HANDOFF_PRIVATE_KEY du projet Vercel du robot uniquement :",
    `   ${privateKeyPkcs8}`,
    "",
    "Ne collez jamais la clé privée dans un fichier du dépôt, un ticket ou une messagerie. Effacez ce terminal une fois les deux valeurs rangées.",
  ].join("\n")
);
