import { normalizeDomain } from "./normalize";

/**
 * Public webmail domains: anyone can open a mailbox there, so a domain of
 * this list never names an establishment. An exclusion by domain refuses
 * them (it would exclude every user of the service, design § 7.5.1), and
 * the robot's rights contact may not be one of them (a professional
 * mailbox, design § 7.7). Written in normalized form (normalizeDomain).
 */
export const PUBLIC_WEBMAIL_DOMAINS: ReadonlySet<string> = new Set([
  // International services
  "aol.com",
  "fastmail.com",
  "gmail.com",
  "gmx.com",
  "gmx.net",
  "googlemail.com",
  "hey.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "mac.com",
  "mail.com",
  "me.com",
  "msn.com",
  "outlook.com",
  "pm.me",
  "proton.me",
  "protonmail.com",
  "tuta.io",
  "tutanota.com",
  "yahoo.com",
  "yandex.com",
  "zoho.com",
  // France
  "aliceadsl.fr",
  "bbox.fr",
  "club-internet.fr",
  "free.fr",
  "gmx.fr",
  "hotmail.fr",
  "laposte.net",
  "live.fr",
  "neuf.fr",
  "numericable.fr",
  "orange.fr",
  "outlook.fr",
  "sfr.fr",
  "wanadoo.fr",
  "yahoo.fr",
  // Other European services
  "btinternet.com",
  "gmx.de",
  "hotmail.co.uk",
  "libero.it",
  "mail.ru",
  "skynet.be",
  "t-online.de",
  "virgilio.it",
  "web.de",
  "yahoo.co.uk",
  "yahoo.de",
  "yahoo.es",
  "yahoo.it",
  "yandex.ru",
]);

/** Whether a domain, in any of its written forms, is a public webmail domain; false for what is not a domain. */
export function isPublicWebmailDomain(domain: string): boolean {
  try {
    return PUBLIC_WEBMAIL_DOMAINS.has(normalizeDomain(domain));
  } catch {
    return false;
  }
}
