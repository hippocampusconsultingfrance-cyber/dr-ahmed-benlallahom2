/**
 * Où en est le robot, d'après ses deux marques dans prosp_status :
 *  - `never_seen` : aucun battement ni passe quotidienne. C'est l'état que
 *    laisse 0007 jusqu'au premier déploiement du robot : rien ne part, les
 *    oppositions transmises attendent, scellées, son premier passage, les
 *    fichiers de données sont refusés et les recherches de droits répondent
 *    sans la liste d'exclusion (vide) ;
 *  - `silent` : son battement (chaque minute) ou sa passe quotidienne
 *    manquent depuis trop longtemps, ou il n'a laissé qu'une passe
 *    quotidienne sans battement ;
 *  - `alive` : battement récent, et passe quotidienne récente ou pas encore
 *    faite.
 * Le bilan quotidien, le panneau d'attention et l'onglet Prospection en
 * tirent le même état, pour dire la même chose au propriétaire.
 */

/** Le battement du robot (chaque minute) manque depuis plus longtemps : robot silencieux. */
export const HEARTBEAT_SILENT_MS = 15 * 60_000;
/** La passe quotidienne manque depuis plus longtemps : robot silencieux. */
export const DAILY_SILENT_MS = 26 * 3_600_000;

export type RobotPresence = "never_seen" | "silent" | "alive";

/** Une marque lue de la base (Date, texte ISO ou null) en millisecondes, ou null. */
export function robotMarkTime(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = (
    value instanceof Date ? value : new Date(String(value))
  ).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

export function robotPresence(
  marks: { heartbeatAt: unknown; dailyAt: unknown },
  now: Date | number = Date.now()
): RobotPresence {
  const at = typeof now === "number" ? now : now.getTime();
  const heartbeat = robotMarkTime(marks.heartbeatAt);
  const daily = robotMarkTime(marks.dailyAt);
  if (heartbeat === null && daily === null) return "never_seen";
  if (heartbeat === null || at - heartbeat > HEARTBEAT_SILENT_MS)
    return "silent";
  if (daily !== null && at - daily > DAILY_SILENT_MS) return "silent";
  return "alive";
}
