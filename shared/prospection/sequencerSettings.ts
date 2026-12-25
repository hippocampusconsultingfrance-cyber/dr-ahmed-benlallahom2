import { getParisParts, parisWallClockTime, timeToMinutes } from "../parisTime";
import { MESSAGE_LANGUAGES, type MessageLanguage } from "./constants";

/**
 * Les réglages du séquenceur gardés dans prosp_settings (design § 7.6,
 * § 13) : les campagnes que le robot peut utiliser, une par langue
 * (sequencer_campaigns, la liste autorisée du rapprochement), et la fenêtre
 * d'envoi réglée chez le séquenceur, en heure de Paris
 * (sequencer_send_window), dont la règle de silence déduit l'heure d'envoi
 * attendue quand le séquenceur n'en donne pas.
 */

/** La référence d'une campagne chez le séquenceur. */
export const SEQUENCER_CAMPAIGN_REF_PATTERN =
  "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$";
const CAMPAIGN_REF = new RegExp(SEQUENCER_CAMPAIGN_REF_PATTERN);

export type SequencerCampaigns = Partial<Record<MessageLanguage, string>>;

/** Les campagnes lisibles de prosp_settings.sequencer_campaigns ({ "fr": "…", "en": "…" }). */
export function parseSequencerCampaigns(value: unknown): SequencerCampaigns {
  const campaigns: SequencerCampaigns = {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    return campaigns;
  for (const language of MESSAGE_LANGUAGES) {
    const ref = (value as Record<string, unknown>)[language];
    if (typeof ref === "string" && CAMPAIGN_REF.test(ref))
      campaigns[language] = ref;
  }
  return campaigns;
}

/** Jours ISO (1 = lundi … 7 = dimanche), heures de Paris « HH:MM ». */
export type SendWindow = { days: number[]; start: string; end: string };

export const DEFAULT_SEND_WINDOW: SendWindow = {
  days: [1, 2, 3, 4, 5],
  start: "08:00",
  end: "19:00",
};

/** La fenêtre lisible de prosp_settings.sequencer_send_window ; la valeur par défaut sinon. */
export function parseSendWindow(value: unknown): SendWindow {
  if (!value || typeof value !== "object") return DEFAULT_SEND_WINDOW;
  const { days, start, end } = value as Record<string, unknown>;
  if (
    !Array.isArray(days) ||
    typeof start !== "string" ||
    typeof end !== "string"
  )
    return DEFAULT_SEND_WINDOW;
  // 0 vaut aussi dimanche.
  const isoDays = [
    ...new Set(
      days
        .filter(
          (day): day is number => Number.isInteger(day) && day >= 0 && day <= 7
        )
        .map(day => (day === 0 ? 7 : day))
    ),
  ].sort((a, b) => a - b);
  const from = timeToMinutes(start);
  const to = timeToMinutes(end);
  if (isoDays.length === 0 || !(from < to)) return DEFAULT_SEND_WINDOW;
  return { days: isoDays, start, end };
}

/**
 * La fin de la prochaine fenêtre d'envoi qui n'est pas encore close : celle
 * du jour quand elle est ouverte ou à venir, sinon celle du prochain jour
 * permis. Un message poussé doit être parti au plus tard à cette heure.
 */
export function endOfNextSendingWindow(now: Date, window: SendWindow): Date {
  const parts = getParisParts(now);
  const endMinutes = timeToMinutes(window.end);
  const [hour, minute] = [Math.floor(endMinutes / 60), endMinutes % 60];
  for (let offset = 0; offset <= 8; offset += 1) {
    // Midi : le jour calendaire voulu, sans souci de changement d'heure.
    const noon = parisWallClockTime(parts.year, parts.month, parts.day, 12);
    const day = new Date((noon ?? now).getTime() + offset * 86_400_000);
    const dayParts = getParisParts(day);
    const isoDay = dayParts.dayOfWeek === 0 ? 7 : dayParts.dayOfWeek;
    if (!window.days.includes(isoDay)) continue;
    const end =
      parisWallClockTime(
        dayParts.year,
        dayParts.month,
        dayParts.day,
        hour,
        minute
      ) ??
      parisWallClockTime(dayParts.year, dayParts.month, dayParts.day, hour + 1);
    if (end && end.getTime() > now.getTime()) return end;
  }
  return new Date(now.getTime() + 86_400_000);
}

/**
 * Le report qu'un message transmis peut prendre chez le séquenceur au-delà
 * de la fin de la prochaine fenêtre d'envoi (décision ouverte, à côté
 * d'OD-28) : au-delà, la règle de silence ne le croit plus « prévu plus
 * tard » et le compte comme non envoyé.
 */
export const SEND_DELAY_MAX_DAYS = 2;

/** L'heure d'envoi attendue la plus tardive pour un message transmis (ou repris) à `from`. */
export function latestExpectedSend(from: Date, window: SendWindow): Date {
  return new Date(
    endOfNextSendingWindow(from, window).getTime() +
      SEND_DELAY_MAX_DAYS * 86_400_000
  );
}
