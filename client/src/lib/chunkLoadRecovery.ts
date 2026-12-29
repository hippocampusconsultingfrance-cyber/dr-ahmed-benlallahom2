/**
 * Recovery when a lazily loaded page cannot be loaded ("vite:preloadError").
 *
 * Hashed files under /static/ are cached for a year as immutable. When the
 * site is redeployed while a tab is open, that tab asks for chunk names that
 * no longer exist; whatever comes back (a 404, or the HTML fallback) is then
 * cached under the chunk's URL for a year. Even if that deployment comes back
 * (Instant Rollback), the browser would keep the cached failure.
 *
 * So, once per minute at most: the failed chunk is fetched again bypassing
 * the HTTP cache (`cache: "reload"` replaces the cached entry), then the page
 * is reloaded, which loads the current index.html and its current chunks.
 * Without session storage (private mode, blocked storage) the page is not
 * reloaded automatically, so a broken deployment can never cause a reload
 * loop: the error page with its "Réessayer" button is shown instead.
 *
 * A file whose failure its caller handles in place (loadWithoutReload: the
 * cookie preferences window, whether preloaded or opened) reloads nothing when
 * it fails: a failed preload is retried when the window is opened, and a failed
 * opening shows the window's fallback panel, which still lets the visitor
 * choose and tells them to reload the page. Only its own failure is spared: any
 * other file that fails meanwhile (the page being opened, in any browser,
 * Safari included) is recovered as above.
 */
export const CHUNK_RELOAD_GUARD_KEY = "abl:chunk-reload-at";
export const CHUNK_RELOAD_GUARD_MS = 60_000;

/**
 * Errors that loads run through loadWithoutReload failed with. Vite dispatches
 * "vite:preloadError" with the error as `payload`, then rejects the import
 * with that same error: the listener below waits for the pending promise
 * callbacks before deciding, so that such a load's own failure is known by then.
 */
const failuresWithoutReload = new WeakSet<object>();

/**
 * Runs `load`, whose failure its caller handles in place (the cookie
 * preferences window: preloaded once the page has loaded while the banner
 * shows or when « Gérer les cookies » is hovered or focused, and opened by
 * React.lazy, which may share a preload still under way). Its own failure
 * never reloads the page, which would lose what the visitor was typing,
 * whatever the timing and whether the visitor used the mouse or the keyboard.
 * Another file that fails meanwhile is still recovered.
 */
export function loadWithoutReload<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((error: unknown) => {
    if (typeof error === "object" && error !== null)
      failuresWithoutReload.add(error);
    throw error;
  });
}

/** Same-origin /static/ URL named in a module loading error (Chrome, Edge, Firefox name it; Safari does not). */
export function failedChunkUrl(error: unknown, origin: string): string | null {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  for (const candidate of message.match(/https?:\/\/[^\s"'<>]+/g) ?? []) {
    try {
      const url = new URL(candidate);
      if (url.origin === origin && url.pathname.startsWith("/static/"))
        return url.href;
    } catch {
      // Not a URL: keep looking.
    }
  }
  return null;
}

type RecoveryWindow = Pick<Window, "addEventListener" | "sessionStorage"> & {
  location: Pick<Location, "origin" | "reload">;
  fetch: typeof fetch;
};

export function installChunkLoadRecovery(
  target: RecoveryWindow = window,
  now: () => number = Date.now
) {
  target.addEventListener("vite:preloadError", event => {
    const payload = (event as Event & { payload?: unknown }).payload;
    // After the promise callbacks still pending: the rejection that follows this event has then
    // reached loadWithoutReload, if the failure is that of a load run through it.
    setTimeout(() => {
      if (
        typeof payload === "object" &&
        payload !== null &&
        failuresWithoutReload.has(payload)
      )
        return;
      recover(payload);
    }, 0);
  });

  function recover(payload: unknown) {
    let canReload = false;
    try {
      const last = Number(
        target.sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) ?? 0
      );
      if (now() - last >= CHUNK_RELOAD_GUARD_MS) {
        target.sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, String(now()));
        canReload = true;
      }
    } catch {
      canReload = false;
    }
    const url = failedChunkUrl(payload, target.location.origin);
    const refreshed = url
      ? target.fetch(url, { cache: "reload", credentials: "same-origin" }).then(
          () => undefined,
          () => undefined
        )
      : Promise.resolve();
    if (canReload) void refreshed.then(() => target.location.reload());
  }
}
