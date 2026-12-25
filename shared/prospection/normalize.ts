/**
 * One written form per address, so that an exclusion recorded from one
 * spelling matches every other spelling of the same address (design § 7.5.1:
 * the fingerprint is taken on this form). The site, the robot and the
 * imports all go through these two functions.
 *
 * - The full-width ASCII forms that an East Asian keyboard types
 *   (ｊｅａｎ＠ｅｘａｍｐｌｅ．ｃｏｍ) become their ASCII letters first.
 * - Unicode NFC: an accent typed as one character or as a letter followed
 *   by a combining mark gives the same text.
 * - Lower case, on the local part as on the domain.
 * - The domain goes through the WHATWG URL host parser (UTS #46): an
 *   internationalised name, written in Unicode or already in punycode,
 *   comes out in its ASCII (punycode) form, full-width dots included.
 *
 * Anything that is not a plain address (an IP address, a port, a path, a
 * quoted local part, invisible characters…) is refused with an error whose
 * message is a code, never the value.
 */

export type NormalizeErrorCode = "email_invalid" | "domain_invalid";

export class ProspectionNormalizeError extends Error {
  readonly code: NormalizeErrorCode;
  constructor(code: NormalizeErrorCode) {
    super(code);
    this.name = "ProspectionNormalizeError";
    this.code = code;
  }
}

const DOMAIN_MAX_LENGTH = 253;
const EMAIL_MAX_LENGTH = 254;
const LOCAL_PART_MAX_LENGTH = 64;

/** U+FF01–U+FF5E are the full-width forms of U+0021–U+007E; U+3000 is the ideographic space. */
function foldFullWidth(value: string): string {
  return value.replace(/[\uFF01-\uFF5E\u3000]/g, character =>
    character === "\u3000"
      ? " "
      : String.fromCharCode(character.charCodeAt(0) - 0xfee0)
  );
}

/** Characters that never belong to a host name as written in an address: an authority, a port, a path, a blank. */
const NOT_A_HOST = /[/\\?#@:%\s\p{Cc}]/u;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TOP_LEVEL_LABEL = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

function domainOrNull(value: string): string | null {
  const text = foldFullWidth(value).normalize("NFC").trim();
  if (!text || NOT_A_HOST.test(text)) return null;
  let host: string;
  try {
    host = new URL(`http://${text}/`).hostname;
  } catch {
    return null;
  }
  // An IPv6 address keeps its brackets; an IPv4 address (or a number the
  // parser reads as one) ends with a numeric label, refused below.
  if (host.startsWith("[")) return null;
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.length > DOMAIN_MAX_LENGTH) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every(label => LABEL.test(label)))
    return null;
  if (!TOP_LEVEL_LABEL.test(labels[labels.length - 1]!)) return null;
  return host;
}

/** The ASCII (punycode), lower-case form of a domain name; throws on anything else. */
export function normalizeDomain(value: string): string {
  const domain = typeof value === "string" ? domainOrNull(value) : null;
  if (domain === null) throw new ProspectionNormalizeError("domain_invalid");
  return domain;
}

/**
 * Characters a local part may not hold here: those that need quoting
 * (RFC 5322 specials), blanks, controls and invisible format characters
 * (a zero-width space would make two addresses look the same).
 */
const NOT_IN_LOCAL_PART = /["(),:;<>[\]\\@\s\p{Cc}\p{Cf}\p{Z}]/u;

/** The normalized form of an email address (`local@domain`); throws on anything else. */
export function normalizeEmail(value: string): string {
  if (typeof value !== "string")
    throw new ProspectionNormalizeError("email_invalid");
  const text = foldFullWidth(value).normalize("NFC").trim();
  const at = text.indexOf("@");
  if (at <= 0 || at !== text.lastIndexOf("@"))
    throw new ProspectionNormalizeError("email_invalid");
  const local = text.slice(0, at).toLowerCase().normalize("NFC");
  if (
    local.length > LOCAL_PART_MAX_LENGTH ||
    NOT_IN_LOCAL_PART.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..")
  )
    throw new ProspectionNormalizeError("email_invalid");
  const domain = domainOrNull(text.slice(at + 1));
  if (domain === null) throw new ProspectionNormalizeError("email_invalid");
  const email = `${local}@${domain}`;
  if (email.length > EMAIL_MAX_LENGTH)
    throw new ProspectionNormalizeError("email_invalid");
  return email;
}
