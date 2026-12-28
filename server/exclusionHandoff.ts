import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import {
  SEALED_ADDRESS_MAX_LENGTH,
  SEALED_ADDRESS_PATTERN,
  SUPPRESSION_SCOPES,
  type SuppressionScope,
} from "../shared/prospection/constants";

/**
 * Sealed hand-off of an address from the site to the prospection robot
 * (design § 1 principle 5, § 7.5.2). The site never stores an opposed
 * address in clear in the hand-off table: it seals it for the robot, and
 * only the robot, which holds the private key, can open it (then normalizes
 * it and takes its fingerprint with its own pepper).
 *
 * Sealing, with node:crypto only:
 *  1. a new ephemeral X25519 key pair for each address;
 *  2. X25519 between the ephemeral private key and the robot's public key;
 *  3. HKDF-SHA256 of that shared secret, salted with the ephemeral public
 *     key followed by the robot's public key, info `prospection-handoff-v1`,
 *     to a 32-byte key;
 *  4. AES-256-GCM with a random 12-byte IV, the scope (`email` or `domain`)
 *     as additional authenticated data: a sealed email cannot be opened as a
 *     domain, and the reverse;
 *  5. `v1.<ephemeral public key>.<IV>.<ciphertext and tag>`, base64url.
 *
 * The robot's public key is the `x` member of its JWK (base64url of the 32
 * raw bytes). It is committed below by the owner once the key pair exists
 * (scripts/robot-handoff-keypair.ts); until then it is null and the site
 * hands nothing off ("not configured").
 */
export const EXCLUSION_HANDOFF_PUBLIC_KEY: string | null =
  "X4aGeLVZ2nfn4l3E7OzqmCMsdy0EJEmAg1TFEWMaUW0";

const VERSION = "v1";
const HKDF_INFO = "prospection-handoff-v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PUBLIC_KEY_X = /^[A-Za-z0-9_-]{43}$/;
const SEALED = new RegExp(SEALED_ADDRESS_PATTERN);

/** The longest value sealed: an address (at most 254 characters) or a domain, with room to spare under the inbox's 1,024 characters. */
export const SEALED_VALUE_MAX_CHARACTERS = 320;
const SEALED_VALUE_MAX_BYTES = 512;
/**
 * The shortest value sealed, in UTF-8 bytes: with the 16-byte tag, 2 bytes
 * make the 18 bytes (24 base64url characters) the inbox CHECK requires of
 * the last part; 1 byte would give 23. No address or domain is shorter.
 */
export const SEALED_VALUE_MIN_BYTES = 2;

export type HandoffErrorCode =
  | "handoff_not_configured"
  | "handoff_public_key_invalid"
  | "handoff_private_key_invalid"
  | "handoff_scope_invalid"
  | "handoff_value_invalid"
  | "handoff_sealed_invalid"
  | "handoff_unreadable";

/** The message is the code: never the address, the key or the sealed text. */
export class HandoffError extends Error {
  readonly code: HandoffErrorCode;
  constructor(code: HandoffErrorCode) {
    super(code);
    this.name = "HandoffError";
    this.code = code;
  }
}

function assertScope(scope: unknown): asserts scope is SuppressionScope {
  if (!(SUPPRESSION_SCOPES as readonly unknown[]).includes(scope))
    throw new HandoffError("handoff_scope_invalid");
}

/** The robot's public key from its committed `x`. */
function recipientPublicKey(publicKeyX: string): KeyObject {
  if (!PUBLIC_KEY_X.test(publicKeyX))
    throw new HandoffError("handoff_public_key_invalid");
  try {
    return createPublicKey({
      key: { kty: "OKP", crv: "X25519", x: publicKeyX },
      format: "jwk",
    });
  } catch {
    throw new HandoffError("handoff_public_key_invalid");
  }
}

/** The `x` (base64url of the 32 raw bytes) of an X25519 key, or of the public half of a private key. */
export function handoffPublicKeyX(key: KeyObject): string {
  if (key.asymmetricKeyType !== "x25519")
    throw new HandoffError("handoff_private_key_invalid");
  const publicKey = key.type === "private" ? createPublicKey(key) : key;
  const { x } = publicKey.export({ format: "jwk" });
  if (typeof x !== "string" || !PUBLIC_KEY_X.test(x))
    throw new HandoffError("handoff_private_key_invalid");
  return x;
}

/** The robot's private key from its base64 PKCS#8 (DER) form; throws unless it is an X25519 private key. */
export function parseHandoffPrivateKey(pkcs8Base64: string): KeyObject {
  const text = typeof pkcs8Base64 === "string" ? pkcs8Base64.trim() : "";
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0)
    throw new HandoffError("handoff_private_key_invalid");
  let key: KeyObject;
  try {
    key = createPrivateKey({
      key: Buffer.from(text, "base64"),
      format: "der",
      type: "pkcs8",
    });
  } catch {
    throw new HandoffError("handoff_private_key_invalid");
  }
  if (key.asymmetricKeyType !== "x25519")
    throw new HandoffError("handoff_private_key_invalid");
  return key;
}

/** A new key pair for the owner (scripts/robot-handoff-keypair.ts): the public `x` to commit, the private key for the vault. */
export function generateHandoffKeyPair(): {
  publicKeyX: string;
  privateKeyPkcs8: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKeyX: handoffPublicKeyX(publicKey),
    privateKeyPkcs8: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64"),
  };
}

function derivedKey(
  shared: Buffer,
  ephemeralPublic: Buffer,
  recipientPublic: Buffer
): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.concat([ephemeralPublic, recipientPublic]),
      HKDF_INFO,
      KEY_BYTES
    )
  );
}

/**
 * Seals an address (scope `email`) or a domain (scope `domain`) for the
 * robot. The value is sealed as given: the robot normalizes it once opened.
 * The text written always matches the inbox CHECK (SEALED_ADDRESS_PATTERN).
 * Throws `handoff_not_configured` while no public key is committed.
 */
export function sealForRobot(
  { scope, value }: { scope: SuppressionScope; value: string },
  publicKeyX: string | null = EXCLUSION_HANDOFF_PUBLIC_KEY
): string {
  assertScope(scope);
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > SEALED_VALUE_MAX_CHARACTERS ||
    Buffer.byteLength(value, "utf8") < SEALED_VALUE_MIN_BYTES ||
    Buffer.byteLength(value, "utf8") > SEALED_VALUE_MAX_BYTES
  )
    throw new HandoffError("handoff_value_invalid");
  if (publicKeyX === null) throw new HandoffError("handoff_not_configured");
  const recipient = recipientPublicKey(publicKeyX);
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralPublic = Buffer.from(
    handoffPublicKeyX(ephemeral.publicKey),
    "base64url"
  );
  const key = derivedKey(
    diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient }),
    ephemeralPublic,
    Buffer.from(publicKeyX, "base64url")
  );
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(scope, "utf8"));
  const sealed = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const text = [
    VERSION,
    ephemeralPublic.toString("base64url"),
    iv.toString("base64url"),
    sealed.toString("base64url"),
  ].join(".");
  // What the inbox CHECK and openSealed accept, or nothing.
  if (text.length > SEALED_ADDRESS_MAX_LENGTH || !SEALED.test(text))
    throw new HandoffError("handoff_value_invalid");
  return text;
}

/**
 * Opens what sealForRobot wrote, with the robot's private key and the
 * scope recorded beside the sealed text. Throws `handoff_sealed_invalid`
 * for a text of the wrong shape and `handoff_unreadable` when it does not
 * open: altered, sealed for another key, or for the other scope.
 */
export function openSealed(
  { sealed, scope }: { sealed: string; scope: SuppressionScope },
  privateKey: KeyObject
): string {
  assertScope(scope);
  if (
    typeof sealed !== "string" ||
    sealed.length > SEALED_ADDRESS_MAX_LENGTH ||
    !SEALED.test(sealed)
  )
    throw new HandoffError("handoff_sealed_invalid");
  if (
    privateKey.type !== "private" ||
    privateKey.asymmetricKeyType !== "x25519"
  )
    throw new HandoffError("handoff_private_key_invalid");
  const [, ephemeralX, ivText, payloadText] = sealed.split(".") as [
    string,
    string,
    string,
    string,
  ];
  const ephemeralPublic = Buffer.from(ephemeralX, "base64url");
  const iv = Buffer.from(ivText, "base64url");
  const payload = Buffer.from(payloadText, "base64url");
  // base64url may carry bits past the last byte: re-encoding tells a text
  // written by sealForRobot from one altered in those bits.
  if (
    ephemeralPublic.length !== KEY_BYTES ||
    iv.length !== IV_BYTES ||
    payload.length <= TAG_BYTES ||
    ephemeralPublic.toString("base64url") !== ephemeralX ||
    iv.toString("base64url") !== ivText ||
    payload.toString("base64url") !== payloadText
  )
    throw new HandoffError("handoff_sealed_invalid");
  let ephemeral: KeyObject;
  try {
    ephemeral = recipientPublicKey(ephemeralX);
  } catch {
    throw new HandoffError("handoff_sealed_invalid");
  }
  try {
    const key = derivedKey(
      diffieHellman({ privateKey, publicKey: ephemeral }),
      ephemeralPublic,
      Buffer.from(handoffPublicKeyX(privateKey), "base64url")
    );
    const decipher = createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(scope, "utf8"));
    decipher.setAuthTag(payload.subarray(payload.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(payload.subarray(0, payload.length - TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new HandoffError("handoff_unreadable");
  }
}
