import { describe, expect, it, vi } from "vitest";
import {
  CHUNK_RELOAD_GUARD_KEY,
  CHUNK_RELOAD_GUARD_MS,
  failedChunkUrl,
  installChunkLoadRecovery,
  loadWithoutReload,
} from "./chunkLoadRecovery";

const ORIGIN = "https://www.drahmedbenlallahom.com";

function fakeWindow(storage: "ok" | "blocked" = "ok") {
  const listeners = new Map<string, (event: Event) => void>();
  const store = new Map<string, string>();
  const target = {
    addEventListener: vi.fn(
      (type: string, listener: (event: Event) => void) => {
        listeners.set(type, listener);
      }
    ),
    sessionStorage: {
      getItem: (key: string) => {
        if (storage === "blocked") throw new Error("SecurityError");
        return store.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (storage === "blocked") throw new Error("SecurityError");
        store.set(key, value);
      },
    },
    location: { origin: ORIGIN, reload: vi.fn() },
    fetch: vi.fn(async () => new Response("")),
  };
  /** Comme le préchargement de Vite : l'évènement, puis `afterEvent` (l'import rejeté avec la même erreur). */
  const fire = async (payload: unknown, afterEvent?: () => void) => {
    const event = Object.assign(
      new Event("vite:preloadError", { cancelable: true }),
      { payload }
    );
    listeners.get("vite:preloadError")!(event);
    afterEvent?.();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { target, fire, store };
}

describe("reprise après un fragment JavaScript introuvable (redéploiement, retour arrière)", () => {
  it("retrouve l’URL du fragment dans les messages de Chrome et Firefox, jamais une autre origine", () => {
    expect(
      failedChunkUrl(
        new TypeError(
          `Failed to fetch dynamically imported module: ${ORIGIN}/static/BookingPage-OLDHASH0.js`
        ),
        ORIGIN
      )
    ).toBe(`${ORIGIN}/static/BookingPage-OLDHASH0.js`);
    expect(
      failedChunkUrl(
        new TypeError(
          `error loading dynamically imported module: ${ORIGIN}/static/Home-abc.js`
        ),
        ORIGIN
      )
    ).toBe(`${ORIGIN}/static/Home-abc.js`);
    expect(
      failedChunkUrl(new TypeError("Importing a module script failed."), ORIGIN)
    ).toBeNull();
    expect(
      failedChunkUrl(
        new TypeError(
          "Failed to fetch dynamically imported module: https://evil.example/static/x.js"
        ),
        ORIGIN
      )
    ).toBeNull();
  });

  it("recharge le fragment en contournant le cache puis recharge la page, une fois par minute au plus", async () => {
    let now = 1_000_000;
    const { target, fire, store } = fakeWindow();
    installChunkLoadRecovery(target as never, () => now);
    await fire(
      new TypeError(
        `Failed to fetch dynamically imported module: ${ORIGIN}/static/BookingPage-OLDHASH0.js`
      )
    );
    expect(target.fetch).toHaveBeenCalledWith(
      `${ORIGIN}/static/BookingPage-OLDHASH0.js`,
      { cache: "reload", credentials: "same-origin" }
    );
    expect(target.location.reload).toHaveBeenCalledTimes(1);
    expect(store.get(CHUNK_RELOAD_GUARD_KEY)).toBe(String(now));

    // Still failing right after the reload: no loop, the error page takes over.
    await fire(new TypeError("Importing a module script failed."));
    expect(target.location.reload).toHaveBeenCalledTimes(1);

    now += CHUNK_RELOAD_GUARD_MS;
    await fire(new TypeError("Importing a module script failed."));
    expect(target.location.reload).toHaveBeenCalledTimes(2);
  });

  /** Préchargement en arrière-plan en cours (loadWithoutReload) ; `fail` le fait échouer comme Vite, avec l'erreur de l'évènement. */
  function pendingPreload() {
    let fail!: (error: Error) => void;
    const preload = loadWithoutReload(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = reject;
        })
    );
    // Attendue dès maintenant : son rejet n'est jamais un rejet non traité.
    const outcome = preload.then(
      () => null,
      (error: unknown) => error
    );
    return { fail: (error: Error) => fail(error), outcome };
  }

  it("ne recharge rien quand un préchargement en arrière-plan échoue, que le navigateur nomme le fichier ou non (préférences cookies)", async () => {
    const { target, fire } = fakeWindow();
    installChunkLoadRecovery(target as never, () => 5_000_000);

    // Chrome et Firefox nomment le fichier : un simple survol ne recharge rien.
    const named = pendingPreload();
    const namedFailure = new TypeError(
      `Failed to fetch dynamically imported module: ${ORIGIN}/static/CookiePreferencesDialog-OLDHASH0.js`
    );
    await fire(namedFailure, () => named.fail(namedFailure));
    await expect(named.outcome).resolves.toBe(namedFailure);
    // Safari ne le nomme pas : reconnu quand même, à l'erreur même du préchargement.
    const unnamed = pendingPreload();
    const unnamedFailure = new TypeError("Importing a module script failed.");
    await fire(unnamedFailure, () => unnamed.fail(unnamedFailure));
    await expect(unnamed.outcome).resolves.toBe(unnamedFailure);
    expect(target.fetch).not.toHaveBeenCalled();
    expect(target.location.reload).not.toHaveBeenCalled();

    // Une fois fini, un fichier dont le visiteur a besoin est redemandé et la page rechargée.
    await fire(
      new TypeError(
        `Failed to fetch dynamically imported module: ${ORIGIN}/static/BookingPage-OLDHASH0.js`
      )
    );
    expect(target.fetch).toHaveBeenCalledWith(
      `${ORIGIN}/static/BookingPage-OLDHASH0.js`,
      { cache: "reload", credentials: "same-origin" }
    );
    expect(target.location.reload).toHaveBeenCalledTimes(1);
  });

  it("recharge comme avant un autre fichier qui échoue pendant un préchargement (la page ouverte pendant le bandeau)", async () => {
    const { target, fire } = fakeWindow();
    installChunkLoadRecovery(target as never, () => 6_000_000);
    const preload = pendingPreload();

    await fire(
      new TypeError(
        `Failed to fetch dynamically imported module: ${ORIGIN}/static/BookingPage-OLDHASH0.js`
      )
    );
    expect(target.fetch).toHaveBeenCalledWith(
      `${ORIGIN}/static/BookingPage-OLDHASH0.js`,
      { cache: "reload", credentials: "same-origin" }
    );
    expect(target.location.reload).toHaveBeenCalledTimes(1);

    // Le préchargement échoue ensuite à son tour : rien de plus.
    const failure = new TypeError(
      `Failed to fetch dynamically imported module: ${ORIGIN}/static/CookiePreferencesDialog-OLDHASH0.js`
    );
    await fire(failure, () => preload.fail(failure));
    await expect(preload.outcome).resolves.toBe(failure);
    expect(target.fetch).toHaveBeenCalledTimes(1);
    expect(target.location.reload).toHaveBeenCalledTimes(1);
  });

  it("recharge aussi sous Safari, qui ne nomme pas le fichier, quand un autre fichier échoue pendant un préchargement", async () => {
    const { target, fire, store } = fakeWindow();
    installChunkLoadRecovery(target as never, () => 7_000_000);
    const preload = pendingPreload();

    await fire(new TypeError("Importing a module script failed."));
    // Rien à redemander faute d'URL, mais la page est rechargée, une fois par minute au plus.
    expect(target.fetch).not.toHaveBeenCalled();
    expect(target.location.reload).toHaveBeenCalledTimes(1);
    expect(store.get(CHUNK_RELOAD_GUARD_KEY)).toBe(String(7_000_000));

    const failure = new TypeError("Importing a module script failed.");
    await fire(failure, () => preload.fail(failure));
    await expect(preload.outcome).resolves.toBe(failure);
    expect(target.location.reload).toHaveBeenCalledTimes(1);
  });

  it("ne recharge jamais automatiquement sans stockage de session (pas de boucle possible)", async () => {
    const { target, fire } = fakeWindow("blocked");
    installChunkLoadRecovery(target as never);
    await fire(
      new TypeError(
        `Failed to fetch dynamically imported module: ${ORIGIN}/static/Home-abc.js`
      )
    );
    expect(target.fetch).toHaveBeenCalledTimes(1);
    expect(target.location.reload).not.toHaveBeenCalled();
  });
});
