/**
 * Reason of a field a public form refused for its characters (INTL-05,
 * shared/textInput.ts): `data.reason` of a tRPC refusal, `code` of the
 * Express routes. Every form translates it instead of its generic failure,
 * which would invite sending the same text again.
 */
export const INVALID_CHARACTERS_REASON = "invalid_characters";

/**
 * Reason of an email address the contact form, the GDPR request or the
 * medical question refused (PUB-2, isEmailAddress in
 * shared/publicFormFields.ts): the page names the address to correct.
 */
export const INVALID_EMAIL_REASON = "invalid_email";

/** Reason of a field of the contact form or of the GDPR request longer than the server takes (PUB-2). */
export const TOO_LONG_REASON = "too_long";

/**
 * Reason of a medical question refused because the same connection already
 * made three submissions with the same email address in 24 hours (PUB-1):
 * the page says so, with the delay, instead of pointing at the anti-robot
 * check.
 */
export const DAILY_LIMIT_REASON = "daily_limit";

/**
 * Stable reasons of a refused contact message or GDPR request (ABUS-01), sent
 * by the server as `data.reason` next to its French message: the form shows
 * its own translation instead of the generic failure that invites an
 * immediate retry. The per-connection limit is reached (the form says when to
 * try again), the anti-robot check was refused (a new check is shown, to
 * complete before sending again, PUB-3), Cloudflare could not judge it
 * (reloading does not help: try again later), a field holds a character
 * refused (to type again), the email address is not one an email can reach,
 * or a field is too long (PUB-2).
 */
export const PUBLIC_FORM_REFUSAL_REASONS = [
  "rate_limited",
  "security_check_failed",
  "security_check_unavailable",
  INVALID_CHARACTERS_REASON,
  INVALID_EMAIL_REASON,
  TOO_LONG_REASON,
] as const;

export type PublicFormRefusalReason =
  (typeof PUBLIC_FORM_REFUSAL_REASONS)[number];

export function isPublicFormRefusalReason(
  value: unknown
): value is PublicFormRefusalReason {
  return (
    typeof value === "string" &&
    (PUBLIC_FORM_REFUSAL_REASONS as readonly string[]).includes(value)
  );
}
