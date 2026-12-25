import { sql } from "drizzle-orm";
import { mutationRowCount } from "../../dbMutation";
import type { RobotDb } from "./client";

/**
 * L'état précalculé que le site lit (prosp_status, design § 8.4) : le
 * battement de chaque tick, la date du dernier passage quotidien et les 16
 * premiers caractères de l'empreinte de la dernière ligne du journal. Le site
 * signale un robot silencieux après 15 minutes sans battement ou 26 heures
 * sans passage quotidien.
 */

export async function writeHeartbeat(db: RobotDb): Promise<boolean> {
  return (
    mutationRowCount(
      await db.execute(
        sql`UPDATE prospection.prosp_status SET heartbeat_at = now() WHERE id = 1`
      )
    ) === 1
  );
}

export async function writeDailyMark(db: RobotDb): Promise<boolean> {
  return (
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_status
        SET daily_at = now(),
            chain_head = (SELECT left(row_hash, 16) FROM prospection.prosp_audit_logs
                          ORDER BY chain_seq DESC LIMIT 1)
        WHERE id = 1`)
    ) === 1
  );
}
