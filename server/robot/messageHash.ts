import { createHash } from "node:crypto";

/**
 * L'empreinte d'un message : sha256(objet + "\n" + corps), en hexadécimal.
 * La base calcule la même (prospection.message_body_sha256, recalculée par
 * messages_guard) ; database.pg.test.ts compare les deux. L'approbation lie
 * cette empreinte : un texte changé n'est plus approuvé.
 */
export function messageBodySha256(subject: string, body: string): string {
  return createHash("sha256")
    .update(`${subject}\n${body}`, "utf8")
    .digest("hex");
}
