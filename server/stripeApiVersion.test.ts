import express from "express";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STRIPE_API_VERSION } from "./stripeApiVersion";
import { listen } from "./testSupport/candidateUploadApp";

// La version de l'API Stripe est fixée dans le code (server/stripeApiVersion.ts) : chaque client la
// reçoit, et elle reste celle du SDK installé. Les évènements du webhook suivent la version de
// l'endpoint dans Stripe (sinon celle du compte), où vérifier les champs que lisent les
// gestionnaires : docs/EXPLOITATION.md.

const root = path.resolve(import.meta.dirname, "..");

/** Options données à chaque client Stripe construit, le vrai SDK faisant le reste. */
let configs: unknown[];

beforeEach(() => {
  configs = [];
  vi.resetModules();
  vi.doMock("stripe", async importOriginal => {
    const actual = await importOriginal<typeof import("stripe")>();
    class RecordingStripe extends actual.default {
      constructor(
        key: string,
        config?: ConstructorParameters<typeof actual.default>[1]
      ) {
        configs.push(config);
        super(key, config);
      }
    }
    return { ...actual, default: RecordingStripe };
  });
});

afterEach(() => {
  vi.doUnmock("stripe");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("version de l'API Stripe fixée dans le code", () => {
  it("est celle du SDK installé : un SDK qui en change oblige à la relire et à la reporter", () => {
    expect(STRIPE_API_VERSION).toBe("2026-12-16.endive");
    expect(Stripe.API_VERSION).toBe(STRIPE_API_VERSION);
  });

  it("est donnée au client des réservations et de la reprise des créneaux", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_pinned_api_version");
    const stripe = (await import("./routers/appointments")).getStripeClient();
    expect(configs).toEqual([{ apiVersion: STRIPE_API_VERSION }]);
    expect(stripe.getApiField("version")).toBe(STRIPE_API_VERSION);
    expect(stripe.getApiField("host")).toBe("api.stripe.com");
  });

  it("garde en développement le paiement de test local, dans la même version (CODE-15)", async () => {
    // `pnpm dev` sans clé Stripe : startServer pose ces variables (server/_core/index.ts).
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_local_console");
    vi.stubEnv("LOCAL_STRIPE_API_URL", "http://127.0.0.1:4010");
    const stripe = (await import("./routers/appointments")).getStripeClient();
    expect(configs).toEqual([
      {
        apiVersion: STRIPE_API_VERSION,
        host: "127.0.0.1",
        port: 4010,
        protocol: "http",
      },
    ]);
    expect(stripe.getApiField("version")).toBe(STRIPE_API_VERSION);
    expect(stripe.getApiField("host")).toBe("127.0.0.1");
  });

  it("est donnée au client qui vérifie la signature du webhook", async () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_pinned_api_version");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { registerStripeWebhookRoute } =
      await import("./routes/stripeWebhook");
    const app = express();
    registerStripeWebhookRoute(app);
    const { server, baseUrl } = await listen(app as never);
    try {
      const response = await fetch(`${baseUrl}/api/stripe/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1,v1=invalide",
        },
        body: "{}",
      });
      expect(response.status).toBe(400);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
    expect(configs).toEqual([{ apiVersion: STRIPE_API_VERSION }]);
  });

  it("est donnée à chaque client Stripe que construisent le serveur et les scripts", () => {
    const sources = ["server", "scripts"].flatMap(directory =>
      readdirSync(path.join(root, directory), { recursive: true })
        .map(file => path.join(directory, String(file)))
        .filter(
          file =>
            /\.(?:ts|mts|mjs|js)$/.test(file) &&
            !/\.(?:test|spec)\.[a-z]+$/.test(file)
        )
    );
    const constructions = sources.flatMap(file => {
      const source = readFileSync(path.join(root, file), "utf8");
      return Array.from(
        source.matchAll(/\bnew\s+(Stripe\w*)\s*\(/g),
        match => ({
          file,
          className: match[1],
          call: source.slice(match.index, source.indexOf(");", match.index)),
        })
      ).filter(({ className }) => !className.endsWith("Error"));
    });
    expect(constructions.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        path.join("server", "routers", "appointments.ts"),
        path.join("server", "routes", "stripeWebhook.ts"),
      ])
    );
    for (const { file, call } of constructions)
      expect(call, file).toContain("apiVersion: STRIPE_API_VERSION");
  });
});
