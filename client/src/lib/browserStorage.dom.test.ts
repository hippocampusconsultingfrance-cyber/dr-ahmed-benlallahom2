// @vitest-environment happy-dom
import { createElement } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigate } from "wouter/use-browser-location";

// Navigateur qui refuse tout stockage au site (données de site bloquées) : lire window.localStorage
// lève une SecurityError. La langue, le thème, la lisibilité et le choix cookies restent alors ceux
// par défaut, et la page s'affiche au lieu de rester blanche ; un stockage plein ne la casse pas non plus.
// La langue choisie suit alors les liens du site, qui rechargent la page, dans l'adresse (PUB-5).

const { ThemeProvider, useTheme } = await import("@/contexts/ThemeContext");
const { LanguageProvider, useLanguage } = await import(
  "@/contexts/LanguageContext"
);
const { default: CookieConsent, cookieCopy } = await import(
  "@/components/CookieConsent"
);
const { default: AnalyticsConsent, ANALYTICS_SCRIPT_ID } = await import(
  "@/components/AnalyticsConsent"
);
const { readStoredPreference, removeStoredPreference, writeStoredPreference } =
  await import("./browserStorage");
const { default: Navigation } = await import("@/components/Navigation");
const { navigationAccessibilityCopy } = await import(
  "@/components/navigationAccessibilityCopy"
);
const { contentDe } = await import("@/data/content-de");
const { contentEn } = await import("@/data/content-en");
const { contentFr } = await import("@/data/content-fr");

const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!;

/** localStorage refused as Chromium refuses it when the site's data is blocked. */
function blockStorage() {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException(
        "Failed to read the 'localStorage' property from 'Window': Access is denied for this document.",
        "SecurityError"
      );
    },
  });
}

/** A storage that reads what it holds, but is full. */
function fillStorage(held: Record<string, string>) {
  const storage = {
    getItem: (key: string) => held[key] ?? null,
    setItem: () => {
      throw new DOMException(
        "The quota has been exceeded.",
        "QuotaExceededError"
      );
    },
    removeItem: () => undefined,
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get: () => storage,
  });
}

function Preferences() {
  const { theme, toggleTheme, highReadability, toggleHighReadability } =
    useTheme();
  const { language, setLanguage, content } = useLanguage();
  return createElement(
    "main",
    null,
    createElement("h1", null, content.nav.healthQuestions),
    createElement(
      "p",
      { "data-testid": "state" },
      `${language} ${theme} ${highReadability}`
    ),
    createElement("button", { type: "button", onClick: toggleTheme }, "theme"),
    createElement(
      "button",
      { type: "button", onClick: toggleHighReadability },
      "readability"
    ),
    createElement(
      "button",
      { type: "button", onClick: () => setLanguage("en") },
      "english"
    )
  );
}

const mount = () =>
  render(
    createElement(ThemeProvider, {
      defaultTheme: "dark",
      switchable: true,
      children: createElement(
        LanguageProvider,
        null,
        createElement(Preferences),
        createElement(CookieConsent),
        createElement(AnalyticsConsent)
      ),
    })
  );

afterEach(() => {
  cleanup();
  Object.defineProperty(globalThis, "localStorage", original);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  localStorage.clear();
  document.getElementById(ANALYTICS_SCRIPT_ID)?.remove();
  document.documentElement.className = "";
  document.documentElement.lang = "";
  window.history.replaceState(null, "", "/");
});

describe("stockage refusé par le navigateur", () => {
  it("garde les valeurs par défaut et les choix de la visite, sans erreur", () => {
    blockStorage();
    expect(() => window.localStorage).toThrow();
    vi.stubEnv("VITE_ANALYTICS_ENDPOINT", "https://stats.example.test");
    vi.stubEnv("VITE_ANALYTICS_WEBSITE_ID", "site-test");

    mount();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Questions santé"
    );
    expect(screen.getByTestId("state").textContent).toBe("fr dark false");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    // No choice can be read: the banner asks, and no measurement loads.
    expect(
      screen.getByRole("button", { name: cookieCopy.fr.acceptAll })
    ).toBeTruthy();
    expect(document.getElementById(ANALYTICS_SCRIPT_ID)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "theme" }));
    fireEvent.click(screen.getByRole("button", { name: "readability" }));
    fireEvent.click(screen.getByRole("button", { name: "english" }));
    expect(screen.getByTestId("state").textContent).toBe("en light true");
    expect(document.documentElement.lang).toBe("en");
    expect(
      document.documentElement.classList.contains("high-readability")
    ).toBe(true);

    // The choice made closes the banner for the visit.
    fireEvent.click(
      screen.getByRole("button", { name: cookieCopy.en.essential })
    );
    expect(
      screen.queryByRole("button", { name: cookieCopy.en.acceptAll })
    ).toBeNull();
  });

  it("supporte un stockage plein", () => {
    fillStorage({ language: "en" });
    expect(() => localStorage.setItem("theme", "light")).toThrow();
    mount();
    expect(screen.getByTestId("state").textContent).toBe("en dark false");
    fireEvent.click(screen.getByRole("button", { name: "theme" }));
    fireEvent.click(
      screen.getByRole("button", { name: cookieCopy.en.acceptAll })
    );
    expect(screen.getByTestId("state").textContent).toBe("en light false");
    expect(
      screen.queryByRole("button", { name: cookieCopy.en.acceptAll })
    ).toBeNull();
  });

  it("lit, écrit et retire sans jamais lever d'erreur", () => {
    writeStoredPreference("theme", "light");
    expect(readStoredPreference("theme")).toBe("light");
    removeStoredPreference("theme");
    expect(readStoredPreference("theme")).toBeNull();

    blockStorage();
    expect(readStoredPreference("theme")).toBeNull();
    expect(() => writeStoredPreference("theme", "dark")).not.toThrow();
    expect(() => removeStoredPreference("theme")).not.toThrow();
  });
});

describe("langue choisie que le navigateur ne laisse pas mémoriser (PUB-5)", () => {
  const site = "https://drahmedbenlallahom.com";
  /** The header and links of the page that need no language: another site, the page's anchor, the API, a file. */
  const mountPage = () =>
    render(
      createElement(ThemeProvider, {
        defaultTheme: "dark",
        switchable: true,
        children: createElement(
          LanguageProvider,
          null,
          createElement(Navigation),
          createElement(
            "footer",
            null,
            // FRENCH_PRIVACY_POLICY_HREF (LegalPage) : un lien qui nomme sa langue la garde.
            createElement("a", { href: "/legal?tab=privacy&lang=fr" }, "fr"),
            createElement("a", { href: "mailto:contact@example.test" }, "mail"),
            createElement("a", { href: "https://www.has-sante.fr/" }, "has"),
            createElement("a", { href: "#main-content" }, "anchor"),
            createElement(
              "a",
              { href: "/api/google-drive/oauth/connect" },
              "api"
            ),
            createElement("a", { href: "/assets/cv.pdf", download: "" }, "file")
          )
        ),
      })
    );
  // happy-dom follows a link clicked (its address changes, to another site too): the test reads the
  // link the browser would follow, then stops it, as the reload is played by mounting the page again.
  const stayOnPage = (event: Event) => event.preventDefault();
  beforeEach(() => document.addEventListener("click", stayOnPage));
  afterEach(() => document.removeEventListener("click", stayOnPage));
  const menuLink = (language: "fr" | "en" | "de", name: string) =>
    within(
      screen.getByRole("navigation", {
        name: navigationAccessibilityCopy[language].mainNavigation,
      })
    ).getByRole("link", { name });

  it("garde ?lang= dans l'adresse et le donne aux liens internes suivis, de page en page", () => {
    blockStorage();
    window.history.replaceState(null, "", "/?lang=en");
    mountPage();
    expect(document.documentElement.lang).toBe("en");
    // Not removed from the address once read, since nothing remembers it.
    expect(window.location.href).toBe(`${site}/?lang=en`);

    const questions = menuLink("en", contentEn.nav.healthQuestions);
    expect(questions.getAttribute("href")).toBe("/questions-anesthesie");
    fireEvent.click(questions);
    expect(questions.getAttribute("href")).toBe(
      `${site}/questions-anesthesie?lang=en`
    );

    // The link reloads the page: the next one opens in English, the address still saying so.
    cleanup();
    window.history.replaceState(null, "", questions.getAttribute("href"));
    mountPage();
    expect(document.documentElement.lang).toBe("en");
    expect(window.location.href).toBe(`${site}/questions-anesthesie?lang=en`);

    // Middle click and the context menu (a new tab) give it too.
    const recruitment = menuLink("en", contentEn.nav.recruitment);
    fireEvent(recruitment, new MouseEvent("auxclick", { bubbles: true }));
    expect(recruitment.getAttribute("href")).toBe(
      `${site}/recruitment?lang=en`
    );
    const employers = menuLink("en", contentEn.nav.employers);
    fireEvent.contextMenu(employers);
    expect(employers.getAttribute("href")).toBe(`${site}/employers?lang=en`);

    // German chosen in the menu: the address, and a link already followed in English, say German.
    fireEvent.click(
      screen.getByRole("button", {
        name: `EN — ${navigationAccessibilityCopy.en.changeLanguage}`,
      })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Deutsch" }));
    expect(document.documentElement.lang).toBe("de");
    expect(window.location.href).toBe(`${site}/questions-anesthesie?lang=de`);
    const recruitmentDe = menuLink("de", contentDe.nav.recruitment);
    expect(recruitmentDe).toBe(recruitment);
    fireEvent.click(recruitmentDe);
    expect(recruitmentDe.getAttribute("href")).toBe(
      `${site}/recruitment?lang=de`
    );

    // A change of page without reload (wouter) keeps it in the address too.
    navigate("/faq?q=jeune");
    expect(window.location.href).toBe(`${site}/faq?q=jeune&lang=de`);

    // Links that need no language are left as they are.
    for (const name of ["fr", "mail", "has", "anchor", "api", "file"]) {
      const link = screen.getByRole("link", { name });
      const href = link.getAttribute("href");
      fireEvent.click(link);
      expect(link.getAttribute("href"), name).toBe(href);
    }
  });

  it("fait de même quand le stockage est plein", () => {
    fillStorage({});
    window.history.replaceState(null, "", "/?lang=zh");
    mountPage();
    expect(document.documentElement.lang).toBe("zh");
    expect(window.location.href).toBe(`${site}/?lang=zh`);
  });

  it("retire ?lang= de l'adresse et laisse les liens tels quels quand la langue est mémorisée", () => {
    window.history.replaceState(null, "", "/?lang=en");
    mountPage();
    expect(localStorage.getItem("language")).toBe("en");
    expect(window.location.href).toBe(`${site}/`);
    const questions = menuLink("en", contentEn.nav.healthQuestions);
    fireEvent.click(questions);
    expect(questions.getAttribute("href")).toBe("/questions-anesthesie");
  });

  it("ne met rien dans l'adresse ni dans les liens tant que le visiteur n'a pas choisi de langue", () => {
    blockStorage();
    mountPage();
    expect(window.location.href).toBe(`${site}/`);
    const questions = menuLink("fr", contentFr.nav.healthQuestions);
    fireEvent.click(questions);
    expect(questions.getAttribute("href")).toBe("/questions-anesthesie");
  });
});
