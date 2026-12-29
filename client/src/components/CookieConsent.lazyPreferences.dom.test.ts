// @vitest-environment happy-dom
import { createElement } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// La fenêtre des préférences cookies est chargée à la demande, hors du fichier d'entrée
// (PERFORMANCE_BUDGET.md, 29 décembre 2026) : préchargée sous le bandeau une fois la première page
// affichée (lib/firstPageShown.ts, puis navigateur au repos), ou au survol et au focus de « Gérer
// les cookies » ; si son fichier ne peut pas être chargé, un panneau la
// remplace, qui laisse faire le choix, et le bandeau reste utilisable. Chaque test repart de modules
// neufs (vi.resetModules, vi.doMock) : CookieConsent garde le chargement de la fenêtre d'un rendu à
// l'autre.

const loading: {
  requests: number;
  fail: boolean;
  /** Retient le module de la fenêtre jusqu'à ce que le test le libère, comme un réseau lent. */
  held: Promise<void> | null;
} = { requests: 0, fail: false, held: null };

/** Retient le chargement de la fenêtre ; renvoie de quoi le laisser aboutir. */
function holdPreferencesModule() {
  let release = () => {};
  loading.held = new Promise<void>(resolve => {
    release = resolve;
  });
  return release;
}

type Consent = "none" | "accepted" | "refused";

/** Avec pageShown (par défaut), la page est déjà affichée, comme quand App monte le bandeau à côté d'elle. */
async function mount(consent: Consent, { pageShown = true } = {}) {
  vi.resetModules();
  // Compte les demandes du module de la fenêtre ; en échec, comme un fichier introuvable après un redéploiement.
  vi.doMock("./CookiePreferencesDialog", async importOriginal => {
    loading.requests += 1;
    if (loading.held) await loading.held;
    if (loading.fail)
      throw new TypeError(
        "Failed to fetch dynamically imported module: https://drahmedbenlallahom.com/static/CookiePreferencesDialog-OLDHASH0.js"
      );
    return importOriginal();
  });
  const cookieConsent = await import("./CookieConsent");
  const { markFirstPageShown } = await import("@/lib/firstPageShown");
  if (pageShown) markFirstPageShown();
  const { COOKIE_CONSENT_STORAGE_KEY, createCookieConsent } =
    await import("./cookieConsentState");
  const { LanguageProvider } = await import("@/contexts/LanguageContext");
  if (consent !== "none")
    localStorage.setItem(
      COOKIE_CONSENT_STORAGE_KEY,
      JSON.stringify(createCookieConsent(consent === "accepted"))
    );
  render(
    createElement(
      LanguageProvider,
      null,
      createElement("main", null, createElement("h1", null, "Accueil")),
      createElement(cookieConsent.ManageCookiesButton),
      createElement(cookieConsent.default)
    )
  );
  const savedConsent = () =>
    JSON.parse(localStorage.getItem(COOKIE_CONSENT_STORAGE_KEY) ?? "null");
  return {
    ...cookieConsent,
    copy: cookieConsent.cookieCopy.fr,
    markFirstPageShown,
    savedConsent,
  };
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  loading.requests = 0;
  loading.fail = false;
  loading.held = null;
  // React signale l'erreur que la frontière de la fenêtre a interceptée.
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  consoleError.mockRestore();
});

describe("fenêtre des préférences cookies chargée à la demande", () => {
  it("la précharge sous le bandeau une fois la page affichée, puis l'ouvre sur « Personnaliser » avec le focus, et le rend au bouton à la fermeture", async () => {
    const { copy, loadCookiePreferencesDialog, savedConsent } =
      await mount("none");
    expect(document.querySelector(".cookie-consent-banner")).not.toBeNull();
    await waitFor(() => expect(loading.requests).toBe(1));
    await loadCookiePreferencesDialog();

    const customize = screen.getByRole("button", { name: copy.customize });
    customize.focus();
    fireEvent.click(customize);
    const dialog = await screen.findByRole("dialog", { name: copy.settings });
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true)
    );
    expect(
      (within(dialog).getAllByRole("checkbox")[1] as HTMLInputElement).checked
    ).toBe(false);

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: copy.settings })).toBeNull()
    );
    await waitFor(() => expect(document.activeElement).toBe(customize));
    expect(loading.requests).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: copy.acceptAll }));
    expect(savedConsent()).toMatchObject({ performance: true });
    expect(document.querySelector(".cookie-consent-banner")).toBeNull();
  });

  it("ouvre la fenêtre demandée pendant son chargement, une fois le module arrivé, avec le focus dedans, et le rend au bouton sur Échap", async () => {
    const release = holdPreferencesModule();
    // Page pas encore affichée : rien n'est préchargé, c'est le clic qui demande la fenêtre.
    const { copy } = await mount("none", { pageShown: false });
    const customize = screen.getByRole("button", { name: copy.customize });
    customize.focus();
    fireEvent.click(customize);
    await waitFor(() => expect(loading.requests).toBe(1));
    // Module en route : rien n'est affiché et le focus reste sur « Personnaliser ».
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByRole("dialog", { name: copy.settings })).toBeNull();
    expect(document.activeElement).toBe(customize);

    release();
    const dialog = await screen.findByRole("dialog", { name: copy.settings });
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true)
    );
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: copy.settings })).toBeNull()
    );
    await waitFor(() => expect(document.activeElement).toBe(customize));
    expect(loading.requests).toBe(1);
  });

  it("attend que la page ouverte soit affichée pour la précharger sous le bandeau, sans lui disputer le réseau", async () => {
    const { loadCookiePreferencesDialog, markFirstPageShown } = await mount(
      "none",
      { pageShown: false }
    );
    expect(document.querySelector(".cookie-consent-banner")).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(loading.requests).toBe(0);

    markFirstPageShown();
    await waitFor(() => expect(loading.requests).toBe(1));
    await loadCookiePreferencesDialog();
  });

  it("ne précharge rien sous un bandeau fermé avant que la page soit affichée", async () => {
    const { copy, markFirstPageShown } = await mount("none", {
      pageShown: false,
    });
    const banner = document.querySelector<HTMLElement>(
      ".cookie-consent-banner"
    )!;
    fireEvent.click(within(banner).getByRole("button", { name: copy.close }));
    expect(document.querySelector(".cookie-consent-banner")).toBeNull();

    markFirstPageShown();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(loading.requests).toBe(0);
  });

  it("ne télécharge rien quand le choix est déjà fait, puis précharge au survol de « Gérer les cookies »", async () => {
    const { copy, loadCookiePreferencesDialog } = await mount("accepted");
    const manage = screen.getByRole("button", { name: copy.manage });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(document.querySelector(".cookie-consent-banner")).toBeNull();
    expect(loading.requests).toBe(0);

    fireEvent.pointerEnter(manage);
    await waitFor(() => expect(loading.requests).toBe(1));
    await loadCookiePreferencesDialog();
    fireEvent.click(manage);
    const dialog = await screen.findByRole("dialog", { name: copy.settings });
    expect(
      (within(dialog).getAllByRole("checkbox")[1] as HTMLInputElement).checked
    ).toBe(true);
    expect(loading.requests).toBe(1);
  });

  it("précharge aussi quand « Gérer les cookies » est atteint au clavier", async () => {
    const { copy } = await mount("refused");
    const manage = screen.getByRole("button", { name: copy.manage });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(loading.requests).toBe(0);
    manage.focus();
    await waitFor(() => expect(loading.requests).toBe(1));
  });
});

describe("fenêtre des préférences cookies introuvable (chargement en échec)", () => {
  it("laisse le bandeau utilisable et affiche à la place de la fenêtre un panneau qui explique l'échec et prend le focus", async () => {
    loading.fail = true;
    const { copy, savedConsent } = await mount("none");
    // Le préchargement a échoué sans bruit : le bandeau est toujours là.
    await waitFor(() => expect(loading.requests).toBe(1));
    expect(document.querySelector(".cookie-consent-banner")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: copy.customize }));
    const panel = await screen.findByRole("alertdialog", {
      name: copy.settings,
    });
    expect(panel.textContent).toContain(copy.preferencesUnavailable);
    expect(copy.preferencesUnavailable).toBe(
      "Le détail des préférences n’a pas pu être chargé. Vous pouvez faire votre choix ici, ou recharger la page pour réessayer."
    );
    await waitFor(() => expect(document.activeElement).toBe(panel));
    // La page reste affichée : l'échec n'atteint pas la frontière d'erreur de l'application.
    expect(screen.getByRole("heading", { name: "Accueil" })).toBeTruthy();

    // Les boutons du bandeau gardent leur effet.
    const banner = document.querySelector<HTMLElement>(
      ".cookie-consent-banner"
    )!;
    fireEvent.click(
      within(banner).getByRole("button", { name: copy.essential })
    );
    expect(savedConsent()).toMatchObject({ performance: false });
    expect(document.querySelector(".cookie-consent-banner")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("depuis « Gérer les cookies » : Fermer et Échap rendent le focus au bouton, et le choix reste possible dans le panneau", async () => {
    loading.fail = true;
    const { copy, savedConsent } = await mount("refused");
    const manage = screen.getByRole("button", { name: copy.manage });

    manage.focus();
    fireEvent.click(manage);
    let panel = await screen.findByRole("alertdialog", { name: copy.settings });
    await waitFor(() => expect(document.activeElement).toBe(panel));
    fireEvent.click(within(panel).getByRole("button", { name: copy.close }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(manage));

    fireEvent.click(manage);
    panel = await screen.findByRole("alertdialog", { name: copy.settings });
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(manage));

    fireEvent.click(manage);
    panel = await screen.findByRole("alertdialog", { name: copy.settings });
    fireEvent.click(
      within(panel).getByRole("button", { name: copy.acceptAll })
    );
    expect(savedConsent()).toMatchObject({ performance: true });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("est une fenêtre modale : Tab et Maj+Tab bouclent entre son premier et son dernier bouton, Échap la ferme même focus sorti, et le focus revient au bouton", async () => {
    loading.fail = true;
    const { copy } = await mount("refused");
    const manage = screen.getByRole("button", { name: copy.manage });

    manage.focus();
    fireEvent.click(manage);
    const panel = await screen.findByRole("alertdialog", {
      name: copy.settings,
    });
    expect(panel.getAttribute("aria-modal")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(panel));
    const buttons = within(panel).getAllByRole("button");
    expect(buttons.map(button => button.textContent)).toEqual([
      copy.close,
      copy.essential,
      copy.acceptAll,
    ]);
    const [first, middle, last] = buttons;

    // Depuis le panneau lui-même, focus placé à l'ouverture.
    fireEvent.keyDown(panel, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    panel.focus();
    fireEvent.keyDown(panel, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    // Aux deux bouts, la tabulation boucle.
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    // Entre les deux, le navigateur passe au bouton suivant comme d'habitude.
    middle.focus();
    expect(fireEvent.keyDown(middle, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(middle, { key: "Tab", shiftKey: true })).toBe(
      true
    );
    // Focus sorti du panneau (clic à côté) : Tab l'y ramène.
    middle.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    // Échap, le focus hors du panneau, le ferme et rend le focus à « Gérer les cookies ».
    first.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(manage));

    // Panneau fermé : Tab et Échap ne sont plus détournés.
    expect(fireEvent.keyDown(manage, { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(manage, { key: "Escape" })).toBe(true);
    expect(document.activeElement).toBe(manage);
  });
});
