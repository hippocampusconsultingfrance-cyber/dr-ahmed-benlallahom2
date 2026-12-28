import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingHttpHeaders } from "node:http";

type RequestWithHeaders = { headers?: IncomingHttpHeaders };

export type LogErrorOptions = {
  /** The short reference the caller was given (internalErrorReference), or that of the record a report to the owner names. */
  ref?: string;
  /** The request served, for its x-vercel-id. */
  req?: RequestWithHeaders;
  level?: "error" | "warn";
};

const MESSAGE_LIMIT = 300;
// Only the start of a message is read, and a password of a connection string
// in use only where it starts within it: the patterns below then take a
// bounded time on any message (a long token or base64 body without spaces).
const MESSAGE_READ_LIMIT = 1_000;
// Where a library prints the values it was given after its text, in any
// case, even glued to the word before: Drizzle's query parameters (emails,
// password or session hashes); a connection string, the database password
// in it, however neon names it ("Connection string: …" up to 1.1,
// "(connection string: …)" from 1.2, the Neon-Connection-String header,
// connectionString=…); any postgres: or postgresql: URL, with or without
// credentials (its password can hide in its query, ?password=…, or anywhere
// in an invalid one); a URL of any other scheme with credentials
// (https://user:token@…, REDIS_URL_rediss://…: from the start of the
// scheme's run of characters, in linear time); a password given as a
// keyword (password=…, PGPASSWORD=…, password: …, "password":…, escaped
// once more \"password\":…).
const PRINTED_VALUES =
  /params:|(?:neon-)?connection[\s_-]*string\s*[:=]|postgres(?:ql)?:\/\/|(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^\s/?#@]*@|password\\?["']?\s*[:=]/i;
// A password shorter than this is not looked for alone in a message: it
// would hide common words (local passwords such as « smoke »). Neon draws
// passwords of 16 characters.
const MIN_KEPT_OUT_PASSWORD_LENGTH = 8;
const KEPT_OUT_MARK = "[redacted]";
const EMAIL_MARK = "[email]";
// The user and password of a connection string as written, even when no
// URL parser can read it: from the scheme to the last @ of the authority.
const WRITTEN_CREDENTIALS = /^\s*[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i;
// Neither side holds a slash: a path through a scoped package or pnpm's store
// (node_modules/@vercel/blob, .pnpm/pdfkit@0.17.2/…) stays readable.
const EMAIL_ADDRESS =
  /[^\s@<>()[\]"'`,;:/\\]+@[^\s@<>()[\]"'`,;:/\\]+\.[a-z]{2,}/gi;
// What a word that the read limit splits can end with, its addresses and
// passwords already marks (\uE000, \uE001: characters of a scheme or of an
// address here): a URL up to its credentials, whatever mark took its
// scheme; or a run of 64 characters at most (an address's local part, RFC
// 5321) after a character that ends one, then the domain after its @.
const SPLIT_PIECE =
  /(?:(?<![a-z0-9+.\uE000\uE001-])[a-z0-9+.\uE000\uE001-]+:\/\/[^\s/?#@]*|(?<![^\s@<>()[\]"'`,;:/\\])[^\s@<>()[\]"'`,;:/\\]{1,64}(?:@[^\s@<>()[\]"'`,;:/\\]{0,255})?)$/i;

const requestLogStorage = new AsyncLocalStorage<{ vercelId?: string }>();

function vercelIdOf(req: RequestWithHeaders | undefined): string | undefined {
  const value = req?.headers?.["x-vercel-id"];
  const id = Array.isArray(value) ? value[0] : value;
  return id ? id.slice(0, 128) : undefined;
}

/**
 * Runs `run` with the x-vercel-id of `req` for the lines logged meanwhile by
 * code that has no request at hand (database, candidate portal): the tRPC
 * procedures and the scheduled jobs run inside it.
 */
export function runWithRequestLog<T>(
  req: RequestWithHeaders | undefined,
  run: () => T
): T {
  return requestLogStorage.run({ vercelId: vercelIdOf(req) }, run);
}

// The passwords of the connection strings in use (keepPasswordOutOfLogs).
let keptOutPasswords: string[] = [];

/**
 * The password of `connectionString` never appears in a line logged from
 * now on, even alone, in any of its forms: as written, decoded, or as a URL
 * parser writes it back. Called by the code that creates a database client
 * (getDb, the robot's createRobotDb) before it uses the string, valid or not.
 */
export function keepPasswordOutOfLogs(connectionString: string): void {
  const written = WRITTEN_CREDENTIALS.exec(connectionString)?.[1];
  const forms = new Set<string>(keptOutPasswords);
  if (written?.includes(":")) {
    const password = written.slice(written.indexOf(":") + 1);
    forms.add(password);
    try {
      forms.add(decodeURIComponent(password));
    } catch {
      // Not decodable: as written only.
    }
  }
  try {
    const { password } = new URL(connectionString.trim());
    forms.add(password);
    forms.add(decodeURIComponent(password));
  } catch {
    // Not readable as a URL: as written only.
  }
  keptOutPasswords = [...forms].filter(
    form => form.length >= MIN_KEPT_OUT_PASSWORD_LENGTH
  );
}

// What is replaced in a message: the passwords in use and the email
// addresses, each where it stands in the message as written, from `start`
// to `stop`; overlapping or touching ones go together, as one mark, that of
// a password if one is among them.
type Hidden = { start: number; stop: number; mark: string };

function merged(parts: Hidden[]): Hidden[] {
  const sorted = [...parts].sort((a, b) => a.start - b.start);
  const runs: Hidden[] = [];
  for (const part of sorted) {
    const last = runs.at(-1);
    if (last && part.start <= last.stop) {
      last.stop = Math.max(last.stop, part.stop);
      if (part.mark === KEPT_OUT_MARK) last.mark = KEPT_OUT_MARK;
    } else runs.push({ ...part });
  }
  return runs;
}

// The passwords in use where they start within what is read, and these
// with the addresses read.
function hiddenParts(
  message: string,
  read: string
): { passwords: Hidden[]; hidden: Hidden[] } {
  const parts: Hidden[] = [];
  for (const password of keptOutPasswords) {
    // An occurrence that starts within what is read ends before this.
    const scope = message.slice(0, read.length + password.length - 1);
    for (
      let at = scope.indexOf(password);
      at >= 0;
      at = scope.indexOf(password, at + 1)
    )
      parts.push({
        start: at,
        stop: at + password.length,
        mark: KEPT_OUT_MARK,
      });
  }
  const passwords = merged(parts);
  for (const address of read.matchAll(EMAIL_ADDRESS))
    parts.push({
      start: address.index,
      stop: address.index + address[0].length,
      mark: EMAIL_MARK,
    });
  return { passwords, hidden: merged(parts) };
}

function safeMessage(message: string): string {
  const read = message.slice(0, MESSAGE_READ_LIMIT);
  const { passwords, hidden } = hiddenParts(message, read);
  // Where the values printed start, looked for in the message as written,
  // and with the passwords in use alone blanked (length kept: one that holds
  // a space or a slash must not hide the credentials of a URL, nor an
  // address its tail and the URL's host make): the earlier.
  let blanked = "";
  let from = 0;
  for (const { start, stop } of passwords) {
    const blankedStop = Math.min(stop, read.length);
    blanked += `${read.slice(from, start)}${"\u0001".repeat(blankedStop - start)}`;
    from = blankedStop;
  }
  blanked += read.slice(from);
  const printedAt = Math.min(
    ...[read, blanked]
      .map(text => text.search(PRINTED_VALUES))
      .filter(at => at >= 0)
  );
  let end = Number.isFinite(printedAt) ? printedAt : read.length;
  // A password or an address that the cut would split, or a password that
  // the read limit splits, goes whole, as its mark, and the cut moves just
  // after it (they are apart: one at most). Otherwise, cut before what was
  // printed, and the spaces or the bracket that open it.
  const split = hidden.find(({ start, stop }) => start < end && end < stop);
  if (split) end = split.stop;
  else if (Number.isFinite(printedAt))
    while (end > 0 && /[\s([{]/.test(read[end - 1])) end--;
  // Each part that starts before the cut goes whole, as its mark; `marked`
  // is the same text, of the same length, with a password's mark as \uE000
  // and an address's as \uE001 (private use: one written in the message
  // can only make more of it hidden).
  let shown = "";
  let marked = "";
  from = 0;
  for (const { start, stop, mark } of hidden) {
    if (start >= end) break;
    const before = message.slice(from, start);
    shown += `${before}${mark}`;
    marked += `${before}${(mark === KEPT_OUT_MARK ? "\uE000" : "\uE001").repeat(mark.length)}`;
    from = stop;
  }
  const rest = message.slice(from, Math.max(from, end));
  shown += rest;
  marked += rest;
  // The read limit split the last word kept: what it ends with that could be
  // a piece of an address or of a URL's credentials no pattern recognizes
  // any more (SPLIT_PIECE) is left out as soon as it starts within the
  // characters kept, or becomes the mark when a password in use is among it.
  const splitAtReadLimit =
    end > read.length ||
    (end === read.length &&
      message.length > end &&
      /\S/.test(message[end - 1]) &&
      /\S/.test(message[end]));
  if (splitAtReadLimit) {
    const piece = marked.search(SPLIT_PIECE);
    if (piece >= 0 && piece < MESSAGE_LIMIT)
      shown = marked.slice(piece).includes("\uE000")
        ? `${shown.slice(0, piece)}${KEPT_OUT_MARK}`
        : shown.slice(0, piece).trimEnd();
  }
  return shown.slice(0, MESSAGE_LIMIT);
}

function errorCode(error: unknown): string | undefined {
  for (
    let current: unknown = error, depth = 0;
    current && typeof current === "object" && depth < 4;
    depth += 1
  ) {
    const { code, providerErrorName, providerError } = current as {
      code?: unknown;
      providerErrorName?: unknown;
      providerError?: { name?: unknown } | null;
    };
    if (typeof code === "string" && code) return code;
    // Resend answers an error name (validation_error, rate_limit_exceeded), kept by notifications.ts.
    const resendName = providerErrorName ?? providerError?.name;
    if (typeof resendName === "string" && resendName) return resendName;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * The server's error log line (EXPL-11): one JSON object on one line, whose
 * fields Vercel's logs and a log drain read. `label` says where it failed (a
 * constant, never data); then `ref`, the error's `name` and `code`
 * (PostgreSQL's SQLSTATE, Stripe's or Node's code, the error name Resend
 * answered), its `message` and `cause` cut before the values printed after
 * them, without any email address nor the password of a connection string
 * in use (keepPasswordOutOfLogs), and the request's `vercelId`, from
 * `req` or the tRPC call or scheduled job under way. Never the error object
 * itself: its fields (Drizzle's params, PostgreSQL's detail) hold the rows' values.
 */
export function logError(
  label: string,
  error: unknown,
  options: LogErrorOptions = {}
): void {
  const line: Record<string, string> = { label };
  if (options.ref) line.ref = options.ref;
  line.name = error instanceof Error ? error.name : "UnknownError";
  const code = errorCode(error);
  if (code) line.code = code;
  if (error instanceof Error) {
    if (error.message) line.message = safeMessage(error.message);
    if (error.cause instanceof Error)
      line.cause = `${error.cause.name}: ${safeMessage(error.cause.message)}`;
  }
  const vercelId = options.req
    ? vercelIdOf(options.req)
    : requestLogStorage.getStore()?.vercelId;
  if (vercelId) line.vercelId = vercelId;
  console[options.level ?? "error"](JSON.stringify(line));
}
