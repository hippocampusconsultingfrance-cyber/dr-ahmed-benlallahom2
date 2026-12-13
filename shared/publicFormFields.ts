/**
 * What the public forms take, read alike by the page before sending and by
 * the server (PUB-2), without zod so that the pages apply it too: an address
 * the server would refuse is refused under the field, a message too long is
 * stopped as it is typed, rather than sent to be refused with a failure that
 * invites sending it again.
 */
import { cleanTextInput } from "./textInputCleaning";

/** Longest email address the server takes (RFC 5321 path, the database column). */
export const EMAIL_ADDRESS_MAX_LENGTH = 320;

/** Longest message of the contact form and description of a GDPR request, shown with a counter. */
export const PUBLIC_FORM_MESSAGE_MAX_LENGTH = 5000;

/** Longest name and phone number of the contact form and of a GDPR request: the fields stop there, as the server does. */
export const PUBLIC_FORM_NAME_MAX_LENGTH = 255;
export const PUBLIC_FORM_PHONE_MAX_LENGTH = 50;

/** Longest medical question, shown with a counter (RUN-4). */
export const MEDICAL_QUESTION_MAX_LENGTH = 3000;

/**
 * Shortest medical question, by the language of the page it is asked from
 * (RUN-4), which the page and the server both follow: 30 characters in
 * French, English and German, 10 in Chinese, whose characters each carry
 * about three times as much meaning (the owner's choice of 13 December 2026).
 */
const MEDICAL_QUESTION_MIN_LENGTHS = { fr: 30, en: 30, de: 30, zh: 10 };

export function medicalQuestionMinLength(
  language: keyof typeof MEDICAL_QUESTION_MIN_LENGTHS
): number {
  return MEDICAL_QUESTION_MIN_LENGTHS[language];
}

/** Length of a medical question as the server counts it, cleaned first (cleanTextInput): spaces at either end do not count. */
export function medicalQuestionLength(question: string): number {
  return cleanTextInput(question).length;
}

// La règle de z.string().email() (zod 4), que le serveur appliquait jusque-là.
const EMAIL_ADDRESS =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

/**
 * Address an email can reach: one rule for the page and the server (booking,
 * RES-10; contact, GDPR request and medical question, PUB-2), so that the page
 * refuses under the field what the server would refuse ("jean.dupont@gmail",
 * "jean@gmailcom", "jean@gmail.c", "jean..x@exemple.fr"). A dot-separated
 * local part of letters, digits and _ ' + -, a domain with an extension of
 * two letters at least, 320 characters at most.
 */
export function isEmailAddress(value: string): boolean {
  return value.length <= EMAIL_ADDRESS_MAX_LENGTH && EMAIL_ADDRESS.test(value);
}
