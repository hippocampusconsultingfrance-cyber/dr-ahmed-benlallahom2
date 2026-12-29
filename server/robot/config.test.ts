import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionStringProblem } from "../guardrails/connectionString";
import {
  EXCLUSION_HANDOFF_PUBLIC_KEY,
  generateHandoffKeyPair,
} from "../exclusionHandoff";
import {
  FORBIDDEN_VARIABLE_NAMES,
  FORBIDDEN_VARIABLE_PREFIXES,
  isWithinCollectionWindow,
  readRobotConfig,
  type RobotContext,
  type RobotEnv,
} from "./config";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

const handoff = generateHandoffKeyPair();
const secret = (label: string) => `${label}-${randomBytes(24).toString("hex")}`;

/** A complete production configuration of the robot, every value its own. */
function productionEnv(): Record<string, string> {
  return {
    ROBOT_ENV: "production",
    ROBOT_DATABASE_URL:
      "postgresql://prosp_robot:motdepasse@db.robot.example/prospection",
    ROBOT_EXCLUSION_PEPPER: randomBytes(32).toString("base64"),
    ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8,
    CRON_SECRET: secret("cron"),
    ROBOT_EMERGENCY_STOP_TOKEN: secret("stop"),
    ROBOT_URGENT_ALERT_URL: "https://alertes.example/robot/7f3a",
    ROBOT_PROBE_URL_TICK: "https://sondes.example/ping/tick-91c2",
    ROBOT_PROBE_URL_WORK: "https://sondes.example/ping/work-4d8e",
    ROBOT_PROBE_URL_DAILY: "https://sondes.example/ping/daily-0b6f",
    ROBOT_ADMIN_BASE_URL: "https://site.example",
  };
}

function read(
  env: RobotEnv,
  context: RobotContext = "test",
  handoffPublicKey: string | null = handoff.publicKeyX
) {
  return readRobotConfig(env, context, { handoffPublicKey });
}

function without(env: Record<string, string>, ...names: string[]) {
  const copy = { ...env };
  for (const name of names) delete copy[name];
  return copy;
}

/** Codes are safe to log and to answer: none holds a value of the configuration. */
function expectNoValueIn(
  report: ReturnType<typeof read>,
  env: Record<string, string | undefined>
) {
  const text = JSON.stringify({
    core: report.core,
    full: report.full,
    warnings: report.warnings,
  });
  for (const value of Object.values(env))
    if (value && value.length >= 6 && !/^(?:true|false)$/.test(value))
      expect(text, "a value in the codes").not.toContain(value);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("configuration du robot : deux portes (server/robot/config.ts)", () => {
  it("accepte une configuration de production complète aux deux portes", () => {
    const report = read(productionEnv());
    expect(report.core).toEqual({ ok: true, codes: [] });
    expect(report.full).toEqual({ ok: true, codes: [] });
    expect(report.warnings).toEqual([]);
    expect(report.config.environment).toBe("production");
    expect(report.config.handoffPrivateKey?.asymmetricKeyType).toBe("x25519");
    expect(report.config.exclusionPepper).toHaveLength(32);
    expect(report.config.sequencer.adapter).toBe("none");
    expect(report.config.reader.enabled).toBe(false);
    expect(report.config.ai.enabled).toBe(false);
    expect(report.config.probes).toEqual({
      tick: "https://sondes.example/ping/tick-91c2",
      work: "https://sondes.example/ping/work-4d8e",
      daily: "https://sondes.example/ping/daily-0b6f",
    });
  });

  it("ne lit jamais process.env : seules comptent les variables données", () => {
    // vitest.config.ts already puts the site's dummy secrets in process.env.
    expect(process.env.STRIPE_SECRET_KEY).toBeTruthy();
    vi.stubEnv("ROBOT_ENV", "production");
    expect(read(productionEnv()).core.ok).toBe(true);
    expect(read({}).core.codes).toContain("missing_variable:ROBOT_ENV");
  });

  describe("porte principale : refus pour chaque variable du site", () => {
    it.each([...FORBIDDEN_VARIABLE_NAMES])("%s", name => {
      const env = { ...productionEnv(), [name]: "valeur-du-site-123456" };
      const report = read(env);
      expect(report.core.ok).toBe(false);
      expect(report.core.codes).toEqual([`forbidden_variable_present:${name}`]);
      expect(report.full.ok).toBe(true);
      expectNoValueIn(report, env);
    });

    it.each([...FORBIDDEN_VARIABLE_PREFIXES])("préfixe %s", prefix => {
      const name = `${prefix}${prefix.endsWith("_") ? "" : "_"}EXEMPLE`;
      const env = { ...productionEnv(), [name]: "valeur-du-site-123456" };
      const report = read(env);
      expect(report.core.codes).toEqual([`forbidden_variable_present:${name}`]);
      expectNoValueIn(report, env);
    });

    it("garde CRON_SECRET (le nom imposé par Vercel, OD-8) et ne compte pas une variable vide", () => {
      expect(read(productionEnv()).core.ok).toBe(true);
      expect(
        read({ ...productionEnv(), STRIPE_SECRET_KEY: "  " }).core.ok
      ).toBe(true);
      const report = read({
        ...productionEnv(),
        PGPASSWORD: "x".repeat(10),
        DATABASE_URL: "postgres://site@db.example/site",
      });
      expect(report.core.codes).toEqual([
        "forbidden_variable_present:DATABASE_URL",
        "forbidden_variable_present:PGPASSWORD",
      ]);
    });
  });

  describe("porte principale : environnement, base, poivre, clé de transmission, secret des tâches", () => {
    it("refuse un ROBOT_ENV absent ou inconnu, et un environnement qui ne correspond pas au lieu d’exécution", () => {
      expect(read(without(productionEnv(), "ROBOT_ENV")).core.codes).toContain(
        "missing_variable:ROBOT_ENV"
      );
      expect(
        read({ ...productionEnv(), ROBOT_ENV: "prod" }).core.codes
      ).toContain("invalid_variable:ROBOT_ENV");
      const vercel = (env: Record<string, string>) =>
        read(env, "vercel").core.codes;
      expect(vercel(productionEnv())).toEqual([]);
      expect(vercel({ ...productionEnv(), VERCEL_ENV: "production" })).toEqual(
        []
      );
      expect(vercel({ ...productionEnv(), VERCEL_ENV: "preview" })).toContain(
        "invalid_variable:ROBOT_ENV"
      );
      expect(
        vercel({
          ...productionEnv(),
          ROBOT_ENV: "development",
          ROBOT_DATABASE_URL: "postgresql://robot@127.0.0.1:5432/robot",
        })
      ).toContain("invalid_variable:ROBOT_ENV");
      expect(read(productionEnv(), "dev").core.codes).toContain(
        "invalid_variable:ROBOT_ENV"
      );
    });

    it("refuse une base absente, d’un autre type, sans utilisateur, ou hors de cette machine en développement et en test", () => {
      expect(
        read(without(productionEnv(), "ROBOT_DATABASE_URL")).core.codes
      ).toEqual(["missing_variable:ROBOT_DATABASE_URL"]);
      for (const url of [
        "mysql://robot@db.example/robot",
        "postgresql://db.example/robot",
        "pas une adresse",
      ])
        expect(
          read({ ...productionEnv(), ROBOT_DATABASE_URL: url }).core.codes,
          url
        ).toEqual(["invalid_variable:ROBOT_DATABASE_URL"]);
      for (const environment of ["development", "test"]) {
        const local = {
          ...productionEnv(),
          ROBOT_ENV: environment,
          ROBOT_DATABASE_URL: "postgres://robot@db.robot.example/robot",
        };
        expect(read(local).core.codes, environment).toEqual([
          "variable_not_loopback:ROBOT_DATABASE_URL",
        ]);
        for (const host of ["localhost", "127.0.0.1", "[::1]"])
          expect(
            read({
              ...local,
              ROBOT_DATABASE_URL: `postgres://robot@${host}:5432/robot`,
            }).core.ok
          ).toBe(true);
      }
    });

    it("refuse une adresse de base dont un paramètre host ou hostaddr remplacerait l’hôte, dans tout environnement", () => {
      for (const environment of ["development", "test"]) {
        const local = {
          ...productionEnv(),
          ROBOT_ENV: environment,
          ROBOT_DATABASE_URL: "postgres://robot@localhost:5432/robot",
        };
        expect(read(local).core.ok, environment).toBe(true);
        for (const query of [
          "?host=db.distante.example",
          "?sslmode=disable&hostaddr=203.0.113.9",
          "?HOST=db.distante.example",
          "?host=",
        ])
          expect(
            read({
              ...local,
              ROBOT_DATABASE_URL: `postgres://robot@localhost:5432/robot${query}`,
            }).core.codes,
            `${environment} ${query}`
          ).toEqual(["invalid_variable:ROBOT_DATABASE_URL"]);
      }
      const production = productionEnv();
      expect(
        read({
          ...production,
          ROBOT_DATABASE_URL: `${production.ROBOT_DATABASE_URL}?sslmode=require&channel_binding=require`,
        }).core.ok
      ).toBe(true);
      expect(
        read({
          ...production,
          ROBOT_DATABASE_URL: `${production.ROBOT_DATABASE_URL}?sslmode=require&host=db.autre.example`,
        }).core.codes
      ).toEqual(["invalid_variable:ROBOT_DATABASE_URL"]);
    });

    it("accepte le mot de passe en hexadécimal du guide, refuse un mot de passe base64 brut qui contient « / » et accepte sa forme encodée (docs/robot/EXPLOITATION.md)", () => {
      const guide = readFileSync(
        new URL("../../docs/robot/EXPLOITATION.md", import.meta.url),
        "utf8"
      );
      const start = guide.indexOf("## Rôle de connexion du robot");
      const section = guide.slice(start, guide.indexOf("\n## ", start + 1));
      // La commande du guide tire 32 octets écrits en hexadécimal, pas en base64
      // comme le poivre : ce mot de passe tient tel quel dans l'adresse.
      expect(section).toContain(
        `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`
      );
      expect(section).not.toMatch(/se génère comme le poivre/);
      const address = (password: string) =>
        `postgresql://prosp_robot:${password}@ep-exemple-123456.eu-central-1.aws.neon.tech/neondb?sslmode=require`;
      const production = productionEnv();

      const hex = randomBytes(32).toString("hex");
      expect(hex).toMatch(/^[0-9a-f]{64}$/);
      const report = read({ ...production, ROBOT_DATABASE_URL: address(hex) });
      expect(report.core.ok).toBe(true);
      expect(report.config.databaseUrl).toBe(address(hex));
      expect(new URL(address(hex)).password).toBe(hex);
      expect(connectionStringProblem(address(hex))).toBeNull();

      // Un tirage base64 sur deux contient « / » : l'adresse devient illisible.
      const base64 = "q7G/xT2+Lm9aZ0pQ4wE1rS8uV3yB6cN5dF0hJ2kM4oA=";
      const refused = read({
        ...production,
        ROBOT_DATABASE_URL: address(base64),
      });
      expect(refused.core.codes).toEqual([
        "invalid_variable:ROBOT_DATABASE_URL",
      ]);
      expectNoValueIn(refused, { password: base64 });
      expect(connectionStringProblem(address(base64))).not.toBeNull();

      // Encodé (« / » en %2F, « + » en %2B, « = » en %3D), il est accepté et relu tel quel.
      const encoded = encodeURIComponent(base64);
      expect(encoded).toContain("%2F");
      expect(
        read({ ...production, ROBOT_DATABASE_URL: address(encoded) }).core.ok
      ).toBe(true);
      expect(decodeURIComponent(new URL(address(encoded)).password)).toBe(
        base64
      );
      expect(connectionStringProblem(address(encoded))).toBeNull();
    });

    it("refuse un poivre absent, court, mal écrit, ou égal à un autre secret (aucun repli)", () => {
      const env = productionEnv();
      expect(read(without(env, "ROBOT_EXCLUSION_PEPPER")).core.codes).toEqual([
        "missing_variable:ROBOT_EXCLUSION_PEPPER",
      ]);
      expect(
        read({
          ...env,
          ROBOT_EXCLUSION_PEPPER: randomBytes(31).toString("base64"),
        }).core.codes
      ).toEqual(["variable_too_short:ROBOT_EXCLUSION_PEPPER"]);
      expect(
        read({ ...env, ROBOT_EXCLUSION_PEPPER: "pas-du-base64!".repeat(4) })
          .core.codes
      ).toEqual(["invalid_variable:ROBOT_EXCLUSION_PEPPER"]);
      expect(
        read({ ...env, CRON_SECRET: env.ROBOT_EXCLUSION_PEPPER! }).core.codes
      ).toEqual(["secret_reused:ROBOT_EXCLUSION_PEPPER"]);
      expect(
        read({
          ...env,
          ROBOT_AI_GATEWAY_API_KEY: env.ROBOT_EXCLUSION_PEPPER!,
        }).core.codes
      ).toEqual(["secret_reused:ROBOT_EXCLUSION_PEPPER"]);
    });

    it("refuse une clé privée de transmission absente, qui n’est pas une clé PKCS#8 X25519, ou qui ne correspond pas à la clé publique inscrite", () => {
      const env = productionEnv();
      expect(
        read(without(env, "ROBOT_HANDOFF_PRIVATE_KEY")).core.codes
      ).toEqual(["missing_variable:ROBOT_HANDOFF_PRIVATE_KEY"]);
      const ed25519 = generateKeyPairSync("ed25519")
        .privateKey.export({ format: "der", type: "pkcs8" })
        .toString("base64");
      for (const value of [
        ed25519,
        randomBytes(48).toString("base64"),
        "-----BEGIN PRIVATE KEY-----",
      ])
        expect(
          read({ ...env, ROBOT_HANDOFF_PRIVATE_KEY: value }).core.codes
        ).toEqual(["invalid_variable:ROBOT_HANDOFF_PRIVATE_KEY"]);
      const other = generateHandoffKeyPair();
      const report = read({
        ...env,
        ROBOT_HANDOFF_PRIVATE_KEY: other.privateKeyPkcs8,
      });
      expect(report.core.codes).toEqual([
        "handoff_key_mismatch:ROBOT_HANDOFF_PRIVATE_KEY",
      ]);
      expect(report.config.handoffPrivateKey).toBeNull();
    });

    it("refuse de démarrer tant que la clé publique n’est pas inscrite (handoff_key_not_committed)", () => {
      const report = read(productionEnv(), "test", null);
      expect(report.core.codes).toEqual(["handoff_key_not_committed"]);
      expect(report.config.handoffPrivateKey).toBeNull();
      if (EXCLUSION_HANDOFF_PUBLIC_KEY === null)
        expect(readRobotConfig(productionEnv(), "test").core.codes).toEqual([
          "handoff_key_not_committed",
        ]);
    });

    it("accepte pour pnpm robot:dev une paire de clés propre au poste, jamais la clé de production, et la refuse ailleurs", () => {
      const workstation = generateHandoffKeyPair();
      const development = {
        ROBOT_ENV: "development",
        ROBOT_DATABASE_URL: "postgresql://robot@127.0.0.1:5432/robot",
        ROBOT_EXCLUSION_PEPPER: randomBytes(32).toString("base64"),
        ROBOT_HANDOFF_PRIVATE_KEY: workstation.privateKeyPkcs8,
      };
      // Committed key still null, or the production one: the workstation's key passes.
      for (const committed of [null, handoff.publicKeyX]) {
        const report = read(development, "dev", committed);
        expect(report.core, String(committed)).toEqual({ ok: true, codes: [] });
        expect(report.config.handoffPrivateKey?.asymmetricKeyType).toBe(
          "x25519"
        );
      }
      if (EXCLUSION_HANDOFF_PUBLIC_KEY === null)
        expect(readRobotConfig(development, "dev").core.ok).toBe(true);
      // The production private key on a workstation is refused.
      const production = read(
        { ...development, ROBOT_HANDOFF_PRIVATE_KEY: handoff.privateKeyPkcs8 },
        "dev"
      );
      expect(production.core.codes).toEqual([
        "handoff_production_key_refused:ROBOT_HANDOFF_PRIVATE_KEY",
      ]);
      expect(production.config.handoffPrivateKey).toBeNull();
      expect(
        read(
          { ...development, ROBOT_HANDOFF_PRIVATE_KEY: "pas une clé" },
          "dev"
        ).core.codes
      ).toEqual(["invalid_variable:ROBOT_HANDOFF_PRIVATE_KEY"]);
      // Anywhere else the key must be the committed one.
      expect(read(development, "test", null).core.codes).toEqual([
        "handoff_key_not_committed",
      ]);
      expect(read(development, "test").core.codes).toEqual([
        "handoff_key_mismatch:ROBOT_HANDOFF_PRIVATE_KEY",
      ]);
      const vercel = read(
        { ...development, ROBOT_ENV: "preview", CRON_SECRET: secret("cron") },
        "vercel",
        null
      );
      expect(vercel.core.codes).toEqual(["handoff_key_not_committed"]);
      expect(vercel.config.handoffPrivateKey).toBeNull();
    });

    it("exige le CRON_SECRET propre au projet du robot en production et en préproduction, d’au moins 32 caractères", () => {
      const env = without(productionEnv(), "CRON_SECRET");
      expect(read(env).core.codes).toEqual(["missing_variable:CRON_SECRET"]);
      expect(read({ ...env, ROBOT_ENV: "preview" }).core.codes).toEqual([
        "missing_variable:CRON_SECRET",
      ]);
      const local = {
        ...env,
        ROBOT_ENV: "development",
        ROBOT_DATABASE_URL: "postgresql://robot@localhost/robot",
      };
      expect(read(local).core.ok).toBe(true);
      expect(read({ ...local, ROBOT_ENV: "test" }).core.ok).toBe(true);
      expect(
        read({ ...productionEnv(), CRON_SECRET: "x".repeat(31) }).core.codes
      ).toEqual(["variable_too_short:CRON_SECRET"]);
    });
  });

  describe("porte complète : ne coupe que le travail soumis à condition", () => {
    it.each([
      "ROBOT_PROBE_URL_TICK",
      "ROBOT_PROBE_URL_WORK",
      "ROBOT_PROBE_URL_DAILY",
      "ROBOT_URGENT_ALERT_URL",
      "ROBOT_EMERGENCY_STOP_TOKEN",
    ])(
      "%s absente en production : code de la porte complète seulement",
      name => {
        const report = read(without(productionEnv(), name));
        expect(report.core.ok).toBe(true);
        expect(report.full).toEqual({
          ok: false,
          codes: [`missing_variable:${name}`],
        });
      }
    );

    it("accepte sondes, canal urgent et jeton d’arrêt absents hors production", () => {
      const env = without(
        productionEnv(),
        "ROBOT_PROBE_URL_TICK",
        "ROBOT_PROBE_URL_WORK",
        "ROBOT_PROBE_URL_DAILY",
        "ROBOT_URGENT_ALERT_URL",
        "ROBOT_EMERGENCY_STOP_TOKEN"
      );
      expect(read({ ...env, ROBOT_ENV: "preview" }).full.ok).toBe(true);
      expect(
        read({
          ...env,
          ROBOT_ENV: "development",
          ROBOT_DATABASE_URL: "postgresql://robot@localhost/robot",
        }).full.ok
      ).toBe(true);
    });

    it("refuse une sonde ou un canal urgent qui n’est pas en https, et un jeton d’arrêt court ou égal au secret des tâches", () => {
      const env = productionEnv();
      for (const url of [
        "http://alertes.example/robot",
        "https://moi:secret@alertes.example/robot",
        "pas une adresse",
      ]) {
        const report = read({ ...env, ROBOT_URGENT_ALERT_URL: url });
        expect(report.core.ok).toBe(true);
        expect(report.full.codes).toEqual([
          "variable_not_https:ROBOT_URGENT_ALERT_URL",
        ]);
        expect(report.config.urgentAlertUrl).toBeNull();
      }
      expect(
        read({ ...env, ROBOT_PROBE_URL_WORK: "ftp://sondes.example/work" }).full
          .codes
      ).toEqual(["variable_not_https:ROBOT_PROBE_URL_WORK"]);
      expect(
        read({ ...env, ROBOT_EMERGENCY_STOP_TOKEN: "court" }).full.codes
      ).toEqual(["variable_too_short:ROBOT_EMERGENCY_STOP_TOKEN"]);
      expect(
        read({ ...env, ROBOT_EMERGENCY_STOP_TOKEN: env.CRON_SECRET! }).full
          .codes
      ).toEqual(["secret_reused:ROBOT_EMERGENCY_STOP_TOKEN"]);
    });

    it("refuse le séquenceur factice en production et en préproduction, et un séquenceur inconnu", () => {
      const env = { ...productionEnv(), ROBOT_SEQUENCER: "fake" };
      expect(read(env).core.ok).toBe(true);
      expect(read(env).full.codes).toEqual([
        "fake_sequencer_refused:ROBOT_SEQUENCER",
      ]);
      expect(read({ ...env, ROBOT_ENV: "preview" }).full.codes).toEqual([
        "fake_sequencer_refused:ROBOT_SEQUENCER",
      ]);
      const local = read({
        ...env,
        ROBOT_ENV: "development",
        ROBOT_DATABASE_URL: "postgresql://robot@localhost/robot",
      });
      expect(local.full.ok).toBe(true);
      expect(local.config.sequencer.adapter).toBe("fake");
      expect(
        read({ ...productionEnv(), ROBOT_SEQUENCER: "fournisseur-x" }).full
          .codes
      ).toEqual(["unsupported_value:ROBOT_SEQUENCER"]);
    });

    it("exige, IA activée, la clé de la passerelle propre au robot, le modèle, la liste des fournisseurs et un prix pour chaque modèle", () => {
      const ai = {
        ...productionEnv(),
        ROBOT_AI_ENABLED: "true",
        ROBOT_AI_GATEWAY_API_KEY: secret("passerelle"),
        ROBOT_AI_EXTRACTION_MODEL: "createur-a/modele-extraction",
        ROBOT_AI_FALLBACK_MODELS: "createur-b/modele-secours",
        ROBOT_AI_PROVIDER_ALLOWLIST: "fournisseur-ue-1,fournisseur-ue-2",
        ROBOT_AI_PRICES: JSON.stringify({
          "createur-a/modele-extraction": { input: 30, output: 250 },
          "createur-b/modele-secours": { input: 10, output: 40 },
        }),
      };
      const complete = read(ai);
      expect(complete.full).toEqual({ ok: true, codes: [] });
      expect(complete.config.ai).toMatchObject({
        enabled: true,
        extractionModel: "createur-a/modele-extraction",
        fallbackModels: ["createur-b/modele-secours"],
        providerAllowlist: ["fournisseur-ue-1", "fournisseur-ue-2"],
        zeroDataRetention: true,
      });
      for (const name of [
        "ROBOT_AI_GATEWAY_API_KEY",
        "ROBOT_AI_EXTRACTION_MODEL",
        "ROBOT_AI_PROVIDER_ALLOWLIST",
        "ROBOT_AI_PRICES",
      ]) {
        const report = read(without(ai, name));
        expect(report.core.ok, name).toBe(true);
        expect(report.full.codes, name).toContain(`missing_variable:${name}`);
      }
      expect(
        read({
          ...ai,
          ROBOT_AI_PRICES: JSON.stringify({
            "createur-a/modele-extraction": { input: 30, output: 250 },
          }),
        }).full.codes
      ).toEqual(["unpriced_model:ROBOT_AI_PRICES"]);
      for (const prices of [
        "pas du JSON",
        "[]",
        JSON.stringify({
          "createur-a/modele-extraction": { input: -1, output: 2 },
        }),
        JSON.stringify({
          "createur-a/modele-extraction": { input: 1, output: 2, remise: 5 },
        }),
      ])
        expect(read({ ...ai, ROBOT_AI_PRICES: prices }).full.codes).toEqual([
          "invalid_variable:ROBOT_AI_PRICES",
        ]);
      expect(
        read({ ...ai, ROBOT_AI_EXTRACTION_MODEL: "sans-createur" }).full.codes
      ).toContain("invalid_variable:ROBOT_AI_EXTRACTION_MODEL");
      expect(read({ ...ai, ROBOT_AI_ENABLED: "oui" }).full.codes).toContain(
        "invalid_variable:ROBOT_AI_ENABLED"
      );
      // AI off: its variables are not required.
      expect(read(productionEnv()).full.ok).toBe(true);
    });

    it("exige l’agent utilisateur (produit, version et page de contact, OD-13) quand le lecteur de pages est activé", () => {
      const env = { ...productionEnv(), ROBOT_READER_ENABLED: "true" };
      expect(read(env).full.codes).toEqual([
        "missing_variable:ROBOT_USER_AGENT",
      ]);
      expect(
        read({
          ...env,
          ROBOT_USER_AGENT:
            "RobotProspection/1.0 (+https://site.example/robot)",
        }).full.ok
      ).toBe(true);
      expect(
        read({ ...env, ROBOT_USER_AGENT: "Mozilla/5.0" }).full.codes
      ).toEqual(["invalid_variable:ROBOT_USER_AGENT"]);
    });

    it("lit la fenêtre de collecte (UTC), y compris à cheval sur minuit, et refuse une fenêtre mal écrite", () => {
      const window = read({
        ...productionEnv(),
        ROBOT_COLLECTION_WINDOW_UTC: "06:00-18:30",
      }).config.reader.collectionWindow;
      expect(window).toEqual({ startMinute: 360, endMinute: 1110 });
      const at = (time: string) => new Date(`2027-02-03T${time}:00Z`);
      expect(isWithinCollectionWindow(window, at("06:00"))).toBe(true);
      expect(isWithinCollectionWindow(window, at("18:29"))).toBe(true);
      expect(isWithinCollectionWindow(window, at("18:30"))).toBe(false);
      expect(isWithinCollectionWindow(window, at("05:59"))).toBe(false);
      const night = { startMinute: 22 * 60, endMinute: 5 * 60 };
      expect(isWithinCollectionWindow(night, at("23:10"))).toBe(true);
      expect(isWithinCollectionWindow(night, at("04:59"))).toBe(true);
      expect(isWithinCollectionWindow(night, at("12:00"))).toBe(false);
      expect(isWithinCollectionWindow(null, at("12:00"))).toBe(true);
      for (const value of ["6h-18h", "06:00-06:00", "25:00-26:00"])
        expect(
          read({ ...productionEnv(), ROBOT_COLLECTION_WINDOW_UTC: value }).full
            .codes
        ).toEqual(["invalid_variable:ROBOT_COLLECTION_WINDOW_UTC"]);
    });

    it("avertit d’une clé de séquenceur qu’aucun adaptateur ne lit, et d’une adresse d’administration invalide", () => {
      const report = read({
        ...productionEnv(),
        ROBOT_SEQUENCER_API_KEY: secret("sequenceur"),
        ROBOT_ADMIN_BASE_URL: "http://site.example",
      });
      expect(report.core.ok && report.full.ok).toBe(true);
      expect(report.warnings).toEqual([
        "invalid_optional_variable:ROBOT_ADMIN_BASE_URL",
        "unused_variable:ROBOT_SEQUENCER_API_KEY",
      ]);
      expect(report.config.adminBaseUrl).toBeNull();
    });
  });

  it("nomme les variables dans ses codes, jamais leurs valeurs", () => {
    const env: Record<string, string> = {
      ...productionEnv(),
      ROBOT_ENV: "production",
      ROBOT_EXCLUSION_PEPPER: "Y291cnQ=",
      ROBOT_HANDOFF_PRIVATE_KEY: randomBytes(48).toString("base64"),
      CRON_SECRET: "trop-court-123",
      ROBOT_EMERGENCY_STOP_TOKEN: "jeton-court-456",
      ROBOT_URGENT_ALERT_URL: "http://alertes.example/secret-789",
      ROBOT_SEQUENCER: "vendeur-secret-000",
      ROBOT_AI_ENABLED: "true",
      ROBOT_AI_EXTRACTION_MODEL: "modele invalide 111",
      ROBOT_AI_PRICES: "{prix: secret-222}",
      STRIPE_SECRET_KEY: "sk_live_valeur_du_site_333",
    };
    const report = read(env);
    expect(report.core.ok).toBe(false);
    expect(report.full.ok).toBe(false);
    for (const code of [
      ...report.core.codes,
      ...report.full.codes,
      ...report.warnings,
    ])
      expect(code).toMatch(/^[a-z_]+(?::[A-Z0-9_]+)?$/);
    expectNoValueIn(report, env);
  });
});
