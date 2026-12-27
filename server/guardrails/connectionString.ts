/**
 * The connection string given to the Neon HTTP driver, checked before the
 * driver is created, by the site (getDb) and by the robot (createRobotDb).
 * Up to version 1.1, `neon()` refused an invalid string as soon as it was
 * created; from 1.2 it takes any string and refuses it only at the first
 * query, in a message that repeats it, password included. Checked here
 * first, an invalid string still means no database at once, and the reason
 * given holds nothing of the string.
 *
 * Whatever either version refuses is refused here: a string that `new URL`
 * cannot read, as such or once its scheme is replaced by http: (both read
 * its parts that way, and 1.2 rebuilds the string from that reading), or
 * whose user, password or database 1.1 could not decode; then a scheme other
 * than postgresql: or postgres:, no user, no host (or the placeholder host
 * "-" of 1.2), no database (1.2). It imports nothing (isolation.test.ts).
 */

export const INVALID_CONNECTION_STRING =
  "Database connection string provided to `neon()` is not a valid URL.";
export const INCOMPLETE_CONNECTION_STRING =
  "Database connection string for `neon()` must be a postgresql: or postgres: URL with a user, a host and a database.";

/** Why `connectionString` cannot be given to `neon()`, in words that name nothing of it, or null. */
export function connectionStringProblem(
  connectionString: string
): string | null {
  let protocol: string;
  let url: URL;
  try {
    protocol = new URL(connectionString).protocol;
    url = new URL(`http:${connectionString.slice(protocol.length)}`);
    for (const part of [url.username, url.password, url.pathname])
      decodeURIComponent(part);
  } catch {
    return INVALID_CONNECTION_STRING;
  }
  if (
    (protocol !== "postgresql:" && protocol !== "postgres:") ||
    url.username === "" ||
    url.hostname === "" ||
    url.hostname === "-" ||
    url.pathname === "" ||
    url.pathname === "/"
  )
    return INCOMPLETE_CONNECTION_STRING;
  return null;
}
