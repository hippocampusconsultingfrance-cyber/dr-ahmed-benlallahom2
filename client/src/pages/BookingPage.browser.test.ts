import { existsSync } from "node:fs";
import path from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from "playwright-core";
import superjson from "superjson";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cookieCopy } from "@/components/CookieConsent";
import {
  COOKIE_CONSENT_STORAGE_KEY,
  createCookieConsent,
} from "@/components/cookieConsentState";
import { getBookingFormCopy } from "@/lib/publicFormCopy";
import {
  bookingContent,
  listBookableSlots,
  parisBookingSlotStart,
  toParisBookingDateKey,
} from "./BookingPage";
import { confirmationContent } from "./BookingConfirmationPage";

/**
 * Réservation et confirmation dans un vrai navigateur (RES-02, RES-04, RES-05, EN-06) : le
 * client est servi par Vite et chaque procédure tRPC répond par des données fictives, sans
 * serveur ni base. Ne tourne que si un Chromium est disponible, comme publicPages.browser.test.ts :
 *   CHROMIUM=/chemin/vers/chrome pnpm vitest run client/src/pages/BookingPage.browser.test.ts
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
const root = path.resolve(import.meta.dirname, "../../..");

/** A fake procedure: its input is the one the page sent, of the shape the procedure declares. */
type Procedure = (input: never) => unknown;
type TrpcError = {
  trpcError: {
    code: string;
    httpStatus: number;
    message: string;
    reason?: string;
  };
};
const refuse = (
  code: string,
  httpStatus: number,
  message: string,
  reason?: string
): TrpcError => ({ trpcError: { code, httpStatus, message, reason } });

/** Tous les jours de 18:00 à 21:00, heure de Paris : des créneaux du soir, au tarif de nuit. */
const EVENING_SLOTS = Array.from({ length: 7 }, (_, dayOfWeek) => ({
  id: dayOfWeek + 1,
  dayOfWeek,
  startTime: "18:00",
  endTime: "21:00",
  isActive: 1,
}));

/** Tarif comme le serveur (isNightRateForParis) : 150 € de 18:00 à 08:00 à Paris. */
function priceFor(appointmentDate: string) {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      hourCycle: "h23",
      timeZone: "Europe/Paris",
    }).format(new Date(appointmentDate))
  );
  const isNightRate = hour >= 18 || hour < 8;
  return { basePrice: 100, finalPrice: isNightRate ? 150 : 100, isNightRate };
}

/** Jours ouverts proposés par la page, calculés comme elle (aujourd'hui, avec le délai de 2 h). */
function openDays(blocked: string[] = []) {
  return Array.from(
    new Set(listBookableSlots(EVENING_SLOTS, blocked).map(slot => slot.dayKey))
  );
}

describe.skipIf(!executablePath)(
  "réservation et confirmation dans un navigateur",
  () => {
    let server: ViteDevServer;
    let browser: Browser;
    let baseUrl: string;

    beforeAll(async () => {
      // Clé publique de test : le widget anti-robot de la réservation (ABUS-02) se rend avec un faux script Cloudflare.
      process.env.VITE_TURNSTILE_SITE_KEY ||= "1x00000000000000000000AA";
      server = await createServer({
        configFile: path.join(root, "vite.config.ts"),
        cacheDir: path.join(root, "node_modules/.vite/booking-browser-test"),
        server: { host: "127.0.0.1", port: 0, hmr: false },
        logLevel: "error",
      });
      await server.listen();
      baseUrl = server.resolvedUrls!.local[0].replace(/\/$/, "");
      browser = await chromium.launch({
        executablePath,
        args: ["--no-sandbox"],
      });
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      await server?.close();
    });

    async function open(
      route: string,
      procedures: Record<string, Procedure>,
      {
        language = "fr",
        timezoneId = "Europe/Paris",
        session = {} as Record<string, string>,
        context: contextOptions = {} as BrowserContextOptions,
        beforeGoto = async (_page: Page) => {},
      } = {}
    ) {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        timezoneId,
        acceptDownloads: true,
        ...contextOptions,
      });
      // Choix cookies déjà fait : le bandeau ne recouvre pas le formulaire.
      await context.addInitScript(
        ({ storedLanguage, storedSession, consent }) => {
          localStorage.setItem("language", storedLanguage);
          localStorage.setItem(consent.key, consent.value);
          for (const [key, value] of Object.entries(storedSession))
            sessionStorage.setItem(key, value);
        },
        {
          storedLanguage: language,
          storedSession: session,
          consent: {
            key: COOKIE_CONSENT_STORAGE_KEY,
            value: JSON.stringify(createCookieConsent(false)),
          },
        }
      );
      const page = await context.newPage();
      const calls: Array<{ procedure: string; input: unknown }> = [];
      const alerts: string[] = [];
      page.on("dialog", dialog => {
        alerts.push(dialog.message());
        void dialog.dismiss();
      });
      await page.route(
        url => !url.href.startsWith(baseUrl),
        request => request.abort()
      );
      await page.route("**/api/trpc/**", async request => {
        const url = new URL(request.request().url());
        const names = url.pathname.replace(/^.*\/api\/trpc\//, "").split(",");
        const rawInput =
          request.request().method() === "GET"
            ? url.searchParams.get("input")
            : request.request().postData();
        const inputs = rawInput ? JSON.parse(rawInput) : {};
        let status = 200;
        // Une procédure peut répondre par une promesse, pour retenir la réponse le temps d'une vérification.
        const body = await Promise.all(
          names.map(async (name, index) => {
            const input = inputs[index]
              ? superjson.deserialize(inputs[index])
              : undefined;
            calls.push({ procedure: name, input });
            const result = procedures[name]
              ? await procedures[name](input as never)
              : null;
            if (result && typeof result === "object" && "trpcError" in result) {
              const { code, httpStatus, message, reason } = (
                result as TrpcError
              ).trpcError;
              status = httpStatus;
              return {
                error: superjson.serialize({
                  message,
                  code: -32000,
                  data: {
                    code,
                    httpStatus,
                    path: name,
                    ...(reason ? { reason } : {}),
                  },
                }),
              };
            }
            return { result: { data: superjson.serialize(result) } };
          })
        );
        return request.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      });
      await beforeGoto(page);
      await page.goto(`${baseUrl}${route}`, { waitUntil: "networkidle" });
      await page.waitForFunction(
        () =>
          !document.querySelector(".app-loading-shell") &&
          document.querySelector('main, [role="main"]') !== null,
        undefined,
        { timeout: 30_000 }
      );
      return { page, calls, alerts };
    }

    /** Refus affiché dans la page (RES-10), sans les horaires proposés après un créneau pris, ou null : jamais de fenêtre d'alerte. */
    const submitErrorText = (page: Page) =>
      page.evaluate(() => {
        const message = document
          .getElementById("booking-submit-error")
          ?.cloneNode(true) as HTMLElement | undefined;
        message?.querySelector("#booking-nearest-slots")?.remove();
        return message?.textContent?.trim() ?? null;
      });

    /** Élément qui a le focus entièrement à l'écran, et premier horaire de la grille visible sous lui. */
    const focusedRefusalOnScreen = (page: Page) =>
      page.evaluate(() => {
        const focused = document.activeElement!.getBoundingClientRect();
        const firstSlot = document
          .querySelector("#booking-slots label")!
          .getBoundingClientRect();
        return (
          focused.top >= 0 &&
          focused.bottom <= window.innerHeight &&
          firstSlot.top >= focused.bottom &&
          firstSlot.top < window.innerHeight
        );
      });

    const bookingProcedures = (
      overrides: Record<string, Procedure> = {}
    ): Record<string, Procedure> => ({
      "availability.getSlots": () => EVENING_SLOTS,
      "availability.getBlockedDates": () => [],
      "availability.getBookedSlots": () => [],
      "appointments.calculatePrice": ({
        appointmentDate,
      }: {
        appointmentDate: string;
      }) => priceFor(appointmentDate),
      ...overrides,
    });

    it("affiche dès l'arrivée les plages d'ouverture, ou « aucun créneau ouvert » (RES-02)", async () => {
      const { page } = await open("/booking", bookingProcedures());
      // On a loaded machine the opening hours can still be loading once the page is shown.
      const checking = getBookingFormCopy("fr").checkingAvailability;
      await page.waitForFunction(
        text =>
          !document
            .querySelector("#booking-opening-hours")
            ?.textContent?.includes(text),
        checking,
        { timeout: 30_000 }
      );
      const hours = await page.locator("#booking-opening-hours").innerText();
      expect(hours).toContain(bookingContent.fr.form.openingHours);
      expect(hours).toContain("lun. 18:00–21:00");
      expect(hours).toContain("dim. 18:00–21:00");
      await page.context().close();

      const closed = await open(
        "/booking",
        bookingProcedures({ "availability.getSlots": () => [] })
      );
      const status = closed.page.locator("#availability-status");
      await closed.page.waitForFunction(
        () =>
          document
            .querySelector("#availability-status")
            ?.getAttribute("data-state") === "unavailable",
        undefined,
        { timeout: 30_000 }
      );
      expect(await status.getAttribute("data-state")).toBe("unavailable");
      expect(await status.innerText()).toBe(
        "Aucun horaire de consultation n’est actuellement ouvert."
      );
      expect(await closed.page.locator("#booking-day").isDisabled()).toBe(true);
      await closed.page.context().close();
    }, 60_000);

    it("propose les jours ouverts sans les dates bloquées, puis une grille de 30 min pilotable au clavier, en heure de Paris et heure locale (RES-02, RES-04)", async () => {
      const [firstDay, blockedDay, thirdDay] = openDays();
      // 18:30 est déjà pris le troisième jour ouvert.
      const taken = parisBookingSlotStart(thirdDay, "18:30")!;
      const { page, calls } = await open(
        "/booking",
        bookingProcedures({
          "availability.getBlockedDates": () => [{ date: blockedDay }],
          "availability.getBookedSlots": ({ date }: { date: string }) =>
            date === thirdDay ? [taken] : [],
        }),
        { timezoneId: "Asia/Dubai" }
      );

      const days = await page
        .locator("#booking-day option")
        .evaluateAll(options =>
          options.map(option => (option as HTMLOptionElement).value)
        );
      expect(days[0]).toBe("");
      expect(days).toContain(firstDay);
      expect(days).not.toContain(blockedDay);
      expect(days.length - 1).toBe(openDays([blockedDay]).length);

      await page.locator("#booking-day").selectOption(thirdDay);
      const grid = page.getByRole("group", {
        name: bookingContent.fr.form.slotsLegend,
      });
      await grid.getByRole("radio").first().waitFor();
      const localTime = (time: string) =>
        new Intl.DateTimeFormat("fr-FR", {
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
          timeZone: "Asia/Dubai",
        }).format(parisBookingSlotStart(thirdDay, time)!);
      // Horaires de Paris, chacun avec l'heure de Dubaï ; 18:30, déjà réservé, n'est pas proposé.
      expect(
        await grid
          .getByRole("radio")
          .evaluateAll(radios =>
            radios.map(radio => radio.closest("label")!.textContent)
          )
      ).toEqual(
        ["18:00", "19:00", "19:30", "20:00", "20:30"].map(
          time => `${time}${localTime(time)} chez vous`
        )
      );

      // Clavier : Tab entre dans la grille, Espace choisit, la flèche droite passe à l'horaire suivant.
      await page.locator("#booking-day").focus();
      await page.keyboard.press("Tab");
      expect(
        await page.evaluate(
          () => (document.activeElement as HTMLInputElement).value
        )
      ).toBe(parisBookingSlotStart(thirdDay, "18:00")!.toISOString());
      await page.keyboard.press("Space");
      await page.keyboard.press("ArrowRight");
      const nineteen = parisBookingSlotStart(thirdDay, "19:00")!.toISOString();
      expect(
        await page.evaluate(
          () => (document.activeElement as HTMLInputElement).value
        )
      ).toBe(nineteen);
      expect(
        await grid.getByRole("radio", { checked: true }).getAttribute("value")
      ).toBe(nineteen);
      // Horaire au clavier entouré d'un anneau de focus, absent des autres horaires.
      expect(
        await page.evaluate(
          () =>
            getComputedStyle(
              (document.activeElement as HTMLElement).nextElementSibling!
            ).boxShadow
        )
      ).not.toBe("none");
      expect(
        await grid
          .getByRole("radio")
          .first()
          .evaluate(
            radio => getComputedStyle(radio.nextElementSibling!).boxShadow
          )
      ).toBe("none");

      await page
        .locator("#availability-status[data-state='available']")
        .waitFor();
      const recap = await page.locator("p.text-primary[aria-live]").innerText();
      expect(recap).toContain("19:00 (heure de Paris)");
      expect(recap).toContain(`soit ${localTime("19:00")} chez vous`);
      // Créneau du soir : tarif de nuit, calculé pour l'instant exact choisi.
      await page.getByText("150 €", { exact: true }).last().waitFor();
      expect(
        calls
          .filter(call => call.procedure === "appointments.calculatePrice")
          .at(-1)?.input
      ).toEqual({ appointmentDate: nineteen });
      await page.context().close();
    }, 60_000);

    it("envoie l'instant exact et la langue, puis traduit un refus « créneau déjà pris » dans la page et propose les horaires libres les plus proches (EN-06, RES-10)", async () => {
      const [firstDay] = openDays();
      const { page, calls, alerts } = await open(
        "/booking",
        bookingProcedures({
          "appointments.create": () =>
            refuse(
              "CONFLICT",
              409,
              "Ce créneau vient d’être réservé par un autre patient. Veuillez en choisir un autre.",
              "slot_taken"
            ),
        }),
        { language: "en" }
      );
      await page.locator("#booking-name").fill("Test Patient");
      await page.locator("#booking-email").fill("patient@example.test");
      await page.locator("#booking-phone").fill("+971 50 123 4567");
      await page.locator("#booking-day").selectOption(firstDay);
      const slot = page
        .getByRole("group", { name: bookingContent.en.form.slotsLegend })
        .getByRole("radio")
        .last();
      const chosen = await slot.getAttribute("value");
      // Clic (ou toucher) sur l'horaire affiché : le bouton radio natif est dans son libellé.
      await slot.locator("xpath=..").click();
      expect(await slot.isChecked()).toBe(true);
      await page.locator("#booking-details").fill("Practical questions");
      const grid = page.getByRole("group", {
        name: bookingContent.en.form.slotsLegend,
      });
      const values = await grid
        .getByRole("radio")
        .evaluateAll(radios =>
          radios.map(radio => (radio as HTMLInputElement).value)
        );
      await page
        .getByRole("button", { name: bookingContent.en.form.submit })
        .click();
      await page.waitForFunction(
        () =>
          document.querySelector("button[type=submit]") &&
          !(
            document.querySelector("button[type=submit]") as HTMLButtonElement
          ).textContent?.includes("Processing")
      );
      await expect
        .poll(() => submitErrorText(page))
        .toBe(bookingContent.en.refusals.slot_taken);

      expect(
        calls.find(call => call.procedure === "appointments.create")?.input
      ).toMatchObject({
        appointmentDate: chosen,
        language: "en",
        customerPhone: "+971 50 123 4567",
      });
      // Dans la page, annoncé (role=alert) et focalisé : aucune fenêtre d'alerte.
      expect(alerts).toEqual([]);
      expect(
        await page.evaluate(() => {
          const active = document.activeElement;
          return (
            active?.id === "booking-submit-error" &&
            active.getAttribute("role") === "alert"
          );
        })
      ).toBe(true);
      // L'agenda est rechargé pour que la grille ne propose plus l'horaire pris.
      await expect
        .poll(
          () =>
            calls.filter(
              call => call.procedure === "availability.getBookedSlots"
            ).length
        )
        .toBeGreaterThan(1);
      // L'horaire pris étant le dernier du jour, les (au plus) trois précédents sont mis en avant, et dits dans le message, en tête de la grille.
      const nearest = values.filter(value => value !== chosen).slice(-3);
      expect(
        await grid
          .locator("label[data-suggested] input")
          .evaluateAll(radios =>
            radios.map(radio => (radio as HTMLInputElement).value)
          )
      ).toEqual(nearest);
      expect(await grid.locator("#booking-submit-error").count()).toBe(1);
      if (nearest.length > 0) {
        const times = nearest.map(value =>
          new Intl.DateTimeFormat("en-GB", {
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
            timeZone: "Europe/Paris",
          }).format(new Date(value))
        );
        expect(
          await page
            .locator("#booking-submit-error #booking-nearest-slots")
            .innerText()
        ).toBe(bookingContent.en.form.nearestSlots(times));
      }
      // Défilement doux de la page (scroll-behavior: smooth) : le message qui a le focus arrive à l'écran, les horaires sous lui.
      await expect
        .poll(() => focusedRefusalOnScreen(page), { timeout: 5_000 })
        .toBe(true);
      await page.context().close();
    }, 60_000);

    it("garde à l'écran, sur téléphone, le refus d'un créneau pris qui a le focus, avec les horaires sous lui (RES-10)", async () => {
      const [firstDay] = openDays();
      const { page, alerts } = await open(
        "/booking",
        bookingProcedures({
          "appointments.create": () =>
            refuse(
              "CONFLICT",
              409,
              "Ce créneau vient d’être réservé par un autre patient. Veuillez en choisir un autre.",
              "slot_taken"
            ),
        }),
        {
          context: {
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true,
          },
        }
      );
      const grid = page.getByRole("group", {
        name: bookingContent.fr.form.slotsLegend,
      });
      await page.locator("#booking-name").fill("Test Patient");
      await page.locator("#booking-email").fill("patient@example.test");
      await page.locator("#booking-phone").fill("+33 6 12 34 56 78");
      await page.locator("#booking-day").selectOption(firstDay);
      await grid.getByRole("radio").first().locator("xpath=..").click();
      await page.locator("#booking-details").fill("Questions pratiques");
      await page
        .locator("#availability-status[data-state='available']")
        .waitFor();
      await page
        .getByRole("button", { name: bookingContent.fr.form.submit })
        .click();

      await expect
        .poll(() => submitErrorText(page))
        .toBe(bookingContent.fr.refusals.slot_taken);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe(
        "booking-submit-error"
      );
      await expect
        .poll(() => focusedRefusalOnScreen(page), { timeout: 5_000 })
        .toBe(true);
      // Tab depuis le message mène aux horaires, juste en dessous.
      await page.keyboard.press("Tab");
      expect(
        await page.evaluate(
          () => (document.activeElement as HTMLInputElement | null)?.name
        )
      ).toBe("booking-slot");
      expect(alerts).toEqual([]);
      await page.context().close();
    }, 60_000);

    it("donne le temps restant du paiement en attente, et l'heure du créneau avec son fuseau (RES-04)", async () => {
      const appointmentDate = listBookableSlots(EVENING_SLOTS, [])[0].start;
      const pending = {
        trackingId: "APTPENDING0001",
        checkoutSessionId: "cs_test_pending",
        customerName: "Test Patient",
        customerEmail: "patient@example.test",
        finalPrice: 150,
        appointmentDate: appointmentDate.toISOString(),
        holdExpiresAt: new Date(Date.now() + 28.5 * 60 * 1000).toISOString(),
      };
      const { page } = await open("/booking", bookingProcedures(), {
        timezoneId: "America/Montreal",
        session: { "booking:pending:v1": JSON.stringify(pending) },
      });
      const card = page.getByRole("region", {
        name: bookingContent.fr.pending.title,
      });
      const text = await card.innerText();
      expect(text).toMatch(/Temps restant pour payer : encore 2[78] min/);
      expect(text).toContain("(heure de Paris)");
      expect(text).toContain(
        `soit ${new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/Montreal" }).format(appointmentDate)} chez vous`
      );
      expect(text).not.toContain("Réservé jusqu’à");
      // La carte retrouvée au retour de Stripe reçoit le focus par son titre, au lieu du haut de page (A11Y-10).
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.id))
        .toBe("pending-booking-title");
      await page.context().close();
    }, 60_000);

    it("ferme le paiement en attente à l'échéance sans demander les réservations d'un jour vide (RES-04)", async () => {
      const pending = {
        trackingId: "APTEXPIRING01",
        checkoutSessionId: "cs_test_expiring",
        customerName: "Test Patient",
        customerEmail: "patient@example.test",
        finalPrice: 150,
        appointmentDate: listBookableSlots(
          EVENING_SLOTS,
          []
        )[0].start.toISOString(),
        holdExpiresAt: new Date(Date.now() + 2 * 60 * 1000).toISOString(),
      };
      const { page, calls } = await open(
        "/booking",
        bookingProcedures({
          // Comme le serveur (calendarDateInput) : un jour vide est refusé.
          "availability.getBookedSlots": ({ date }: { date: string }) =>
            date ? [] : refuse("BAD_REQUEST", 400, "Invalid date"),
        }),
        {
          session: { "booking:pending:v1": JSON.stringify(pending) },
          beforeGoto: page => page.clock.install(),
        }
      );
      const card = page.getByRole("region", {
        name: bookingContent.fr.pending.title,
      });
      await card.waitFor();

      await page.clock.fastForward("03:00");
      await page.getByText(bookingContent.fr.pending.closed).waitFor();
      expect(await card.count()).toBe(0);
      // Aucun jour choisi : rien à recharger, et pas d'erreur de disponibilité affichée.
      expect(
        calls.filter(call => call.procedure === "availability.getBookedSlots")
      ).toEqual([]);
      const status = page.locator("#availability-status");
      expect(await status.getAttribute("data-state")).toBe("select");
      expect(await status.innerText()).not.toBe(
        bookingContent.fr.form.availabilityError
      );
      await page.context().close();
    }, 60_000);

    it("garde le paiement en attente quand Stripe est indisponible à la reprise, avec des libellés ponctués dans la langue de la page (EN-06)", async () => {
      const pending = {
        trackingId: "APTPENDING0002",
        checkoutSessionId: "cs_test_pending",
        customerName: "Test Patient",
        customerEmail: "patient@example.test",
        finalPrice: 150,
        appointmentDate: listBookableSlots(
          EVENING_SLOTS,
          []
        )[0].start.toISOString(),
        holdExpiresAt: new Date(Date.now() + 28.5 * 60 * 1000).toISOString(),
      };
      // Panne Stripe, puis session expirée : seul le second refus oublie le paiement en attente.
      const refusals = [
        refuse(
          "SERVICE_UNAVAILABLE",
          503,
          "Le service de paiement est momentanément indisponible. Votre créneau n’a pas été réservé.",
          "payment_unavailable"
        ),
        refuse("CONFLICT", 409, "La session de paiement a expiré"),
      ];
      const { page, calls } = await open(
        "/booking",
        bookingProcedures({
          "appointments.createCheckoutSession": () => refusals.shift(),
        }),
        {
          language: "en",
          session: { "booking:pending:v1": JSON.stringify(pending) },
        }
      );
      const { pending: copy } = bookingContent.en;
      const card = page.getByRole("region", { name: copy.title });
      const text = await card.innerText();
      expect(text).toContain(`${copy.reference}: ${pending.trackingId}`);
      expect(text).toMatch(new RegExp(`${copy.remaining}: 2[78] min left`));
      expect(text).not.toContain(" :");

      const resume = card.getByRole("button", { name: copy.resume });
      await resume.click();
      await page.getByText(copy.resumeUnavailable).waitFor();
      expect(await card.count()).toBe(1);
      expect(
        await page.evaluate(() => sessionStorage.getItem("booking:pending:v1"))
      ).not.toBeNull();

      await resume.click();
      await page.getByText(copy.resumeError).waitFor();
      expect(await card.count()).toBe(0);
      expect(
        await page.evaluate(() => sessionStorage.getItem("booking:pending:v1"))
      ).toBeNull();
      expect(
        calls.filter(
          call => call.procedure === "appointments.createCheckoutSession"
        )
      ).toHaveLength(2);
      await page.context().close();
    }, 60_000);

    it("ne dit « déjà réservés » que si les réservations ont pris tous les horaires du jour (RES-02)", async () => {
      const [firstDay, secondDay] = openDays();
      const secondDayStarts = listBookableSlots(EVENING_SLOTS, [])
        .filter(slot => slot.dayKey === secondDay)
        .map(slot => slot.start);
      let blocked: Array<{ date: string }> = [];
      const { page, alerts } = await open(
        "/booking",
        bookingProcedures({
          "availability.getBlockedDates": () => blocked,
          "availability.getBookedSlots": ({ date }: { date: string }) =>
            date === secondDay ? secondDayStarts : [],
          // Le jour vient d'être fermé dans l'administration pendant que la page était ouverte.
          "appointments.create": () => {
            blocked = [{ date: firstDay }];
            return refuse(
              "CONFLICT",
              409,
              "Cette date est indisponible",
              "date_blocked"
            );
          },
        })
      );
      const grid = page.getByRole("group", {
        name: bookingContent.fr.form.slotsLegend,
      });

      await page.locator("#booking-day").selectOption(secondDay);
      await grid.getByText(bookingContent.fr.form.noSlotsThisDay).waitFor();

      await page.locator("#booking-name").fill("Test Patient");
      await page.locator("#booking-email").fill("patient@example.test");
      await page.locator("#booking-phone").fill("+33 6 12 34 56 78");
      await page.locator("#booking-day").selectOption(firstDay);
      await grid.getByRole("radio").first().locator("xpath=..").click();
      await page.locator("#booking-details").fill("Questions pratiques");
      await page
        .locator("#availability-status[data-state='available']")
        .waitFor();
      await page
        .getByRole("button", { name: bookingContent.fr.form.submit })
        .click();
      await expect
        .poll(() => submitErrorText(page))
        .toBe(bookingContent.fr.refusals.date_blocked);
      expect(alerts).toEqual([]);

      // Jour fermé : la grille ne prétend pas que tout est réservé, comme la ligne d'état ; le jour est marqué invalide (A11Y-10).
      await grid.getByText(bookingContent.fr.form.noSlotsLeftThisDay).waitFor();
      expect(
        await page.locator("#booking-day").getAttribute("aria-invalid")
      ).toBe("true");
      expect(await grid.innerText()).not.toContain(
        bookingContent.fr.form.noSlotsThisDay
      );
      expect(await page.locator("#availability-status").innerText()).toBe(
        bookingContent.fr.form.blocked
      );
      await page.context().close();
    }, 60_000);

    it("garde le créneau du brouillon tant que l'agenda n'est pas chargé, puis le reprend (RES-02)", async () => {
      const slot = listBookableSlots(EVENING_SLOTS, []).find(
        option => option.dayKey === openDays()[1]
      )!;
      const draft = {
        name: "Test Patient",
        email: "patient@example.test",
        phone: "+33 6 12 34 56 78",
        appointmentDate: slot.start.toISOString(),
        details: "",
      };
      const storedDraft = (page: Page) =>
        page.evaluate(() =>
          JSON.parse(sessionStorage.getItem("booking:draft:v1") ?? "null")
        );

      const offline = await open(
        "/booking",
        bookingProcedures({
          "availability.getSlots": () =>
            refuse("INTERNAL_SERVER_ERROR", 500, "Internal error"),
        }),
        { session: { "booking:draft:v1": JSON.stringify(draft) } }
      );
      await expect
        .poll(() => offline.page.locator("#booking-name").inputValue())
        .toBe("Test Patient");
      expect(await storedDraft(offline.page)).toEqual(draft);
      await offline.page
        .locator("#booking-details")
        .fill("Questions pratiques");
      await expect
        .poll(() => storedDraft(offline.page))
        .toEqual({ ...draft, details: "Questions pratiques" });
      await offline.page.context().close();

      const online = await open("/booking", bookingProcedures(), {
        session: { "booking:draft:v1": JSON.stringify(draft) },
      });
      await online.page
        .locator(
          `input[name="booking-slot"][value="${draft.appointmentDate}"]:checked`
        )
        .waitFor({ state: "attached" });
      expect(await online.page.locator("#booking-day").inputValue()).toBe(
        slot.dayKey
      );
      await online.page.context().close();
    }, 60_000);

    it("annonce l'étape courante sur téléphone, ouvre la page par son h1 sans saut de niveau et propose de corriger « gmial.com » (A11Y-10, RES-10)", async () => {
      const [firstDay] = openDays();
      const { page, alerts } = await open("/booking", bookingProcedures(), {
        context: {
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        },
      });
      const copy = bookingContent.fr;
      const currentStep = () =>
        page
          .locator('[aria-current="step"]')
          .evaluateAll(steps => steps.map(step => step.textContent));
      // Libellés d'étapes masqués à l'écran sur téléphone, mais lus : « Étape 1 sur 3 : Informations ».
      expect(await currentStep()).toEqual([`${copy.stepOf(1, 3)}Informations`]);

      await page.locator("#booking-name").fill("Test Patient");
      await page.locator("#booking-email").fill("patient@gmial.com");
      await page.locator("#booking-phone").focus();
      await expect
        .poll(() => page.locator("#booking-email-suggestion").innerText())
        .toContain(copy.form.emailSuggestion("patient@gmail.com"));
      await page
        .getByRole("button", { name: copy.form.useEmailSuggestion })
        .click();
      expect(await page.locator("#booking-email").inputValue()).toBe(
        "patient@gmail.com"
      );

      await page.locator("#booking-phone").fill("+33 6 12 34 56 78");
      await page.locator("#booking-day").selectOption(firstDay);
      await page
        .getByRole("group", { name: copy.form.slotsLegend })
        .getByRole("radio")
        .first()
        .locator("xpath=..")
        .click();
      await page.locator("#booking-details").fill("Questions pratiques");
      await page
        .locator("#availability-status[data-state='available']")
        .waitFor();
      expect(await currentStep()).toEqual([`${copy.stepOf(3, 3)}Paiement`]);
      expect(
        await page.locator("#booking-confirmation-email").innerText()
      ).toBe(copy.form.confirmationTo("patient@gmail.com"));

      // Tarif affiché : aucun titre avant le h1, aucun saut de niveau ensuite.
      await page
        .getByRole("heading", { level: 2, name: copy.pricing.title })
        .waitFor();
      const levels = await page
        .locator("h1, h2, h3, h4, h5, h6")
        .evaluateAll(headings =>
          headings.map(heading => Number(heading.tagName.slice(1)))
        );
      expect(levels[0]).toBe(1);
      levels.forEach((level, index) => {
        if (index > 0)
          expect(level, levels.join(" ")).toBeLessThanOrEqual(
            levels[index - 1] + 1
          );
      });
      expect(alerts).toEqual([]);
      await page.context().close();
    }, 60_000);

    it("rappelle la date, la durée et le montant d'un rendez-vous confirmé et propose le fichier agenda (RES-05)", async () => {
      const start = parisBookingSlotStart(
        toParisBookingDateKey(new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)),
        "19:00"
      )!;
      const { page, calls } = await open(
        "/booking/confirmation?status=success&trackingId=APTCONFIRM0001&session_id=cs_test_confirmed",
        {
          "appointments.publicStatus": () => ({
            state: "confirmed",
            appointment: {
              appointmentDate: start.toISOString(),
              durationMinutes: 30,
              amountEur: 150,
            },
          }),
        }
      );
      const details = page.getByRole("definition");
      await details.first().waitFor();
      const text = (await details.allInnerTexts()).join(" | ");
      expect(text).toContain(
        `${new Intl.DateTimeFormat("fr-FR", { dateStyle: "full", timeStyle: "short", timeZone: "Europe/Paris" }).format(start)} (heure de Paris)`
      );
      expect(text).toContain("30 minutes");
      expect(text.replace(/\s/g, " ")).toContain("150,00 €");
      expect(calls[0].input).toEqual({
        trackingId: "APTCONFIRM0001",
        sessionId: "cs_test_confirmed",
      });

      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page
          .getByRole("button", {
            name: confirmationContent.fr.appointment.addToCalendar,
          })
          .click(),
      ]);
      expect(download.suggestedFilename()).toBe(
        "consultation-APTCONFIRM0001.ics"
      );
      const ics = await import("node:fs/promises").then(async fs =>
        fs.readFile(await download.path(), "utf8")
      );
      const utc = (date: Date) =>
        date
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z")
          .replace(/[-:]/g, "");
      expect(ics).toContain(`DTSTART:${utc(start)}`);
      expect(ics).toContain(
        `DTEND:${utc(new Date(start.getTime() + 30 * 60 * 1000))}`
      );
      expect(ics.replace(/\r\n /g, "")).toContain("APTCONFIRM0001");
      await page.context().close();
    }, 60_000);

    it("remplace « se met à jour automatiquement » après 2 min sans confirmation (RES-05)", async () => {
      const { page } = await open(
        "/booking/confirmation?status=success&trackingId=APTWAITING0001&session_id=cs_test_waiting",
        {
          "appointments.publicStatus": () => ({ state: "processing" }),
        },
        { beforeGoto: page => page.clock.install() }
      );
      const description = page.locator("[data-state='processing'] p").first();
      await expect
        .poll(() => description.innerText())
        .toContain(confirmationContent.fr.processing.autoUpdate);
      expect(await page.getByRole("definition").count()).toBe(0);
      expect(
        await page
          .getByRole("button", {
            name: confirmationContent.fr.appointment.addToCalendar,
          })
          .count()
      ).toBe(0);

      await page.clock.fastForward("02:01");
      await expect
        .poll(() => description.innerText())
        .toContain(confirmationContent.fr.processing.stalled);
      expect(await description.innerText()).not.toContain(
        confirmationContent.fr.processing.autoUpdate
      );
      await page.context().close();
    }, 60_000);

    it("traduit aussi les limites anti-abus et le paiement indisponible, et n'affiche jamais le texte français d'un refus sans motif (EN-06)", async () => {
      const [firstDay] = openDays();
      const refusals = [
        refuse(
          "TOO_MANY_REQUESTS",
          429,
          "Trop de tentatives de réservation ont été effectuées. Veuillez réessayer dans une heure ou nous contacter directement.",
          "rate_limited"
        ),
        refuse(
          "TOO_MANY_REQUESTS",
          429,
          "Vous avez déjà deux réservations en attente de paiement. Finalisez ou annulez l’un de ces paiements.",
          "too_many_holds"
        ),
        refuse(
          "SERVICE_UNAVAILABLE",
          503,
          "Le service de paiement est momentanément indisponible. Votre créneau n’a pas été réservé.",
          "payment_unavailable"
        ),
        // Refus sans motif connu : message générique de la page, jamais le texte du serveur.
        refuse(
          "TOO_MANY_REQUESTS",
          429,
          "Veuillez patienter avant de soumettre une nouvelle demande."
        ),
      ];
      const { page, alerts } = await open(
        "/booking",
        bookingProcedures({ "appointments.create": () => refusals.shift() }),
        { language: "en" }
      );
      await page.locator("#booking-name").fill("Test Patient");
      await page.locator("#booking-email").fill("patient@example.test");
      await page.locator("#booking-phone").fill("+44 20 7946 0958");
      await page.locator("#booking-day").selectOption(firstDay);
      await page
        .getByRole("group", { name: bookingContent.en.form.slotsLegend })
        .getByRole("radio")
        .first()
        .locator("xpath=..")
        .click();
      await page.locator("#booking-details").fill("Practical questions");

      const { refusals: messages, bookingError } = bookingContent.en;
      const expected = [
        messages.rate_limited,
        messages.too_many_holds,
        messages.payment_unavailable,
        bookingError,
      ];
      for (const message of expected) {
        await page
          .locator("#availability-status[data-state='available']")
          .waitFor();
        await page
          .getByRole("button", { name: bookingContent.en.form.submit })
          .click();
        await expect.poll(() => submitErrorText(page)).toBe(message);
        expect(message).not.toMatch(/réservation|paiement|Veuillez|créneau/);
      }
      // Trop d'essais : le message donne le téléphone du cabinet (RES-08).
      expect(messages.rate_limited).toContain("+33 9 72 15 24 13");
      expect(alerts).toEqual([]);
      await page.context().close();
    }, 60_000);

    it("n'affiche l'anti-robot que sur demande du serveur, puis envoie un jeton neuf à chaque essai (ABUS-02)", async () => {
      const [firstDay] = openDays();
      const refusals = [
        refuse(
          "PRECONDITION_FAILED",
          412,
          "Pour finaliser cette réservation, effectuez la vérification anti-robot.",
          "security_check_required"
        ),
        refuse(
          "CONFLICT",
          409,
          "Ce créneau vient d’être réservé par un autre patient.",
          "slot_taken"
        ),
        refuse(
          "CONFLICT",
          409,
          "Ce créneau vient d’être réservé par un autre patient.",
          "slot_taken"
        ),
      ];
      // Faux Cloudflare : chaque vérification rendue donne aussitôt un jeton différent.
      const fakeTurnstile =
        "let rendered = 0; window.turnstile = { render(element, options) { rendered += 1; setTimeout(() => options.callback(`fake-turnstile-token-${rendered}-0123456789`), 0); return `widget-${rendered}`; }, remove() {}, reset() {} };";
      const { page, calls, alerts } = await open(
        "/booking",
        bookingProcedures({ "appointments.create": () => refusals.shift() }),
        {
          language: "en",
          beforeGoto: async page => {
            await page.route("https://challenges.cloudflare.com/**", request =>
              request.fulfill({
                contentType: "text/javascript",
                body: fakeTurnstile,
              })
            );
          },
        }
      );
      await page.locator("#booking-name").fill("Test Patient");
      await page.locator("#booking-email").fill("patient@example.test");
      await page.locator("#booking-phone").fill("+44 20 7946 0958");
      await page.locator("#booking-day").selectOption(firstDay);
      await page
        .getByRole("group", { name: bookingContent.en.form.slotsLegend })
        .getByRole("radio")
        .first()
        .locator("xpath=..")
        .click();
      await page.locator("#booking-details").fill("Practical questions");
      const submit = page.getByRole("button", {
        name: bookingContent.en.form.submit,
      });
      const createInputs = () =>
        calls
          .filter(call => call.procedure === "appointments.create")
          .map(call => call.input as { turnstileToken: string });

      // Parcours normal : aucune vérification affichée ni jeton envoyé.
      await page
        .locator("#availability-status[data-state='available']")
        .waitFor();
      expect(
        await page.locator("script#cloudflare-turnstile-script").count()
      ).toBe(0);
      await submit.click();
      await expect
        .poll(() => submitErrorText(page))
        .toBe(bookingContent.en.refusals.security_check_required);
      expect(createInputs()[0]).not.toHaveProperty("turnstileToken");

      for (const attempt of [1, 2]) {
        await expect.poll(() => submit.isEnabled()).toBe(true);
        // Une seule vérification affichée à la fois (sa clé ne croise pas celle du message de refus).
        expect(
          await page.locator("[aria-label='Anti-bot verification']").count()
        ).toBe(1);
        await submit.click();
        await expect.poll(() => createInputs().length).toBe(attempt + 1);
        expect(createInputs()[attempt].turnstileToken).toBe(
          `fake-turnstile-token-${attempt}-0123456789`
        );
        // Le refus arrive après la requête (le message précédent a disparu à l’envoi) : attendu avant l’essai suivant.
        await expect
          .poll(() => submitErrorText(page))
          .toBe(bookingContent.en.refusals.slot_taken);
      }
      expect(alerts).toEqual([]);
      await page.context().close();
    }, 60_000);

    it("affiche une erreur et un bouton « Réessayer » quand les réservations du jour ne se chargent pas, sans perdre le focus du clavier (RES-02)", async () => {
      const [firstDay, secondDay] = openDays();
      const secondDayStarts = listBookableSlots(EVENING_SLOTS, [])
        .filter(slot => slot.dayKey === secondDay)
        .map(slot => slot.start);
      let bookedSlotsDown = true;
      let release = () => {};
      const { page, calls } = await open(
        "/booking",
        bookingProcedures({
          // Service rétabli : la réponse est retenue jusqu'à release(), le temps de vérifier le bouton pendant le nouvel essai.
          "availability.getBookedSlots": ({ date }: { date: string }) =>
            bookedSlotsDown
              ? refuse("INTERNAL_SERVER_ERROR", 500, "Internal error")
              : new Promise(resolve => {
                  release = () =>
                    resolve(date === secondDay ? secondDayStarts : []);
                }),
        }),
        { language: "en" }
      );
      await page.locator("#booking-day").selectOption(firstDay);
      const grid = page.getByRole("group", {
        name: bookingContent.en.form.slotsLegend,
      });
      // L'erreur s'affiche après les nouvelles tentatives automatiques de la requête (environ 7 s).
      const retry = grid.getByRole("button", {
        name: bookingContent.en.form.retry,
      });
      await retry.waitFor({ timeout: 20_000 });
      expect(await grid.getByRole("alert").innerText()).toContain(
        bookingContent.en.form.slotsError
      );
      expect(await grid.getByRole("radio").count()).toBe(0);
      const status = page.locator("#availability-status");
      expect(await status.getAttribute("data-state")).toBe("unavailable");
      expect(await status.innerText()).toBe(
        getBookingFormCopy("en").availabilityError
      );

      // Nouvel essai au clavier : le bouton garde le focus pendant la requête, un second appui
      // ne relance rien, puis le focus passe au premier horaire de la grille qui le remplace.
      const bookedSlotsCalls = () =>
        calls.filter(call => call.procedure === "availability.getBookedSlots")
          .length;
      const isFocused = (element: Element) =>
        element === document.activeElement;
      const attempts = bookedSlotsCalls();
      bookedSlotsDown = false;
      await retry.focus();
      await page.keyboard.press("Enter");
      await expect.poll(bookedSlotsCalls).toBe(attempts + 1);
      const pendingRetry = grid.getByRole("alert").getByRole("button");
      expect(await pendingRetry.getAttribute("aria-disabled")).toBe("true");
      expect(await pendingRetry.innerText()).toBe(
        getBookingFormCopy("en").checkingAvailability
      );
      expect(await pendingRetry.evaluate(isFocused)).toBe(true);
      await page.keyboard.press("Enter");
      release();
      const firstSlot = grid.getByRole("radio").first();
      await firstSlot.waitFor({ state: "attached" });
      await expect.poll(() => firstSlot.evaluate(isFocused)).toBe(true);
      expect(bookedSlotsCalls()).toBe(attempts + 1);
      expect(await grid.getByRole("alert").count()).toBe(0);
      expect(await status.getAttribute("data-state")).toBe("select");

      // Jour déjà entièrement réservé : le focus passe sur le message qui remplace la grille.
      bookedSlotsDown = true;
      await page.locator("#booking-day").selectOption(secondDay);
      await retry.waitFor({ timeout: 20_000 });
      const failures = bookedSlotsCalls();
      bookedSlotsDown = false;
      await retry.focus();
      await page.keyboard.press("Enter");
      await expect.poll(bookedSlotsCalls).toBe(failures + 1);
      release();
      const fullyBooked = grid.getByText(bookingContent.en.form.noSlotsThisDay);
      await fullyBooked.waitFor();
      await expect.poll(() => fullyBooked.evaluate(isFocused)).toBe(true);
      await page.context().close();
    }, 60_000);

    it("relance aussi le tarif avec « Réessayer », et dit dans le statut quand le tarif n'a pas pu être calculé ou est en cours de nouvel essai (RES-02)", async () => {
      // Deux horaires du premier jour pris sont cochés tour à tour : des jours encore entiers, donc
      // pas aujourd'hui dès que le délai de 2 h y retire un horaire (de 18:00 à 18:30 à Paris, il
      // n'en reste qu'un).
      const bookable = listBookableSlots(EVENING_SLOTS, []);
      const days = Array.from(new Set(bookable.map(slot => slot.dayKey)));
      const slotCount = (day: string) =>
        bookable.filter(slot => slot.dayKey === day).length;
      const fullDay = Math.max(...days.map(slotCount));
      const [firstDay, secondDay] = days.filter(
        day => slotCount(day) === fullDay
      );
      const copy = getBookingFormCopy("de");
      let agendaDown = false;
      let priceDown = false;
      let failNextPrice = false;
      // Réponse du tarif retenue jusqu'à `releasePrice()`, pour observer la page pendant le nouvel essai.
      let priceHold: Promise<void> | undefined;
      let releasePrice = () => {};
      const holdPrice = () => {
        priceHold = new Promise(resolve => {
          releasePrice = resolve;
        });
      };
      const agenda =
        (answer: Procedure): Procedure =>
        input =>
          agendaDown
            ? refuse("INTERNAL_SERVER_ERROR", 500, "Internal error")
            : answer(input);
      const { page, calls } = await open(
        "/booking",
        bookingProcedures({
          "availability.getSlots": agenda(() => EVENING_SLOTS),
          "availability.getBlockedDates": agenda(() => []),
          "availability.getBookedSlots": agenda(() => []),
          "appointments.calculatePrice": async (input: {
            appointmentDate: string;
          }) => {
            if (agendaDown || priceDown || failNextPrice) {
              failNextPrice = false;
              return refuse("INTERNAL_SERVER_ERROR", 500, "Internal error");
            }
            await priceHold;
            return priceFor(input.appointmentDate);
          },
        }),
        { language: "de" }
      );
      await page.locator("#booking-day").selectOption(firstDay);
      const grid = page.getByRole("group", {
        name: bookingContent.de.form.slotsLegend,
      });
      const status = page.locator("#availability-status");
      const submit = page.getByRole("button", { name: copy.submit });
      await grid.getByRole("radio").first().waitFor();
      const [first, second] = await grid
        .getByRole("radio")
        .evaluateAll(radios =>
          radios.map(radio => (radio as HTMLInputElement).value)
        );
      const slot = (value: string) => grid.locator(`input[value="${value}"]`);
      await slot(first).locator("xpath=..").click();
      await expect.poll(() => submit.isEnabled()).toBe(true);

      // Retour sur l'onglet : l'agenda et le tarif repartent dans la même requête groupée, qui échoue.
      agendaDown = true;
      await page.evaluate(() => {
        for (const visibility of ["hidden", "visible"]) {
          Object.defineProperty(document, "visibilityState", {
            value: visibility,
            configurable: true,
          });
          // React Query écoute sur window : l’événement doit remonter du document.
          document.dispatchEvent(
            new Event("visibilitychange", { bubbles: true })
          );
        }
      });
      const retry = grid.getByRole("button", {
        name: bookingContent.de.form.retry,
      });
      await retry.waitFor({ timeout: 20_000 });
      expect(await submit.isDisabled()).toBe(true);

      // « Réessayer » relance le tarif avec l'agenda. L'agenda revient le premier (le tarif échoue
      // encore une fois, puis le nouvel essai de React Query est retenu) : tant que le tarif n'est
      // pas revenu, le statut dit « Verfügbarkeit wird geprüft… », pas « Termin verfügbar ».
      agendaDown = false;
      failNextPrice = true;
      holdPrice();
      const priceCalls = () =>
        calls.filter(call => call.procedure === "appointments.calculatePrice")
          .length;
      const beforeRetry = priceCalls();
      await retry.click();
      await expect
        .poll(() => priceCalls(), { timeout: 10_000 })
        .toBe(beforeRetry + 2);
      await slot(first).waitFor();
      expect(await status.getAttribute("data-state")).toBe("checking");
      expect(await status.innerText()).toBe(copy.checkingAvailability);
      expect(await submit.isDisabled()).toBe(true);

      // Le tarif revient : l'horaire est toujours coché et le paiement possible.
      releasePrice();
      await expect.poll(() => submit.isEnabled()).toBe(true);
      expect(priceCalls()).toBe(beforeRetry + 2);
      expect(await slot(first).isChecked()).toBe(true);
      expect(await status.getAttribute("data-state")).toBe("available");
      expect(await status.innerText()).toBe(copy.available);

      // Tarif seul en échec pour un autre horaire : le statut le dit au lieu de « Termin verfügbar »,
      // et une alerte sous le statut propose son propre « Erneut versuchen », la grille restant affichée.
      priceDown = true;
      await slot(second).locator("xpath=..").click();
      await page
        .locator("#availability-status[data-state='unavailable']")
        .waitFor({ timeout: 20_000 });
      expect(await status.innerText()).toBe(bookingContent.de.form.priceError);
      expect(await submit.isDisabled()).toBe(true);
      expect(await grid.getByRole("alert").count()).toBe(0);
      const priceAlert = page
        .getByRole("alert")
        .filter({ hasText: bookingContent.de.form.priceError });
      const priceRetry = priceAlert.getByRole("button", {
        name: bookingContent.de.form.retry,
      });

      // Nouvel essai au clavier : seul le tarif est redemandé ; pendant l'attente, le statut et le
      // bouton disent « Verfügbarkeit wird geprüft… » et le bouton garde le focus.
      priceDown = false;
      holdPrice();
      const afterFailure = priceCalls();
      const bookedSlotsCalls = calls.filter(
        call => call.procedure === "availability.getBookedSlots"
      ).length;
      await priceRetry.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => priceCalls()).toBe(afterFailure + 1);
      expect(await status.getAttribute("data-state")).toBe("checking");
      expect(await status.innerText()).toBe(copy.checkingAvailability);
      const priceRetryButton = priceAlert.getByRole("button");
      expect(await priceRetryButton.innerText()).toBe(
        copy.checkingAvailability
      );
      expect(
        await priceRetryButton.evaluate(
          element => element === document.activeElement
        )
      ).toBe(true);

      // Le tarif revient : l'alerte disparaît et le focus passe sur l'horaire coché.
      releasePrice();
      await expect.poll(() => submit.isEnabled()).toBe(true);
      expect(priceCalls()).toBe(afterFailure + 1);
      expect(
        calls.filter(call => call.procedure === "availability.getBookedSlots")
          .length
      ).toBe(bookedSlotsCalls);
      expect(await status.innerText()).toBe(copy.available);
      expect(await priceAlert.count()).toBe(0);
      await expect
        .poll(() =>
          slot(second).evaluate(element => element === document.activeElement)
        )
        .toBe(true);

      // Visiteur parti dans « Details » pendant le nouvel essai : le focus n'est pas ramené sur la grille.
      priceDown = true;
      await page.locator("#booking-day").selectOption(secondDay);
      const later = listBookableSlots(EVENING_SLOTS, [])
        .find(option => option.dayKey === secondDay)!
        .start.toISOString();
      await slot(later).locator("xpath=..").click();
      await priceAlert.waitFor({ timeout: 20_000 });
      priceDown = false;
      holdPrice();
      await priceAlert.getByRole("button").click();
      await expect
        .poll(() => status.getAttribute("data-state"))
        .toBe("checking");
      const details = page.locator("#booking-details");
      await details.focus();
      releasePrice();
      await expect.poll(() => submit.isEnabled()).toBe(true);
      await expect.poll(() => priceAlert.count()).toBe(0);
      expect(await slot(later).isChecked()).toBe(true);
      expect(
        await details.evaluate(element => element === document.activeElement)
      ).toBe(true);
      await page.context().close();
    }, 120_000);

    it("écrit le fichier agenda et le libellé du contact avec la ponctuation de la langue de la page (RES-05)", async () => {
      const start = parisBookingSlotStart(
        toParisBookingDateKey(new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)),
        "19:00"
      )!;
      const { page } = await open(
        "/booking/confirmation?status=success&trackingId=APTCONFIRM0002&session_id=cs_test_confirmed",
        {
          "appointments.publicStatus": () => ({
            state: "confirmed",
            appointment: {
              appointmentDate: start.toISOString(),
              durationMinutes: 30,
              amountEur: 150,
            },
          }),
        },
        { language: "en" }
      );
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page
          .getByRole("button", {
            name: confirmationContent.en.appointment.addToCalendar,
          })
          .click(),
      ]);
      const ics = await import("node:fs/promises").then(async fs =>
        fs.readFile(await download.path(), "utf8")
      );
      const description = ics
        .replace(/\r\n /g, "")
        .split("\r\n")
        .find(line => line.startsWith("DESCRIPTION:"))!;
      expect(description).toContain(
        "DESCRIPTION:Reference: APTCONFIRM0002\\nDuration: 30 minutes\\nAmount paid: €150.00\\nContact us: "
      );
      expect(description).not.toContain(" :");
      // Même ponctuation sur la page, pour le libellé du contact.
      const pageText = await page.locator("main").innerText();
      expect(pageText).toContain(`${confirmationContent.en.contactTitle}: `);
      expect(pageText).not.toContain(" :");
      await page.context().close();
    }, 60_000);

    it("laisse remonter le texte de la confirmation au-dessus du bouton WhatsApp sur téléphone, sans pastille cookies (RES-05, PUB-12)", async () => {
      const start = parisBookingSlotStart(
        toParisBookingDateKey(new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)),
        "19:00"
      )!;
      // Pixel 7, en anglais, choix cookies déjà fait : WhatsApp en bas à droite ; le choix se rouvre depuis le pied de page.
      const { page } = await open(
        "/booking/confirmation?status=success&trackingId=APTCONFIRM0003&session_id=cs_test_confirmed",
        {
          "appointments.publicStatus": () => ({
            state: "confirmed",
            appointment: {
              appointmentDate: start.toISOString(),
              durationMinutes: 30,
              amountEur: 150,
            },
          }),
        },
        {
          language: "en",
          timezoneId: "Asia/Dubai",
          context: {
            viewport: { width: 412, height: 839 },
            deviceScaleFactor: 2.625,
            isMobile: true,
            hasTouch: true,
          },
        }
      );
      await page.getByRole("definition").first().waitFor();
      await page
        .locator("footer")
        .getByRole("button", { name: cookieCopy.en.manage })
        .waitFor();
      await page.locator(".whatsapp-contact-float").waitFor();
      expect(await page.locator(".cookie-preferences-shortcut").count()).toBe(
        0
      );
      await page.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .filter(
              animation =>
                (animation as CSSAnimation).animationName ===
                "page-transition-enter"
            )
            .map(animation => animation.finished)
        )
      );

      // Chaque texte et chaque commande, amené en bas de l'écran comme le fait le navigateur pour un focus.
      const covered = await page.evaluate(async () => {
        const floating = [
          ...document.querySelectorAll<HTMLElement>(
            ".cookie-preferences-shortcut, .whatsapp-contact-float"
          ),
        ];
        const blocks = [
          ...document.querySelectorAll<HTMLElement>(
            "main :is(h1, h2, p, li, dt, dd, a[href], button), footer :is(p, a[href])"
          ),
        ].filter(
          element =>
            element.getBoundingClientRect().width > 0 &&
            !floating.some(control => control.contains(element))
        );
        const result: string[] = [];
        for (const block of blocks) {
          block.scrollIntoView({ block: "end", behavior: "instant" });
          await new Promise(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          );
          const box = block.getBoundingClientRect();
          for (const control of floating) {
            const area = control.getBoundingClientRect();
            if (
              box.left < area.right &&
              area.left < box.right &&
              box.top < area.bottom &&
              area.top < box.bottom
            ) {
              result.push(
                `${control.className.split(" ")[0]} : ${block.tagName.toLowerCase()} « ${(block.textContent ?? "").trim().slice(0, 50)} »`
              );
            }
          }
        }
        return { floating: floating.length, count: blocks.length, result };
      });
      expect(covered.floating).toBe(1);
      expect(covered.count).toBeGreaterThan(10);
      expect(covered.result).toEqual([]);
      await page.context().close();
    }, 60_000);
  }
);
