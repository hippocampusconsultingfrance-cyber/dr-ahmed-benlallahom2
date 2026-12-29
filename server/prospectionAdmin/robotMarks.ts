import { eq } from "drizzle-orm";
import { prospStatus } from "../../drizzle/prospectionSchema";
import {
  HEARTBEAT_SILENT_MS,
  robotMarkTime,
  robotPresence,
  type RobotPresence,
} from "../../shared/prospection/robotPresence";
import type { ProspectionDb } from "./journal";

/**
 * L'état du robot pour les commandes de l'onglet qui lui confient quelque
 * chose (recherche de droits, fichier à importer), tiré de ses marques dans
 * prosp_status par robotPresence. `since` : pour un robot silencieux, la
 * marque qui manque (son dernier battement, ou sa dernière passe
 * quotidienne quand le battement est récent), en ISO ; null s'il n'a jamais
 * battu (ou que sa ligne d'état manque), et pour un robot jamais vu ou en
 * service.
 */
export type RobotState = {
  presence: RobotPresence;
  since: string | null;
};

const iso = (time: number | null) =>
  time === null ? null : new Date(time).toISOString();

export function robotStateOf(
  marks: { heartbeatAt: unknown; dailyAt: unknown },
  now: Date = new Date()
): RobotState {
  const presence = robotPresence(marks, now);
  if (presence !== "silent") return { presence, since: null };
  const heartbeat = robotMarkTime(marks.heartbeatAt);
  if (heartbeat === null || now.getTime() - heartbeat > HEARTBEAT_SILENT_MS)
    return { presence, since: iso(heartbeat) };
  return { presence, since: iso(robotMarkTime(marks.dailyAt)) };
}

/**
 * L'état du robot lu dans prosp_status. Une ligne absente (0007 la pose,
 * seul un geste à la main l'enlève) ne dit pas que le robot n'a jamais
 * tourné : il est tenu pour silencieux, sans date, pour que rien ne
 * s'appuie sur une liste d'exclusion supposée vide (export des droits,
 * dépôt de fichiers).
 */
export async function readRobotState(
  db: ProspectionDb,
  now: Date = new Date()
): Promise<RobotState> {
  const [row] = await db
    .select({
      heartbeatAt: prospStatus.heartbeatAt,
      dailyAt: prospStatus.dailyAt,
    })
    .from(prospStatus)
    .where(eq(prospStatus.id, 1))
    .limit(1);
  if (!row) return { presence: "silent", since: null };
  return robotStateOf(
    { heartbeatAt: row.heartbeatAt, dailyAt: row.dailyAt },
    now
  );
}
