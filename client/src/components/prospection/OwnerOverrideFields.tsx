import { FIELD_CLASS } from "./prospectionCopy";

/**
 * La confirmation du propriétaire pour une adresse connue comme patient
 * (design § 7.5.3, OD-24) : une case et un motif d'au moins 20 caractères,
 * grisés pour un autre administrateur. Le serveur refuse aussi.
 */

export const OVERRIDE_REASON_MIN = 20;

/** Le début du refus d'une adresse connue comme patient (le serveur demande alors la confirmation du propriétaire). */
export const PATIENT_REFUSAL_PREFIX = "Adresse aussi connue comme patient";

export type OverrideDraft = { confirmed: boolean; reason: string };

export const EMPTY_OVERRIDE: OverrideDraft = { confirmed: false, reason: "" };

/** La confirmation est complète (propriétaire, case cochée, motif assez long). */
export const overrideReady = (isOwner: boolean, draft: OverrideDraft) =>
  isOwner &&
  draft.confirmed &&
  draft.reason.trim().length >= OVERRIDE_REASON_MIN;

/** La confirmation à envoyer au serveur, ou rien. */
export const overrideInput = (draft: OverrideDraft) =>
  draft.confirmed
    ? { confirmed: true as const, reason: draft.reason }
    : undefined;

export function OwnerOverrideFields({
  isOwner,
  notice,
  confirmLabel,
  draft,
  onChange,
}: {
  isOwner: boolean;
  notice: string;
  confirmLabel: string;
  draft: OverrideDraft;
  onChange: (draft: OverrideDraft) => void;
}) {
  return (
    <div className="space-y-2 rounded-md border border-red-400/40 p-3">
      <p className="text-sm text-red-400">{notice}</p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={draft.confirmed}
          onChange={event =>
            onChange({ ...draft, confirmed: event.target.checked })
          }
          disabled={!isOwner}
        />
        {confirmLabel}
      </label>
      <label className="block text-sm">
        Motif ({OVERRIDE_REASON_MIN} caractères au moins)
        <textarea
          className={FIELD_CLASS}
          value={draft.reason}
          onChange={event => onChange({ ...draft, reason: event.target.value })}
          maxLength={500}
          disabled={!isOwner}
        />
      </label>
    </div>
  );
}
