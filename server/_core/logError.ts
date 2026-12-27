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
// Only the start of a message is read: nothing past it is kept, and the
// patterns below then take a bounded time on any message (a long token or
// base64 body without spaces). A word that this limit splits (an address,
// a URL's credentials) is left out when what was shortened before it brings
// it within the MESSAGE_LIMIT characters kept.
const MESSAGE_READ_LIMIT = 1_000;
// Where a library prints the values it was given after its text, in any
// case: Drizzle's query parameters (emails, password or session hashes);
// a connection string, the database password in it, however neon names it
// ("Connection string: …" up to 1.1, "(connection string: …)" from 1.2, the
// Neon-Connection-String header, connectionString=…); any postgres: or
// postgresql: URL, with or without credentials (its password can hide in
// its query, ?password=…, or anywhere in an invalid one); a URL of any
// other scheme with credentials (https://user:token@…); a password given
// as a keyword (password=…, password: …).
const PRINTED_VALUES =
  /\bparams:|(?:\bneon-)?connection[\s_-]*string\s*[:=]|postgres(?:ql)?:\/\/|\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]*@|\bpassword\s*[:=]/i;
// A password shorter than this is not looked for alone in a message: it
// would hide common words (local passwords such as « smoke »). Neon draws
// passwords of 16 characters.
const MIN_KEPT_OUT_PASSWORD_LENGTH = 8;
const KEPT_OUT_MARK = "[redacted]";
// The user and password of a connection string as written, even when no
// URL parser can read it: from the scheme to the last @ of the authority.
const WRITTEN_CREDENTIALS = /^\s*[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i;
// Neither side holds a slash: a path through a scoped package or pnpm's store
// (node_modules/@vercel/blob, .pnpm/pdfkit@0.17.2/…) stays readable.
const EMAIL_ADDRESS =
  /[^\s@<>()[\]"'`,;:/\\]+@[^\s@<>()[\]"'`,;:/\\]+\.[a-z]{2,}/gi;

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

// Where the passwords in use stand in `text`, up to `limit`: the spans of
// all their occurrences, overlapping or touching ones merged, in order. A
// search for fixed strings, in linear time.
function keptOutSpans(text: string, limit: number): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const password of keptOutPasswords)
    for (
      let at = text.indexOf(password);
      at >= 0 && at < limit;
      at = text.indexOf(password, at + 1)
    )
      spans.push([at, at + password.length]);
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function safeMessage(message: string): string {
  const read = message.slice(0, MESSAGE_READ_LIMIT);
  const spans = keptOutSpans(message, read.length);
  // Where the values printed start, looked for in the message as written (a
  // password in use that a marker holds, « postgres » in « postgres:// »,
  // must not hide it) and with the passwords in use blanked, length kept (one
  // glued before a marker, « …params: », must not hide its word boundary):
  // the earlier of the two.
  let blanked = "";
  let from = 0;
  for (const [start, stop] of spans) {
    const blankedStop = Math.min(stop, read.length);
    blanked += `${read.slice(from, start)}${"\u0001".repeat(blankedStop - start)}`;
    from = blankedStop;
  }
  blanked += read.slice(from);
  const markers = [read.search(PRINTED_VALUES), blanked.search(PRINTED_VALUES)];
  const printedAt = Math.min(...markers.filter(at => at >= 0));
  let end = Number.isFinite(printedAt) ? printedAt : read.length;
  // A password in use that the cut would split, or that holds the marker,
  // goes whole, as the mark, and the cut moves just after it (the spans are
  // apart: one at most).
  const split = spans.find(([start, stop]) => start < end && end < stop);
  if (split) end = split[1];
  // Otherwise, cut before what was printed, and the spaces or the bracket
  // that open it.
  else if (Number.isFinite(printedAt))
    while (end > 0 && /[\s([{]/.test(read[end - 1])) end--;
  let kept = "";
  from = 0;
  for (const [start, stop] of spans) {
    if (start >= end) break;
    kept += `${message.slice(from, start)}${KEPT_OUT_MARK}`;
    from = stop;
  }
  kept += message.slice(from, end);
  const shown = kept.replace(EMAIL_ADDRESS, "[email]");
  // The read limit split a word, and what was shortened before it brings it
  // within the characters kept: a piece of an address or of a URL's
  // credentials that no pattern recognizes any more. It is left out.
  const wordSplitAtReadLimit =
    !split &&
    end === MESSAGE_READ_LIMIT &&
    /\S/.test(read[end - 1]) &&
    /\S/.test(message[end] ?? " ");
  if (wordSplitAtReadLimit && shown.length <= MESSAGE_LIMIT)
    return shown.replace(/\s*\S+$/, "");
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
