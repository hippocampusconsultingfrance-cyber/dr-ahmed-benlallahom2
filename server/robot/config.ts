import type { KeyObject } from "node:crypto";
import {
  EXCLUSION_HANDOFF_PUBLIC_KEY,
  handoffPublicKeyX,
  parseHandoffPrivateKey,
} from "../exclusionHandoff";

/**
 * The robot's configuration, read from its own variables (design § 4).
 * readRobotConfig takes the environment as an argument and never reads
 * process.env itself: the tests give it plain objects (vitest.config.ts
 * puts the site's dummy secrets in process.env), and the Vercel handlers
 * give it process.env at their first request, never at import.
 *
 * Two gate levels (design § 4.4):
 *  - core: no site variable, the robot's own environment, database URL,
 *    pepper, hand-off key and cron secret. A core refusal stops every route
 *    (503) but the public health status;
 *  - full: probes, urgent channel, emergency token, sequencer, reader and
 *    AI. A full refusal only turns the gated work off; the opposition lane
 *    keeps running.
 * Every code names a variable, never its value, and is safe to log, to
 * answer to an authenticated caller and to send on the urgent channel.
 */

export const ROBOT_ENVIRONMENTS = [
  "production",
  "preview",
  "development",
  "test",
] as const;
export type RobotEnvironment = (typeof ROBOT_ENVIRONMENTS)[number];

/** Who reads the configuration: the Vercel functions, `pnpm robot:dev`, or a test. */
export type RobotContext = "vercel" | "dev" | "test";

export const ROBOT_PASSES = ["tick", "work", "daily"] as const;
export type RobotPass = (typeof ROBOT_PASSES)[number];

/** The sequencer adapters this version knows; a vendor adapter comes with its contract suite. */
export const SEQUENCER_ADAPTERS = ["none", "fake"] as const;
export type SequencerAdapter = (typeof SEQUENCER_ADAPTERS)[number];

/**
 * The site's variables (decision 9: the robot « refuse de démarrer s'il en
 * trouve un »). Every name the site requires in production
 * (PRODUCTION_REQUIRED_ENVIRONMENT_VARIABLES, server/_core/env.ts, which the
 * robot does not import: forbiddenVariables.sync.test.ts keeps both lists
 * in step) but CRON_SECRET, whose name Vercel imposes on every project: the
 * robot's project sets its own value (OD-8). Then the site's other secrets
 * and addresses.
 */
export const FORBIDDEN_VARIABLE_NAMES = [
  "JWT_SECRET",
  "DATABASE_URL",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "CLERK_SECRET_KEY",
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "RESEND_API_KEY",
  "TURNSTILE_SECRET_KEY",
  "BLOB_READ_WRITE_TOKEN",
  "CANDIDATE_AUTH_PEPPER",
  "CANDIDATE_DOCUMENT_ENCRYPTION_KEY",
  "CLERK_OWNER_USER_ID",
  "RESEND_WEBHOOK_SECRET",
  "OWNER_OPEN_ID",
  "AI_GATEWAY_API_KEY",
  "OWNER_NOTIFICATION_EMAIL",
  "PUBLIC_APP_ORIGIN",
  "RESEND_BASE_URL",
  "CLERK_PUBLISHABLE_KEY",
  "CONSULTATION_REPLY_TO",
] as const;

/** Families of site variables, and of database connections other than the robot's own (Neon and Vercel integrations, libpq). */
export const FORBIDDEN_VARIABLE_PREFIXES = [
  "STRIPE_",
  "CLERK_",
  "RESEND_",
  "TURNSTILE_",
  "BLOB_",
  "CANDIDATE_",
  "GOOGLE_DRIVE_",
  "BUILT_IN_FORGE_",
  "HEALTHCHECK_URL_",
  "POSTGRES_",
  "PG",
  "NEON_",
  "DATABASE_URL",
] as const;

export function isForbiddenVariable(name: string): boolean {
  return (
    (FORBIDDEN_VARIABLE_NAMES as readonly string[]).includes(name) ||
    FORBIDDEN_VARIABLE_PREFIXES.some(prefix => name.startsWith(prefix))
  );
}

export type RobotEnv = Readonly<Record<string, string | undefined>>;

/** The forbidden variables set (to anything but blanks) in `env`, sorted. */
export function forbiddenVariablesPresent(env: RobotEnv): string[] {
  return Object.keys(env)
    .filter(name => isForbiddenVariable(name) && Boolean(env[name]?.trim()))
    .sort();
}

export type GateLevel = { ok: boolean; codes: string[] };

/** Minutes after midnight UTC; the end is excluded, and a window may run past midnight. */
export type CollectionWindow = { startMinute: number; endMinute: number };

/** Price of a model in cents per million tokens, read and written. */
export type ModelPrice = { input: number; output: number };

export type RobotConfig = {
  context: RobotContext;
  /** null when ROBOT_ENV is missing or invalid (the core gate refuses). */
  environment: RobotEnvironment | null;
  databaseUrl: string | null;
  exclusionPepper: Buffer | null;
  /** Only when it matches the committed public key. */
  handoffPrivateKey: KeyObject | null;
  cronSecret: string | null;
  emergencyStopToken: string | null;
  urgentAlertUrl: string | null;
  adminBaseUrl: string | null;
  probes: Readonly<Record<RobotPass, string | null>>;
  sequencer: {
    adapter: SequencerAdapter | null;
    apiKey: string | null;
    webhookSecret: string | null;
  };
  reader: {
    enabled: boolean;
    userAgent: string | null;
    readPdf: boolean;
    /** null: no restriction. */
    collectionWindow: CollectionWindow | null;
  };
  ai: {
    enabled: boolean;
    gatewayApiKey: string | null;
    extractionModel: string | null;
    fallbackModels: readonly string[];
    providerAllowlist: readonly string[];
    prices: Readonly<Record<string, ModelPrice>>;
    zeroDataRetention: boolean;
  };
};

export type RobotConfigReport = {
  core: GateLevel;
  full: GateLevel;
  warnings: string[];
  config: RobotConfig;
};

export type ReadRobotConfigOptions = {
  /**
   * The committed hand-off public key; tests give a key of their own. The
   * private key must match it, except in the dev context, where it must not.
   */
  handoffPublicKey?: string | null;
};

const MIN_SECRET_LENGTH = 32;
const MIN_PEPPER_BYTES = 32;
const PROBE_VARIABLES: Readonly<Record<RobotPass, string>> = {
  tick: "ROBOT_PROBE_URL_TICK",
  work: "ROBOT_PROBE_URL_WORK",
  daily: "ROBOT_PROBE_URL_DAILY",
};
/** The robot's secrets, which must all differ from the pepper. */
const OTHER_SECRET_VARIABLES = [
  "ROBOT_HANDOFF_PRIVATE_KEY",
  "CRON_SECRET",
  "ROBOT_EMERGENCY_STOP_TOKEN",
  "ROBOT_SEQUENCER_API_KEY",
  "ROBOT_SEQUENCER_WEBHOOK_SECRET",
  "ROBOT_AI_GATEWAY_API_KEY",
] as const;

const LOOPBACK_HOSTNAME = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
/** Connection-string parameters that override the host of the URL. */
const HOST_OVERRIDE_PARAMETERS = new Set(["host", "hostaddr"]);
const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** A product token, its version and a comment that starts with the contact page (OD-13): `NomRobot/1.0 (+https://…)`. */
const USER_AGENT =
  /^[A-Za-z][A-Za-z0-9._-]{1,40}\/[0-9][0-9A-Za-z._-]{0,20} \(\+https:\/\/[^\s()]+(?:[;,] [\x20-\x27\x2A-\x7E]{1,120})?\)$/;
const COLLECTION_WINDOW =
  /^([01]\d|2[0-4]):([0-5]\d)-([01]\d|2[0-4]):([0-5]\d)$/;
/** A gateway model id as configured, `creator/model`; never written in the code. */
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,39}\/[a-z0-9][a-z0-9._:-]{0,79}$/;
const PROVIDER_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_PRICE_CENTS_PER_MILLION = 1_000_000;

export const configCodes = {
  forbidden: (name: string) => `forbidden_variable_present:${name}`,
  missing: (name: string) => `missing_variable:${name}`,
  invalid: (name: string) => `invalid_variable:${name}`,
  tooShort: (name: string) => `variable_too_short:${name}`,
  notHttps: (name: string) => `variable_not_https:${name}`,
  notLoopback: (name: string) => `variable_not_loopback:${name}`,
  reused: (name: string) => `secret_reused:${name}`,
  handoffKeyNotCommitted: "handoff_key_not_committed",
  handoffKeyMismatch: "handoff_key_mismatch:ROBOT_HANDOFF_PRIVATE_KEY",
  handoffProductionKeyRefused:
    "handoff_production_key_refused:ROBOT_HANDOFF_PRIVATE_KEY",
  fakeSequencerRefused: "fake_sequencer_refused:ROBOT_SEQUENCER",
  unsupportedSequencer: "unsupported_value:ROBOT_SEQUENCER",
  unpricedModel: "unpriced_model:ROBOT_AI_PRICES",
  unusedVariable: (name: string) => `unused_variable:${name}`,
  invalidOptional: (name: string) => `invalid_optional_variable:${name}`,
} as const;

function httpsUrlOrNull(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname !== "" &&
      url.username === "" &&
      url.password === ""
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function parseCollectionWindow(value: string): CollectionWindow | null {
  const match = COLLECTION_WINDOW.exec(value);
  if (!match) return null;
  const [startHour, startMinute, endHour, endMinute] = match
    .slice(1)
    .map(Number) as [number, number, number, number];
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  if (start > 24 * 60 || end > 24 * 60 || start === end) return null;
  return { startMinute: start, endMinute: end };
}

/** Whether `at` falls in the window (UTC); always true without one. */
export function isWithinCollectionWindow(
  window: CollectionWindow | null,
  at: Date
): boolean {
  if (!window) return true;
  const minute = at.getUTCHours() * 60 + at.getUTCMinutes();
  return window.startMinute < window.endMinute
    ? minute >= window.startMinute && minute < window.endMinute
    : minute >= window.startMinute || minute < window.endMinute;
}

function parsePrices(value: string): Record<string, ModelPrice> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const prices: Record<string, ModelPrice> = {};
  const isPrice = (amount: unknown): amount is number =>
    typeof amount === "number" &&
    Number.isFinite(amount) &&
    amount >= 0 &&
    amount <= MAX_PRICE_CENTS_PER_MILLION;
  for (const [model, price] of Object.entries(parsed)) {
    if (!MODEL_ID.test(model) || !price || typeof price !== "object")
      return null;
    const { input, output, ...rest } = price as Record<string, unknown>;
    if (Object.keys(rest).length > 0 || !isPrice(input) || !isPrice(output))
      return null;
    prices[model] = { input, output };
  }
  return prices;
}

/** Reads and checks the robot's configuration; never throws, never reads process.env. */
export function readRobotConfig(
  env: RobotEnv,
  context: RobotContext,
  options: ReadRobotConfigOptions = {}
): RobotConfigReport {
  const handoffPublicKey =
    options.handoffPublicKey === undefined
      ? EXCLUSION_HANDOFF_PUBLIC_KEY
      : options.handoffPublicKey;
  const core = new Set<string>();
  const full = new Set<string>();
  const warnings = new Set<string>();
  const read = (name: string): string | undefined => {
    const value = env[name];
    return typeof value === "string" && value.trim() !== ""
      ? value.trim()
      : undefined;
  };
  const readBoolean = (
    name: string,
    fallback: boolean,
    gate: Set<string>
  ): boolean => {
    const value = read(name);
    if (value === undefined) return fallback;
    if (value === "true" || value === "false") return value === "true";
    gate.add(configCodes.invalid(name));
    return fallback;
  };

  // Core: no site variable.
  for (const name of forbiddenVariablesPresent(env))
    core.add(configCodes.forbidden(name));

  // Core: the robot's environment, and where it runs.
  const environmentValue = read("ROBOT_ENV");
  let environment: RobotEnvironment | null = null;
  if (environmentValue === undefined)
    core.add(configCodes.missing("ROBOT_ENV"));
  else if (
    !(ROBOT_ENVIRONMENTS as readonly string[]).includes(environmentValue)
  )
    core.add(configCodes.invalid("ROBOT_ENV"));
  else environment = environmentValue as RobotEnvironment;
  if (environment !== null) {
    const vercelEnvironment = read("VERCEL_ENV");
    const fitsContext =
      context === "vercel"
        ? (environment === "production" || environment === "preview") &&
          (vercelEnvironment === undefined || vercelEnvironment === environment)
        : context === "dev"
          ? environment === "development"
          : true;
    if (!fitsContext) core.add(configCodes.invalid("ROBOT_ENV"));
  }
  // Without a valid environment, the production rules apply.
  const deployed =
    environment === null ||
    environment === "production" ||
    environment === "preview";
  const production = environment === null || environment === "production";

  // Core: the robot's own database role.
  let databaseUrl: string | null = null;
  const databaseValue = read("ROBOT_DATABASE_URL");
  if (databaseValue === undefined)
    core.add(configCodes.missing("ROBOT_DATABASE_URL"));
  else {
    let url: URL | null;
    try {
      url = new URL(databaseValue);
    } catch {
      url = null;
    }
    // A `host` or `hostaddr` parameter would replace the host of the address
    // for the PostgreSQL drivers (pg-connection-string, libpq): refused, so
    // the host checked here is the one connected to.
    if (
      !url ||
      (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
      url.username === "" ||
      url.hostname === "" ||
      [...url.searchParams.keys()].some(key =>
        HOST_OVERRIDE_PARAMETERS.has(key.toLowerCase())
      )
    )
      core.add(configCodes.invalid("ROBOT_DATABASE_URL"));
    else if (
      (environment === "development" || environment === "test") &&
      !LOOPBACK_HOSTNAME.test(url.hostname)
    )
      core.add(configCodes.notLoopback("ROBOT_DATABASE_URL"));
    else databaseUrl = databaseValue;
  }

  // Core: the robot's own pepper, with no fallback.
  let exclusionPepper: Buffer | null = null;
  const pepperValue = read("ROBOT_EXCLUSION_PEPPER");
  if (pepperValue === undefined)
    core.add(configCodes.missing("ROBOT_EXCLUSION_PEPPER"));
  else if (!STRICT_BASE64.test(pepperValue) || pepperValue.length % 4 !== 0)
    core.add(configCodes.invalid("ROBOT_EXCLUSION_PEPPER"));
  else if (Buffer.from(pepperValue, "base64").length < MIN_PEPPER_BYTES)
    core.add(configCodes.tooShort("ROBOT_EXCLUSION_PEPPER"));
  else if (OTHER_SECRET_VARIABLES.some(name => read(name) === pepperValue))
    core.add(configCodes.reused("ROBOT_EXCLUSION_PEPPER"));
  else exclusionPepper = Buffer.from(pepperValue, "base64");

  // Core: the hand-off private key, matching the committed public key.
  // `pnpm robot:dev` (context dev) runs with a key pair of the workstation's
  // own instead: the production private key stays in the vault and in the
  // robot's project (OD-25), so there a key matching the committed public
  // key is refused.
  const workstationKey = context === "dev";
  let handoffPrivateKey: KeyObject | null = null;
  if (handoffPublicKey === null && !workstationKey)
    core.add(configCodes.handoffKeyNotCommitted);
  const handoffValue = read("ROBOT_HANDOFF_PRIVATE_KEY");
  if (handoffValue === undefined)
    core.add(configCodes.missing("ROBOT_HANDOFF_PRIVATE_KEY"));
  else {
    let key: KeyObject | null = null;
    try {
      key = parseHandoffPrivateKey(handoffValue);
    } catch {
      core.add(configCodes.invalid("ROBOT_HANDOFF_PRIVATE_KEY"));
    }
    if (key && workstationKey) {
      if (handoffPublicKeyX(key) === handoffPublicKey)
        core.add(configCodes.handoffProductionKeyRefused);
      else handoffPrivateKey = key;
    } else if (key && handoffPublicKey !== null) {
      if (handoffPublicKeyX(key) === handoffPublicKey) handoffPrivateKey = key;
      else core.add(configCodes.handoffKeyMismatch);
    }
  }

  // Core when deployed: the robot project's own cron secret.
  let cronSecret: string | null = null;
  const cronValue = read("CRON_SECRET");
  if (cronValue === undefined) {
    if (deployed) core.add(configCodes.missing("CRON_SECRET"));
  } else if (cronValue.length < MIN_SECRET_LENGTH)
    core.add(configCodes.tooShort("CRON_SECRET"));
  else cronSecret = cronValue;

  // Full: emergency stop, urgent channel and probes (required in production).
  let emergencyStopToken: string | null = null;
  const stopValue = read("ROBOT_EMERGENCY_STOP_TOKEN");
  if (stopValue === undefined) {
    if (production) full.add(configCodes.missing("ROBOT_EMERGENCY_STOP_TOKEN"));
  } else if (stopValue.length < MIN_SECRET_LENGTH)
    full.add(configCodes.tooShort("ROBOT_EMERGENCY_STOP_TOKEN"));
  else if (stopValue === cronValue)
    full.add(configCodes.reused("ROBOT_EMERGENCY_STOP_TOKEN"));
  else emergencyStopToken = stopValue;

  const requiredHttps = (name: string): string | null => {
    const value = read(name);
    if (value === undefined) {
      if (production) full.add(configCodes.missing(name));
      return null;
    }
    const url = httpsUrlOrNull(value);
    if (url === null) full.add(configCodes.notHttps(name));
    return url;
  };
  const urgentAlertUrl = requiredHttps("ROBOT_URGENT_ALERT_URL");
  const probes = {
    tick: requiredHttps(PROBE_VARIABLES.tick),
    work: requiredHttps(PROBE_VARIABLES.work),
    daily: requiredHttps(PROBE_VARIABLES.daily),
  };

  let adminBaseUrl: string | null = null;
  const adminValue = read("ROBOT_ADMIN_BASE_URL");
  if (adminValue !== undefined) {
    adminBaseUrl = httpsUrlOrNull(adminValue);
    if (adminBaseUrl === null)
      warnings.add(configCodes.invalidOptional("ROBOT_ADMIN_BASE_URL"));
  }

  // Full: the sequencer (none by default; the fake one only off Vercel).
  let adapter: SequencerAdapter | null = null;
  const sequencerValue = read("ROBOT_SEQUENCER") ?? "none";
  if (!(SEQUENCER_ADAPTERS as readonly string[]).includes(sequencerValue))
    full.add(configCodes.unsupportedSequencer);
  else if (sequencerValue === "fake" && deployed)
    full.add(configCodes.fakeSequencerRefused);
  else adapter = sequencerValue as SequencerAdapter;
  const sequencerApiKey = read("ROBOT_SEQUENCER_API_KEY") ?? null;
  const sequencerWebhookSecret = read("ROBOT_SEQUENCER_WEBHOOK_SECRET") ?? null;
  // No adapter of this version reads the key, and only the fake one (off
  // Vercel) the webhook secret: set otherwise, they were meant for a vendor adapter.
  if (sequencerApiKey !== null)
    warnings.add(configCodes.unusedVariable("ROBOT_SEQUENCER_API_KEY"));
  if (sequencerWebhookSecret !== null && adapter !== "fake")
    warnings.add(configCodes.unusedVariable("ROBOT_SEQUENCER_WEBHOOK_SECRET"));

  // Full: the page reader (off by default).
  const readerEnabled = readBoolean("ROBOT_READER_ENABLED", false, full);
  let userAgent: string | null = null;
  const userAgentValue = read("ROBOT_USER_AGENT");
  if (userAgentValue !== undefined) {
    if (USER_AGENT.test(userAgentValue)) userAgent = userAgentValue;
    else full.add(configCodes.invalid("ROBOT_USER_AGENT"));
  } else if (readerEnabled) full.add(configCodes.missing("ROBOT_USER_AGENT"));
  const readPdf = readBoolean("ROBOT_READ_PDF", false, full);
  let collectionWindow: CollectionWindow | null = null;
  const windowValue = read("ROBOT_COLLECTION_WINDOW_UTC");
  if (windowValue !== undefined) {
    collectionWindow = parseCollectionWindow(windowValue);
    if (collectionWindow === null)
      full.add(configCodes.invalid("ROBOT_COLLECTION_WINDOW_UTC"));
  }

  // Full: AI extraction (off by default). Model ids come from here only.
  const aiEnabled = readBoolean("ROBOT_AI_ENABLED", false, full);
  const gatewayApiKey = read("ROBOT_AI_GATEWAY_API_KEY") ?? null;
  let extractionModel: string | null = null;
  let fallbackModels: string[] = [];
  let providerAllowlist: string[] = [];
  let prices: Record<string, ModelPrice> = {};
  const zeroDataRetention = readBoolean(
    "ROBOT_AI_ZERO_DATA_RETENTION",
    true,
    full
  );
  if (aiEnabled) {
    if (gatewayApiKey === null)
      full.add(configCodes.missing("ROBOT_AI_GATEWAY_API_KEY"));
    const modelValue = read("ROBOT_AI_EXTRACTION_MODEL");
    if (modelValue === undefined)
      full.add(configCodes.missing("ROBOT_AI_EXTRACTION_MODEL"));
    else if (!MODEL_ID.test(modelValue))
      full.add(configCodes.invalid("ROBOT_AI_EXTRACTION_MODEL"));
    else extractionModel = modelValue;
    const fallbackValue = read("ROBOT_AI_FALLBACK_MODELS");
    if (fallbackValue !== undefined) {
      const models = fallbackValue.split(",").map(model => model.trim());
      if (models.every(model => MODEL_ID.test(model))) fallbackModels = models;
      else full.add(configCodes.invalid("ROBOT_AI_FALLBACK_MODELS"));
    }
    const allowlistValue = read("ROBOT_AI_PROVIDER_ALLOWLIST");
    if (allowlistValue === undefined)
      full.add(configCodes.missing("ROBOT_AI_PROVIDER_ALLOWLIST"));
    else {
      const providers = allowlistValue.split(",").map(slug => slug.trim());
      if (providers.every(slug => PROVIDER_SLUG.test(slug)))
        providerAllowlist = providers;
      else full.add(configCodes.invalid("ROBOT_AI_PROVIDER_ALLOWLIST"));
    }
    const pricesValue = read("ROBOT_AI_PRICES");
    if (pricesValue === undefined)
      full.add(configCodes.missing("ROBOT_AI_PRICES"));
    else {
      const parsed = parsePrices(pricesValue);
      if (parsed === null) full.add(configCodes.invalid("ROBOT_AI_PRICES"));
      else {
        prices = parsed;
        const configured = [
          ...(extractionModel ? [extractionModel] : []),
          ...fallbackModels,
        ];
        if (configured.some(model => !Object.hasOwn(prices, model)))
          full.add(configCodes.unpricedModel);
      }
    }
  }

  const config: RobotConfig = {
    context,
    environment,
    databaseUrl,
    exclusionPepper,
    handoffPrivateKey,
    cronSecret,
    emergencyStopToken,
    urgentAlertUrl,
    adminBaseUrl,
    probes,
    sequencer: {
      adapter,
      apiKey: sequencerApiKey,
      webhookSecret: sequencerWebhookSecret,
    },
    reader: { enabled: readerEnabled, userAgent, readPdf, collectionWindow },
    ai: {
      enabled: aiEnabled,
      gatewayApiKey,
      extractionModel,
      fallbackModels,
      providerAllowlist,
      prices,
      zeroDataRetention,
    },
  };
  return {
    core: { ok: core.size === 0, codes: [...core] },
    full: { ok: full.size === 0, codes: [...full] },
    warnings: [...warnings],
    config,
  };
}
