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
 * battu, et pour un robot jamais vu ou en service.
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

/** L'état du robot lu dans prosp_status (une ligne absente vaut un robot jamais vu). */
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
  return robotStateOf(
    { heartbeatAt: row?.heartbeatAt ?? null, dailyAt: row?.dailyAt ?? null },
    now
  );
}
