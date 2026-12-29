import express from "express";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import superjson from "superjson";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    const radixDialog = '"data-slot":"dialog-content"';
    for (const file of withPage)
      expect(
        await readFile(path.join(assets, file), "utf8"),
        file
      ).not.toContain(radixDialog);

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
    expect(withPreferences.some(source => source.includes(radixDialog))).toBe(
      true
    );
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
  }
);
