import express from "express";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import superjson from "superjson";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COOKIE_CONSENT_STORAGE_KEY,
  createCookieConsent,
} from "../client/src/components/cookieConsentState";
import { venturesFr } from "../client/src/data/ventures-fr";
import {
  prerenderFileForRoute,
  prerenderRouteSeo,
} from "../scripts/prerender-route-seo";
import { getRouteSeo } from "./routeSeo";

/**
 * Le vrai build (vite build puis scripts/prerender-route-seo.ts) dans un dossier temporaire :
 * chaque page principale de dist/public porte son <noscript>.
 */
const root = path.resolve(import.meta.dirname, "..");

/** Routes principales (client/src/App.tsx). */
const MAIN_ROUTES = [
  "/",
  "/booking",
  "/faq",
  "/legal",
  "/gdpr",
  "/press",
  "/resources",
  "/questions-anesthesie",
  "/recruitment",
  "/recruitment/standard",
  "/recruitment/vvip-offshore",
  "/employers",
  "/why-hippocampus",
  `/venture/${venturesFr[0].slug}`,
];

let directory: string;
let publicDir: string;

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "prerender-build-"));
  publicDir = path.join(directory, "public");
  // Comme `pnpm build` : vite.config.ts écarte le runtime Manus en production.
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await build({
      configFile: path.join(root, "vite.config.ts"),
      logLevel: "silent",
      build: { outDir: publicDir, emptyOutDir: true },
    });
  } finally {
    process.env.NODE_ENV = previousNodeEnv;
  }
  await prerenderRouteSeo(publicDir);
}, 240_000);

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const readPage = (route: string) =>
  readFile(path.join(publicDir, prerenderFileForRoute(route)), "utf8");
const textOf = (html: string) =>
  html
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

describe("pages pré-rendues du build (SEOP-01)", () => {
  it("ajoute à chaque page principale un <noscript> avec son titre, sa description et le lien de réservation", async () => {
    for (const route of MAIN_ROUTES) {
      const html = await readPage(route);
      const noscript = html.slice(
        html.indexOf("<noscript>"),
        html.indexOf("</noscript>")
      );

      expect(html.indexOf("<noscript>"), route).toBeGreaterThan(
        html.indexOf('<div id="root"></div>')
      );
      expect(
        textOf(noscript.match(/<h1>([^<]*)<\/h1>/)?.[1] ?? ""),
        route
      ).toBe(getRouteSeo(route).title);
      expect(textOf(noscript.match(/<p>([^<]*)<\/p>/)?.[1] ?? ""), route).toBe(
        getRouteSeo(route).description
      );
      expect(noscript, route).toContain('<a href="/booking"');
    }
  }, 120_000);
});

/** `file` et les fichiers JavaScript qu'il importe statiquement, de proche en proche (sans les import() à la demande). */
async function staticImportGraph(
  assets: string,
  file: string,
  seen = new Set<string>()
): Promise<Set<string>> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = await readFile(path.join(assets, file), "utf8");
  for (const match of source.matchAll(
    /\b(?:from|import)\s*["']\.\/([^"']+\.js)["']/g
  ))
    await staticImportGraph(assets, match[1], seen);
  return seen;
}

describe("fenêtre des préférences cookies hors du fichier d'entrée (PERFORMANCE_BUDGET.md, 29 décembre 2026)", () => {
  it("ne charge la pile Radix Dialog qu'avec import() de la fenêtre, jamais avec la page", async () => {
    const assets = path.join(publicDir, "static");
    const html = await readFile(path.join(publicDir, "index.html"), "utf8");
    const entry =
      /<script type="module"[^>]*\ssrc="\/static\/([^"]+\.js)"/.exec(html)?.[1];
    expect(entry).toMatch(/^index-[^.]+\.js$/);
    // Ce que le navigateur télécharge avec la page : l'entrée, ses imports statiques et les modulepreload.
    const withPage = await staticImportGraph(assets, entry!);
    for (const [, preloaded] of html.matchAll(
      /<link rel="modulepreload"[^>]*\shref="\/static\/([^"]+\.js)"/g
    ))
      await staticImportGraph(assets, preloaded, withPage);
    // Marqueurs de la pile dans le build : l'enveloppe shadcn (`ui/dialog.tsx`), puis Radix Dialog
    // lui-même, par le nom de son contenu modal (gardé dans le paquet `@radix-ui/react-dialog`) et
    // par la classe de `react-remove-scroll-bar`, qui bloque le défilement sous la fenêtre.
    const radixDialogMarkers = [
      '"data-slot":"dialog-content"',
      '"DialogContentModal"',
      "right-scroll-bar-position",
    ];
    for (const file of withPage) {
      const source = await readFile(path.join(assets, file), "utf8");
      for (const marker of radixDialogMarkers)
        expect(source, `${file} : ${marker}`).not.toContain(marker);
    }

    const preferences =
      /\bimport\("\.\/(CookiePreferencesDialog-[^"]+\.js)"\)/.exec(
        await readFile(path.join(assets, entry!), "utf8")
      )?.[1];
    expect(preferences).toBeDefined();
    const withPreferences = await Promise.all(
      [...(await staticImportGraph(assets, preferences!))].map(file =>
        readFile(path.join(assets, file), "utf8")
      )
    );
    // Chaque marqueur est bien dans les fichiers de la fenêtre : son absence de l'entrée a un sens.
    for (const marker of radixDialogMarkers)
      expect(
        withPreferences.some(source => source.includes(marker)),
        marker
      ).toBe(true);
  });
});

/**
 * La page pré-rendue servie comme sur Vercel (cleanUrls : /faq → faq.html). Ne tourne que si un
 * Chromium est disponible, comme client/src/publicPages.browser.test.ts (CHROMIUM=/chemin/vers/chrome).
 */
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  let bundled: string | undefined;
  try {
    bundled = chromium.executablePath();
  } catch {
    // Pas de Chromium Playwright connu pour cette plateforme : restent ceux du système.
  }
  return [bundled, "/usr/bin/chromium", "/usr/bin/google-chrome"].find(
    candidate => candidate && existsSync(candidate)
  );
}

const executablePath = findChromium();

describe.skipIf(!executablePath)(
  "page pré-rendue dans un navigateur (SEOP-01)",
  () => {
    let browser: Browser;
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      const app = express();
      app.use(
        express.static(publicDir, { extensions: ["html"], redirect: false })
      );
      server = app.listen(0, "127.0.0.1");
      await new Promise(resolve => server.once("listening", resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      browser = await chromium.launch({
        executablePath,
        args: ["--no-sandbox"],
      });
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      if (server) await new Promise(resolve => server.close(resolve));
    });

    it("montre sans JavaScript le titre, la description et les liens principaux", async () => {
      const context = await browser.newContext({ javaScriptEnabled: false });
      try {
        const page = await context.newPage();
        await page.goto(`${baseUrl}/faq`);
        const seo = getRouteSeo("/faq");

        await expect(
          page.getByRole("heading", { level: 1 }).textContent()
        ).resolves.toBe(seo.title);
        const description = page.getByRole("main").locator("p").first();
        await expect(description.textContent()).resolves.toBe(seo.description);
        expect(await description.isVisible()).toBe(true);
        const links = page.getByRole("navigation", {
          name: "Liens principaux",
        });
        expect(await links.isVisible()).toBe(true);
        const englishNotice = page.getByRole("main").locator('p[lang="en"]');
        await expect(englishNotice.textContent()).resolves.toBe(
          "Enable JavaScript in your browser to view this page in full."
        );
        expect(await englishNotice.isVisible()).toBe(true);
        await expect(
          links
            .getByRole("link", { name: "Réserver une consultation" })
            .getAttribute("href")
        ).resolves.toBe("/booking");
        await expect(
          links
            .getByRole("link", { name: "Questions fréquentes" })
            .getAttribute("aria-current")
        ).resolves.toBe("page");
      } finally {
        await context.close();
      }
    }, 120_000);

    it("avec JavaScript, n’affiche que la page React", async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.route("**/api/trpc/**", request => {
          const procedures = new URL(request.request().url()).pathname
            .replace(/^.*\/api\/trpc\//, "")
            .split(",");
          return request.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(
              procedures.map(() => ({
                result: { data: superjson.serialize(null) },
              }))
            ),
          });
        });
        await page.goto(`${baseUrl}/faq`, { waitUntil: "networkidle" });
        await page.waitForFunction(
          () =>
            !document.querySelector(".app-loading-shell") &&
            document.querySelector("main h1") !== null,
          undefined,
          { timeout: 30_000 }
        );

        expect(await page.locator("main").count()).toBe(1);
        expect(
          await page
            .getByRole("navigation", { name: "Liens principaux" })
            .count()
        ).toBe(0);
        // getByText ne cherche pas dans <noscript> : c'est le texte affiché de la page qui est lu.
        const visibleText = await page.locator("body").innerText();
        expect(visibleText).not.toContain(
          "Activez JavaScript dans votre navigateur"
        );
        expect(visibleText).not.toContain("Enable JavaScript in your browser");
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }, 120_000);

    /**
     * Fenêtre des préférences cookies du build, préchargée sous le bandeau (CookieConsent), et reprise
     * des fichiers introuvables (lib/chunkLoadRecovery.ts) avec le vrai préchargement de Vite et les
     * vrais messages d'erreur de Chromium. `hold` retient la réponse de la fenêtre jusqu'à la fin du
     * test ; `missing` répond 404 aux fichiers qui y correspondent, comme après un redéploiement ;
     * `slow` retarde d'une seconde la réponse de ceux qui y correspondent, comme sur un réseau lent ;
     * `consented` enregistre un choix déjà fait (refus de la mesure d'audience), sans bandeau.
     */
    async function openPublicPage(
      route: string,
      {
        hold = false,
        missing = [] as RegExp[],
        slow = [] as RegExp[],
        consented = false,
      }: {
        hold?: boolean;
        missing?: RegExp[];
        slow?: RegExp[];
        consented?: boolean;
      } = {}
    ) {
      const context = await browser.newContext();
      if (consented)
        await context.addInitScript(
          ([key, value]) => {
            if (localStorage.getItem(key) === null)
              localStorage.setItem(key, value);
          },
          [
            COOKIE_CONSENT_STORAGE_KEY,
            JSON.stringify(createCookieConsent(false)),
          ]
        );
      const page = await context.newPage();
      await page.route("**/api/trpc/**", request => {
        const procedures = new URL(request.request().url()).pathname
          .replace(/^.*\/api\/trpc\//, "")
          .split(",");
        return request.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(
            procedures.map(() => ({
              result: { data: superjson.serialize(null) },
            }))
          ),
        });
      });
      for (const pattern of missing)
        await page.route(pattern, request =>
          request.fulfill({ status: 404, body: "Not found" })
        );
      for (const pattern of slow)
        await page.route(pattern, async request => {
          await new Promise(resolve => setTimeout(resolve, 1_000));
          return request.fallback();
        });
      // Déclarée après les fichiers introuvables, cette route passe avant elles (Playwright).
      let release = () => {};
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let requested = () => {};
      const requestSeen = new Promise<void>(resolve => {
        requested = resolve;
      });
      // Borné : si la fenêtre n'est jamais préchargée, le test le dit au lieu d'attendre son délai.
      let preloadTimer: ReturnType<typeof setTimeout> | undefined;
      const preferencesRequested = Promise.race([
        requestSeen,
        new Promise<never>((_, reject) => {
          preloadTimer = setTimeout(
            () =>
              reject(
                new Error(
                  "Fenêtre des préférences jamais préchargée en 15 s (FirstPageShown ?)"
                )
              ),
            15_000
          );
        }),
      ]).finally(() => clearTimeout(preloadTimer));
      // Une page qui ne précharge pas exprès ne laisse pas de rejet non traité.
      preferencesRequested.catch(() => {});
      await page.route(
        /\/static\/CookiePreferencesDialog-[^/]+\.js$/,
        async request => {
          requested();
          if (hold) await released;
          return request.fallback();
        }
      );
      // Documents chargés dans l'onglet : 1, puis 2 après un rechargement.
      let documents = 0;
      page.on("load", () => {
        documents += 1;
      });
      await page.goto(`${baseUrl}${route}`);
      return {
        context,
        page,
        preferencesRequested,
        release,
        documents: () => documents,
      };
    }

    const reloadGuard = (page: Page) =>
      page.evaluate(() => sessionStorage.getItem("abl:chunk-reload-at"));

    describe("fenêtre des préférences cookies du build", () => {
      it("la précharge sous le bandeau après le fichier de la page ouverte, puis l'ouvre", async () => {
        // Le fichier de la page arrive une seconde après sa demande : la fenêtre l'attend.
        const { context, page, preferencesRequested } = await openPublicPage(
          "/faq",
          { slow: [/\/static\/FAQPage-[^/]+\.js$/] }
        );
        try {
          await preferencesRequested;
          await page.waitForLoadState("networkidle");
          const timing = await page.evaluate(() => {
            const entry = (pattern: RegExp) =>
              performance
                .getEntriesByType("resource")
                .find(resource => pattern.test(resource.name)) as
                PerformanceResourceTiming | undefined;
            const route = entry(/\/static\/FAQPage-[^/]+\.js$/);
            const preferences = entry(
              /\/static\/CookiePreferencesDialog-[^/]+\.js$/
            );
            return {
              routeLoaded: route?.responseEnd,
              preferencesRequested: preferences?.startTime,
            };
          });
          expect(timing.routeLoaded).toBeDefined();
          expect(timing.preferencesRequested).toBeGreaterThanOrEqual(
            timing.routeLoaded!
          );

          await page
            .getByRole("dialog", { name: "Gestion des cookies" })
            .getByRole("button", { name: "Personnaliser" })
            .click();
          const preferences = page.getByRole("dialog", {
            name: "Préférences cookies",
          });
          await preferences.waitFor({ timeout: 10_000 });
          expect(
            await preferences.getByRole("checkbox").nth(1).isChecked()
          ).toBe(false);
        } finally {
          await context.close();
        }
      }, 120_000);

      it("ne recharge pas la page quand ce préchargement échoue", async () => {
        const preferences = /\/static\/CookiePreferencesDialog-[^/]+\.js$/;
        const { context, page, preferencesRequested, documents } =
          await openPublicPage("/faq", { missing: [preferences] });
        try {
          await preferencesRequested;
          await page.waitForLoadState("networkidle");
          await page.waitForTimeout(1_000);
          expect(documents()).toBe(1);
          expect(await reloadGuard(page)).toBeNull();
          expect(
            await page.getByRole("heading", { level: 1 }).isVisible()
          ).toBe(true);
          expect(
            await page
              .getByRole("dialog", { name: "Gestion des cookies" })
              .isVisible()
          ).toBe(true);
        } finally {
          await context.close();
        }
      }, 120_000);

      it("ouvre au clavier, sans recharger la page, le panneau qui remplace la fenêtre quand « Gérer les cookies » a été préchargé en vain au focus", async () => {
        const preferences = /\/static\/CookiePreferencesDialog-[^/]+\.js$/;
        const { context, page, preferencesRequested, documents } =
          await openPublicPage("/faq", {
            missing: [preferences],
            consented: true,
          });
        try {
          await page.waitForLoadState("networkidle");
          expect(
            await page
              .getByRole("dialog", { name: "Gestion des cookies" })
              .count()
          ).toBe(0);
          // Atteint au clavier : le préchargement au focus échoue, sans recharger la page.
          await page.getByRole("button", { name: "Gérer les cookies" }).focus();
          await preferencesRequested;
          await page.waitForLoadState("networkidle");
          await page.waitForTimeout(1_000);
          expect(documents()).toBe(1);

          // Entrée : l'ouverture redemande la fenêtre, toujours introuvable, et le panneau la remplace.
          await page.keyboard.press("Enter");
          await page.waitForTimeout(1_000);
          expect(documents()).toBe(1);
          expect(await reloadGuard(page)).toBeNull();
          await page
            .getByRole("alertdialog", { name: "Préférences cookies" })
            .waitFor({ timeout: 10_000 });
        } finally {
          await context.close();
        }
      }, 120_000);

      it("ouvre à la souris, sans recharger la page, le panneau qui remplace la fenêtre quand « Personnaliser » suit l'échec du préchargement sous le bandeau", async () => {
        const preferences = /\/static\/CookiePreferencesDialog-[^/]+\.js$/;
        const { context, page, preferencesRequested, documents } =
          await openPublicPage("/faq", { missing: [preferences] });
        try {
          await preferencesRequested;
          await page.waitForLoadState("networkidle");
          await page.waitForTimeout(1_000);
          expect(documents()).toBe(1);

          await page
            .getByRole("dialog", { name: "Gestion des cookies" })
            .getByRole("button", { name: "Personnaliser" })
            .click();
          await page.waitForTimeout(1_000);
          expect(documents()).toBe(1);
          expect(await reloadGuard(page)).toBeNull();
          await page
            .getByRole("alertdialog", { name: "Préférences cookies" })
            .waitFor({ timeout: 10_000 });
        } finally {
          await context.close();
        }
      }, 120_000);

      it("recharge la page, une fois, quand la page demandée pendant ce préchargement est introuvable", async () => {
        const { context, page, preferencesRequested, release, documents } =
          await openPublicPage("/faq", {
            hold: true,
            missing: [/\/static\/BookingPage-[^/]+\.js$/],
          });
        try {
          // Le préchargement de la fenêtre est en cours (sa réponse retenue) quand la page change.
          await preferencesRequested;
          const reloaded = page.waitForEvent("load");
          await page.evaluate(() => history.pushState(null, "", "/booking"));
          await reloaded;
          expect(documents()).toBe(2);
          expect(await reloadGuard(page)).not.toBeNull();
          expect(new URL(page.url()).pathname).toBe("/booking");
          // Toujours introuvable après le rechargement : la page d'erreur, sans boucle.
          await page
            .getByRole("button", { name: "Réessayer" })
            .waitFor({ timeout: 10_000 });
          await page.waitForTimeout(1_000);
          expect(documents()).toBe(2);
        } finally {
          release();
          await context.close();
        }
      }, 120_000);
    });
  }
);
