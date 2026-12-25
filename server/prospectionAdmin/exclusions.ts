import { asc } from "drizzle-orm";
import { prospSuppressions } from "../../drizzle/prospectionSchema";
import { csvSafeRow } from "../../shared/csvSafe";
import type { ProspectionDb } from "./journal";

/**
 * La sauvegarde de la liste d'exclusion (design § 7.9, sauvegarde
 * hebdomadaire) : des empreintes et des références, jamais une adresse
 * (seul le domaine d'une exclusion de domaine est en clair). Le fichier se
 * réimporte tel quel (type « exclusion_backup ») après une perte de la
 * base : le poivre ne changeant jamais, une empreinte reste valable.
 */

/** Les en-têtes que la lecture d'une sauvegarde reconnaît (EXCLUSION_BACKUP_CSV_SPEC). */
const BACKUP_COLUMNS = [
  "référence",
  "portée",
  "empreinte",
  "domaine",
  "motif",
  "origine",
  "référence source",
];

export async function exportExclusions(
  db: ProspectionDb,
  input: { now?: Date } = {}
): Promise<{ filename: string; content: string; rows: number }> {
  const rows = await db
    .select({
      reference: prospSuppressions.reference,
      scope: prospSuppressions.scope,
      fingerprint: prospSuppressions.fingerprint,
      domain: prospSuppressions.domain,
      reason: prospSuppressions.reason,
      origin: prospSuppressions.origin,
      sourceRef: prospSuppressions.sourceRef,
    })
    .from(prospSuppressions)
    .orderBy(asc(prospSuppressions.id));
  const lines = [
    csvSafeRow(BACKUP_COLUMNS),
    ...rows.map(row =>
      csvSafeRow([
        row.reference,
        row.scope,
        row.fingerprint,
        row.domain,
        row.reason,
        row.origin,
        row.sourceRef,
      ])
    ),
  ];
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  return {
    filename: `sauvegarde-exclusions-${day}.csv`,
    content: `${lines.join("\r\n")}\r\n`,
    rows: rows.length,
  };
}
