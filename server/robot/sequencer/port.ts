import type {
  MessageEventType,
  MessageLanguage,
  SuppressionScope,
} from "../../../shared/prospection/constants";
import type { SequencerAdapter } from "../config";

/**
 * Le port du séquenceur (design § 7.6.1) : ce que le robot attend de
 * l'outil qui envoie les messages poussés. Un adaptateur réel n'existe pas
 * encore (OD-9, ROBOT_SEQUENCER=none) ; `none` et `fake` implémentent ce
 * port, et tout adaptateur doit passer la suite de contrat
 * (testing/sequencerContract.ts) avant d'être retenu.
 *
 * Les adresses ne passent par ce port qu'en mémoire : `addLead` (l'envoi),
 * `addSuppression` (la transmission d'une opposition) et le champ `email`
 * d'un événement de désinscription ou de plainte, que le robot transforme
 * aussitôt en empreinte sans jamais l'écrire.
 */

/** Un message approuvé, poussé une fois : `ref` est la référence MSG-… du robot (idempotence). */
export type SequencerLead = {
  ref: string;
  email: string;
  subject: string;
  text: string;
  language: MessageLanguage;
  campaignRef: string;
};

export type AddLeadResult = {
  leadRef: string;
  /** L'heure d'envoi prévue par le séquenceur, quand il la donne. */
  scheduledFor?: Date;
};

export type LeadStateName = "scheduled" | "sent" | "stopped" | "unknown";

export type LeadState = {
  leadRef: string;
  state: LeadStateName;
  scheduledFor?: Date;
};

/**
 * Un événement du séquenceur, reçu par webhook ou relevé (poll). `id` est
 * l'identifiant unique de l'événement chez le séquenceur (dédoublonnage) :
 * 1 à 200 caractères ASCII visibles, sans espace (SEQUENCER_EVENT_ID ; un
 * adaptateur ramène les autres à cette forme ou refuse la requête) ;
 * `ref` la référence MSG-… donnée à `addLead` (ou la référence du lead),
 * 1 à 200 caractères. `email` n'accompagne qu'une désinscription ou une
 * plainte.
 */
export type SequencerEvent = {
  id: string;
  type: MessageEventType;
  ref: string;
  occurredAt: Date;
  email?: string;
};

/** La forme de l'identifiant d'un événement que le robot applique (contrat du port). */
export const SEQUENCER_EVENT_ID = /^[\x21-\x7e]{1,200}$/;

export type SequencerEventPage = {
  events: SequencerEvent[];
  /** À redonner au relevé suivant ; null quand le séquenceur n'en donne pas. */
  cursor: string | null;
  hasMore: boolean;
};

/** Un corps de webhook plus gros est refusé (413) : d'emblée sur sa longueur annoncée, sinon la lecture s'arrête à la limite. */
export const SEQUENCER_WEBHOOK_MAX_BYTES = 256 * 1024;

export type SequencerWebhookRequest = {
  headers: Headers;
  body: string;
};

export type SequencerWebhook = {
  /** Les événements d'une requête dont la signature est valide et récente ; null sinon. */
  verify(request: SequencerWebhookRequest, now: Date): SequencerEvent[] | null;
};

/**
 * Un lead tel que le séquenceur le tient, pour le rapprochement quotidien
 * (design § 7.6.3) : sa référence MSG-… quand il la garde, son texte tel
 * qu'il a été poussé (jeton de désinscription compris), sa campagne et ses
 * envois (premier message et relances). L'adresse reste en mémoire : le
 * robot n'en garde qu'une empreinte, le temps de la comparer.
 */
export type SequencerSnapshotLead = {
  ref: string | null;
  leadRef: string;
  campaignRef: string;
  email: string;
  subject: string;
  text: string;
  sentAt: Date[];
};

export type SequencerSnapshotCampaign = {
  ref: string;
  openTracking: boolean;
  linkTracking: boolean;
};

export type SequencerSnapshot = {
  leads: SequencerSnapshotLead[];
  /** Toutes les campagnes du compte, pas seulement celles du robot. */
  campaigns: SequencerSnapshotCampaign[];
  /** La liste d'exclusion du séquenceur (adresses et domaines, en mémoire seulement). */
  suppressions: Array<{ scope: SuppressionScope; value: string }>;
};

export type SequencerPort = {
  readonly adapter: SequencerAdapter;
  /** Idempotent par `ref` : un second appel rend le même lead. */
  addLead(lead: SequencerLead): Promise<AddLeadResult>;
  findLeadByRef(ref: string): Promise<LeadState | null>;
  /** Idempotent : l'adresse ou le domaine n'est plus jamais contacté par le séquenceur. */
  addSuppression(entry: {
    scope: SuppressionScope;
    value: string;
  }): Promise<void>;
  listEvents(cursor: string | null): Promise<SequencerEventPage>;
  /** Met en pause toutes les campagnes ; idempotent. */
  pauseAll(): Promise<void>;
  /** L'état du compte pour le rapprochement quotidien ; lecture seule. */
  reconciliationSnapshot(): Promise<SequencerSnapshot>;
  /** null quand l'adaptateur ne reçoit pas de webhook (la route répond 404). */
  readonly webhook: SequencerWebhook | null;
};

/** Un code seulement (`sequencer_unconfigured`, `sequencer_unavailable`…), jamais une adresse. */
export class SequencerError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "SequencerError";
    this.code = /^[a-z0-9_:.-]{1,80}$/.test(code) ? code : "sequencer_error";
  }
}

/** Le code d'une erreur du séquenceur, ou `sequencer_error` pour toute autre. */
export function sequencerErrorCode(error: unknown): string {
  return error instanceof SequencerError ? error.code : "sequencer_error";
}
