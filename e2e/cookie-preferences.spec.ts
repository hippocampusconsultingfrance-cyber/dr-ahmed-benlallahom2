import { COOKIE_CONSENT_STORAGE_KEY } from "../client/src/components/cookieConsentState";
import { expect, test } from "./support/fixtures";

// Préférences cookies : la fenêtre, chargée à la demande hors du fichier d'entrée
// (PERFORMANCE_BUDGET.md, 29 décembre 2026), s'ouvre sur le serveur construit, avec ses vrais
// en-têtes de sécurité, sans qu'aucune règle de la CSP (appliquée ou observée) la bloque.
test("ouvre les préférences cookies depuis « Gérer les cookies » et enregistre le choix, sans violation de la CSP", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const violations: string[] = [];
    Object.assign(window, { cspViolations: violations });
    document.addEventListener("securitypolicyviolation", event =>
      violations.push(
        `${event.disposition} ${event.effectiveDirective} ${event.blockedURI}`
      )
    );
  });
  const response = await page.goto("/faq");
  expect(response?.headers()["content-security-policy"]).toContain(
    "script-src 'self'"
  );
  expect(response?.headers()["content-security-policy-report-only"]).toContain(
    "script-src 'self'"
  );
  const before = await page.evaluate(
    key => localStorage.getItem(key),
    COOKIE_CONSENT_STORAGE_KEY
  );

  const manage = page.getByRole("button", { name: "Gérer les cookies" });
  await manage.scrollIntoViewIfNeeded();
  const preferencesFile = page.waitForResponse(file =>
    /\/static\/CookiePreferencesDialog-[^/]+\.js$/.test(file.url())
  );
  // Le survol précharge la fenêtre ; le clic l'ouvre, le focus dedans.
  await manage.hover();
  expect((await preferencesFile).status()).toBe(200);
  await manage.click();
  const preferences = page.getByRole("dialog", {
    name: "Préférences cookies",
  });
  await expect(preferences).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.activeElement?.closest("[role=dialog]") !== null
      )
    )
    .toBe(true);
  const audience = preferences.getByRole("checkbox").nth(1);
  await expect(audience).not.toBeChecked();
  await audience.check();
  await expect(audience).toBeChecked();
  // Sans mesure d'audience au final : aucun script de mesure n'est chargé.
  await audience.uncheck();
  await preferences
    .getByRole("button", { name: "Enregistrer mes préférences" })
    .click();
  await expect(preferences).toBeHidden();
  await expect(manage).toBeFocused();

  const saved = await page.evaluate(
    key => localStorage.getItem(key),
    COOKIE_CONSENT_STORAGE_KEY
  );
  expect(saved).not.toBe(before);
  expect(JSON.parse(saved!)).toMatchObject({ performance: false });
  expect(
    await page.evaluate(
      () => (window as unknown as { cspViolations: string[] }).cspViolations
    )
  ).toEqual([]);
});
