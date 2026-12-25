import type { RobotConfig } from "../config";
import { createFakeSequencer } from "./fake";
import { createNoneSequencer } from "./none";
import type { SequencerPort } from "./port";

/**
 * L'adaptateur choisi par ROBOT_SEQUENCER (OD-9) : `none` par défaut,
 * `fake` hors de Vercel seulement (la configuration le refuse déployée) ;
 * null pour une valeur que la configuration a refusée (porte complète).
 * Le séquenceur factice reçoit ROBOT_SEQUENCER_WEBHOOK_SECRET quand il est
 * posé (son webhook signé sert alors en `pnpm robot:dev`) ; sans lui, la
 * route du webhook répond 404.
 */
export function createSequencer(
  sequencer: RobotConfig["sequencer"],
  options: { now?: () => number } = {}
): SequencerPort | null {
  switch (sequencer.adapter) {
    case "none":
      return createNoneSequencer();
    case "fake":
      return createFakeSequencer({
        webhookSecret: sequencer.webhookSecret,
        now: options.now,
      });
    default:
      return null;
  }
}
