import { SequencerError, type SequencerPort } from "./port";

/**
 * L'adaptateur `none` (ROBOT_SEQUENCER=none, la valeur par défaut tant que
 * le séquenceur n'est pas choisi, OD-9) : rien n'est poussé ni transmis.
 * Pousser ou transmettre une opposition échoue avec `sequencer_unconfigured`
 * (la transmission compte alors ses essais et finit par arrêter le robot) ;
 * le relevé ne rend aucun événement ; la pause n'a rien à suspendre ; aucun
 * webhook n'est reçu ; le rapprochement n'a rien à lire (sequencer_unconfigured).
 */
export function createNoneSequencer(): SequencerPort {
  return {
    adapter: "none",
    async addLead() {
      throw new SequencerError("sequencer_unconfigured");
    },
    async findLeadByRef() {
      return null;
    },
    async addSuppression() {
      throw new SequencerError("sequencer_unconfigured");
    },
    async listEvents(cursor) {
      return { events: [], cursor, hasMore: false };
    },
    async pauseAll() {},
    async reconciliationSnapshot() {
      throw new SequencerError("sequencer_unconfigured");
    },
    webhook: null,
  };
}
