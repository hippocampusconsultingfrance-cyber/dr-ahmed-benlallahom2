import { describe, expect, it } from "vitest";
import {
  readInitialLanguage,
  readLanguageParameter,
  readLanguagePreference,
  readThemePreference,
  removeLanguageParameter,
  setLanguageParameter,
  shouldSuggestEnglish,
  withLanguageParameter,
} from "./userPreferences";

describe("préférences d’interface", () => {
  it("accepte uniquement les langues prises en charge", () => {
    expect(readLanguagePreference("de", "fr")).toBe("de");
    expect(readLanguagePreference("it", "fr")).toBe("fr");
  });

  it("distingue une langue choisie (lien ?lang=, choix mémorisé) de la langue par défaut (EN-08)", () => {
    expect(readInitialLanguage("?lang=en", "de", "fr")).toEqual({
      language: "en",
      chosen: true,
    });
    expect(readInitialLanguage("", "de", "fr")).toEqual({
      language: "de",
      chosen: true,
    });
    expect(readInitialLanguage("", "fr", "fr")).toEqual({
      language: "fr",
      chosen: true,
    });
    expect(readInitialLanguage("", null, "fr")).toEqual({
      language: "fr",
      chosen: false,
    });
    expect(readInitialLanguage("?lang=it", "it", "fr")).toEqual({
      language: "fr",
      chosen: false,
    });
  });

  it("ne propose l’anglais qu’à un navigateur sans français et sans choix fait (EN-08)", () => {
    for (const browser of [
      ["en-US", "en"],
      ["ar-AE"],
      ["de-DE", "de"],
      ["zh-CN"],
    ])
      expect(shouldSuggestEnglish("fr", false, browser), browser.join()).toBe(
        true
      );
    for (const browser of [
      ["fr-FR"],
      ["en-US", "fr"],
      ["ar-AE", "FR-ca"],
      ["fr"],
    ])
      expect(shouldSuggestEnglish("fr", false, browser), browser.join()).toBe(
        false
      );
    // A remembered choice or a ?lang= link, a page already in another language, an unknown browser: nothing is offered.
    expect(shouldSuggestEnglish("fr", true, ["en-US"])).toBe(false);
    expect(shouldSuggestEnglish("en", false, ["en-US"])).toBe(false);
    expect(shouldSuggestEnglish("fr", false, [])).toBe(false);
    // "fri" (a language tag that only starts like French) is not French.
    expect(shouldSuggestEnglish("fr", false, ["fri"])).toBe(true);
  });

  it("lit la langue d’un lien ?lang= sans jamais en inventer une (EN-03)", () => {
    expect(readLanguageParameter("?lang=en")).toBe("en");
    expect(readLanguageParameter("?status=success&lang=DE")).toBe("de");
    expect(readLanguageParameter("?lang=%20zh%20")).toBe("zh");
    expect(readLanguageParameter("?lang=fr")).toBe("fr");
    expect(readLanguageParameter("?lang=en-GB")).toBeNull();
    expect(readLanguageParameter("?lang=")).toBeNull();
    expect(readLanguageParameter("")).toBeNull();
  });

  it("retire ?lang= de l’adresse en gardant les autres paramètres et l’ancre (EN-03)", () => {
    const site = "https://drahmedbenlallahom.com";
    expect(removeLanguageParameter(`${site}/booking?lang=en`)).toBe(
      `${site}/booking`
    );
    expect(
      removeLanguageParameter(
        `${site}/booking/confirmation?status=success&lang=en&trackingId=APT123456#top`
      )
    ).toBe(
      `${site}/booking/confirmation?status=success&trackingId=APT123456#top`
    );
    expect(
      removeLanguageParameter(
        `${site}/candidate/verify?email=a%2Bb%40example.com&token=x.y&lang=it`
      )
    ).toBe(`${site}/candidate/verify?email=a%2Bb%40example.com&token=x.y`);
    expect(
      removeLanguageParameter(`${site}/booking?status=success`)
    ).toBeNull();
    expect(removeLanguageParameter(`${site}/`)).toBeNull();
  });

  it("garde l’origine du site quand le chemin commence par « // » (EN-03)", () => {
    // Un chemin « //evil.example/x » relu seul désigne un autre hôte : history.replaceState lèverait
    // une SecurityError au-dessus de l’ErrorBoundary et la page resterait blanche.
    const address = removeLanguageParameter(
      "https://drahmedbenlallahom.com//evil.example/x?lang=en"
    );
    expect(address).toBe("https://drahmedbenlallahom.com//evil.example/x");
    expect(
      new URL(
        address!,
        "https://drahmedbenlallahom.com//evil.example/x?lang=en"
      ).origin
    ).toBe("https://drahmedbenlallahom.com");
  });

  it("garde la langue non mémorisée dans l’adresse, avec ses autres paramètres et son ancre (PUB-5)", () => {
    const site = "https://drahmedbenlallahom.com";
    expect(setLanguageParameter(`${site}/`, "en")).toBe(`${site}/?lang=en`);
    expect(
      setLanguageParameter(`${site}/legal?tab=privacy#cookies`, "de")
    ).toBe(`${site}/legal?tab=privacy&lang=de#cookies`);
    expect(setLanguageParameter(`${site}/faq?lang=en`, "zh")).toBe(
      `${site}/faq?lang=zh`
    );
    expect(setLanguageParameter(`${site}/faq?lang=en`, "en")).toBeNull();
    expect(
      new URL(setLanguageParameter(`${site}//evil.example/x`, "en")!).origin
    ).toBe(site);
  });

  it("donne ?lang= aux seuls liens internes qui rechargent une page du site (PUB-5)", () => {
    const site = "https://drahmedbenlallahom.com";
    const page = `${site}/questions-anesthesie?lang=en`;
    expect(withLanguageParameter("/booking", page, "en")).toBe(
      `${site}/booking?lang=en`
    );
    expect(withLanguageParameter("/#contact", page, "de")).toBe(
      `${site}/?lang=de#contact`
    );
    expect(
      withLanguageParameter("/legal?tab=privacy#cookies", page, "zh")
    ).toBe(`${site}/legal?tab=privacy&lang=zh#cookies`);
    expect(withLanguageParameter(`${site}/faq`, page, "en")).toBe(
      `${site}/faq?lang=en`
    );
    // Un chemin « //x » ne devient pas un lien vers un autre hôte.
    expect(
      new URL(withLanguageParameter(`${site}//evil.example/x`, page, "en")!)
        .origin
    ).toBe(site);
    for (const href of [
      "#main-content",
      "https://www.has-sante.fr/",
      "//cdn.example/x",
      "http://drahmedbenlallahom.com/booking",
      "mailto:contact@example.test",
      "tel:+33600000000",
      "javascript:void(0)",
      `blob:${site}/0b6f`,
      "/api/google-drive/oauth/connect",
      "/legal?tab=privacy&lang=fr",
      "http://[",
    ])
      expect(withLanguageParameter(href, page, "en"), href).toBeNull();
  });

  it("n’accepte que les deux thèmes disponibles", () => {
    expect(readThemePreference("dark", "light")).toBe("dark");
    expect(readThemePreference("contrast", "dark")).toBe("dark");
    expect(readThemePreference(null, "light")).toBe("light");
  });
});
