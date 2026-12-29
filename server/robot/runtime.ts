import {
  isWithinCollectionWindow,
  readRobotConfig,
  type ReadRobotConfigOptions,
  type RobotConfigReport,
  type RobotContext,
  type RobotEnv,
  type RobotPass,
} from "./config";
import {
  JOB_TYPES,
  ROBOT_CORE_SCHEMA_VERSION,
  ROBOT_SCHEMA_VERSION,
} from "../../shared/prospection/constants";
import { logError } from "../_core/logError";
import { dispatchUrgentAlerts, raiseAlert } from "./db/alerts";
import type { RobotDb, RobotDbFactory } from "./db/client";
import { readGuard, triggerStop } from "./db/guard";
import { verifyPepperCheck } from "./db/pepperCheck";
import { recoverStaleJobs } from "./db/queue";
import { checkRobotRole } from "./db/roleCheck";
import { computeStatus, writeDailyMark, writeHeartbeat } from "./db/status";
import {
  alertStaleInbox,
  drainSuppressionInbox,
  forwardFromInbox,
  processRightsLookups,
} from "./exclusion";
import {
  IMPORT_JOB_TYPE,
  recoverStaleImports,
  refuseFilesOfQuarantinedImports,
  runDataImports,
  runOppositionImports,
} from "./imports";
import { runComplianceChecks } from "./compliance";
import {
  alertContactsNearDeadline,
  cleanupJobs,
  eraseUninformedContacts,
  expireAiReservations,
  outdateFacts,
  purgeExpiredContacts,
  purgePages,
} from "./retention";
import { createSequencer } from "./sequencer";
import { propagateStop } from "./sequencer/pause";
import { pollSequencerEvents } from "./sequencer/poll";
import type { SequencerPort } from "./sequencer/port";
import { pushApprovedMessages, recoverQueuedMessages } from "./sequencer/push";
import {
  RECONCILE_DAILY_BUDGET_MS,
  reconcileWithSequencer,
  runRequestedReconciliation,
} from "./sequencer/reconcile";
import { checkSilence, type SilenceOutcome } from "./sequencer/silence";
import { gatewayModels, type AiModelFactory } from "./ai/gateway";
import { EXTRACT_ESTABLISHMENT_MIN_MS, runExtraction } from "./extract";
import { runSiteReading } from "./reader";
import { createUrgentChannel, type UrgentChannel } from "./urgentChannel";
import type { PdfReader } from "./web/pdf";
import { createSafeFetch, type SafeFetch } from "./web/safeFetch";

/**
 * The robot's gates and passes (design § 3.4, § 4.4).
 *
 * The gates are evaluated once per instance and again every 10 minutes.
 * A fresh core refusal sends one urgent alert `configuration_refused`
 * (codes only), which the urgent channel itself holds to one per hour.
 *
 * With a database (the `database` option: the deployed handlers give
 * createRobotDb), the core gate also holds the database checks of § 4.3:
 * the login's role (least privilege, recognised by is_robot_role), the core
 * schema version, and the pepper check (written once, then compared; a
 * mismatch also stops the robot and raises `pepper_mismatch`). A schema
 * older than ROBOT_SCHEMA_VERSION refuses only the full gate. Without the
 * option (the configuration tests, `pnpm robot:dev`), every pass returns
 * `skipped` with `database_not_installed`, as before the database existed.
 *
 * A refusal that only comes from a database that did not answer (codes of
 * TRANSIENT_CORE_CODES) is evaluated again after GATE_RETRY_MS, not 10
 * minutes: a short outage must not hold the oppositions for that long.
 */
export const GATE_REFRESH_MS = 10 * 60_000;
export const GATE_RETRY_MS = 60_000;

/** Core codes of a database that did not answer, not of a wrong configuration or role. */
export const TRANSIENT_CORE_CODES: readonly string[] = [
  "database_unreachable",
  "role_check_failed:unreadable",
  "schema_unreadable",
  "pepper_check_unreadable",
];

function isTransientRefusal(state: GateState): boolean {
  return (
    !state.core.ok &&
    state.core.codes.every(code => TRANSIENT_CORE_CODES.includes(code))
  );
}

/** The time a pass may use, under its function's maxDuration (deploy/robot/vercel.json), keeping room for the probe's ping. */
export const PASS_BUDGET_MS: Readonly<Record<RobotPass, number>> = {
  tick: 50_000,
  work: 280_000,
  daily: 280_000,
};

export type GateState = RobotConfigReport & {
  evaluatedAt: number;
  /** The robot's database, once the core gate (database checks included) passed. */
  db: RobotDb | null;
};

export type PassSkipReason =
  | "database_not_installed"
  | "configuration_incomplete"
  | "outside_collection_window"
  | "general_stop";

/** Each step's outcome, as a code (`ok`, `failed`, `sent:1,waiting:0`…). */
export type PassSteps = Record<string, string>;

export type PassResult =
  | {
      pass: RobotPass;
      outcome: "skipped";
      reason: PassSkipReason;
      /** Whether the gated steps (push, collection, extraction) may run. */
      gatedWork: boolean;
    }
  | {
      pass: RobotPass;
      outcome: "done";
      steps: PassSteps;
      gatedWork: boolean;
    };

export type PassRunner = (state: GateState) => Promise<PassResult>;

/**
 * The steps whose failure leaves people without the protection the robot
 * owes them. A done pass where one of them failed answers 500 and pings its
 * probe's /fail (vercel/handlers.ts), at once, instead of a green probe
 * until the site's daily summary sees it:
 *  - tick: the heartbeat (the site's only sign that the robot runs), the
 *    sealed inbox (oppositions handed off by the site), the rights lookups,
 *    the opposition imports (recovery of a stuck file, then processing),
 *    the forwarding of oppositions to the sequencer, and the dispatch of
 *    urgent alerts;
 *  - daily: the day-28 erasure, the contacts past their retention, the page
 *    texts past theirs, the cleanup (texts of quarantined import files,
 *    rights lookups processed more than 30 days ago), the daily mark and
 *    the status the site's daily summary reads;
 *  - work: none. It only collects (data imports, page reading, extraction),
 *    under the full gate, with the stop lifted and in the collection window:
 *    a failed step collects less, never at a person's expense. Its probe
 *    says that the pass runs.
 * Left out on purpose: the steps that wait on the sequencer (poll,
 * reconciliation, queued messages, silence, push, pause), whose outage is
 * not the robot's and raises its own alerts (a pause that fails: urgent
 * general_stop); the inbox staleness alert, a warning behind the inbox; the
 * rest of the daily housekeeping. A row refused inside a step (`failed:2`
 * in its outcome) does not fail the step: each has its own alert or
 * counter (inbox_stale, opposition_forward_failed, day28_incomplete,
 * kept_past_retention).
 */
export const CRITICAL_STEPS: Readonly<Record<RobotPass, readonly string[]>> = {
  tick: [
    "heartbeat",
    "inbox",
    "rights",
    "staleImports",
    "imports",
    "forward",
    "urgentAlerts",
  ],
  work: [],
  daily: [
    "day28",
    "purgeContacts",
    "purgePages",
    "cleanup",
    "dailyMark",
    "status",
  ],
};

/** A step that did not do its work: it threw, or found no status row to write (heartbeat, daily mark). */
const FAILED_STEP_OUTCOMES: readonly string[] = [
  "failed",
  "status_row_missing",
];

/** The critical steps (CRITICAL_STEPS) that failed in a pass, in their order; none for a skipped pass. */
export function failedCriticalSteps(result: PassResult): string[] {
  if (result.outcome !== "done") return [];
  const { steps } = result;
  return CRITICAL_STEPS[result.pass].filter(
    name =>
      Object.hasOwn(steps, name) && FAILED_STEP_OUTCOMES.includes(steps[name])
  );
}

/** Runs one step; a failure is logged and recorded, and the next steps still run. */
async function step(
  steps: PassSteps,
  name: string,
  run: () => Promise<string>
): Promise<void> {
  try {
    steps[name] = await run();
  } catch (error) {
    logError(`[Robot] step ${name} failed`, error);
    steps[name] = "failed";
  }
}

export type TickDeps = {
  channel: () => UrgentChannel;
  /** The adapter of ROBOT_SEQUENCER (null: a value the configuration refused). */
  sequencer: SequencerPort | null;
  now: () => number;
};

/** The tick's own budget (design § 3.4), under the function's 60 s limit. */
export const TICK_BUDGET_MS = 50_000;
/** What the tick keeps, after the owner's reconciliation, for the steps that follow it. */
const TICK_TAIL_MS = 5_000;

/**
 * Every minute. The ungated steps (U) need only the core gate: never the
 * stop, the caps, a country rule nor a full-gate variable (decision 21),
 * and none reads the stop (readGuard) or reserves AI spend. This version
 * runs the opposition lane of § 3.4: heartbeat, sealed inbox, opposition
 * imports (with their own stale-job recovery, never quarantined, within
 * IMPORT_TICK_BUDGET_MS), forwarding, sequencer poll, the reconciliation
 * the owner requested (in what remains of TICK_BUDGET_MS, at most
 * RECONCILE_TICK_BUDGET_MS; with too little left it waits for the next
 * tick), recovery of messages left queued, the per-message silence rule,
 * stop propagation, urgent alerts and the inbox staleness alert. The one
 * gated step is the push of approved messages (design § 6.2): full gate
 * only, and the push itself reads the stop and the daily push cap.
 */
export async function runTick(
  state: GateState,
  deps: TickDeps = {
    channel: () => createUrgentChannel({ url: null }),
    sequencer: null,
    now: Date.now,
  }
): Promise<PassResult> {
  if (!state.db)
    return {
      pass: "tick",
      outcome: "skipped",
      reason: "database_not_installed",
      gatedWork: state.full.ok,
    };
  const db = state.db;
  const { exclusionPepper: pepper, handoffPrivateKey: privateKey } =
    state.config;
  const steps: PassSteps = {};
  const deadline = deps.now() + TICK_BUDGET_MS;
  await step(steps, "heartbeat", async () =>
    (await writeHeartbeat(db)) ? "ok" : "status_row_missing"
  );
  // The core gate holds the pepper and the private key; checked again for the types.
  if (pepper && privateKey) {
    await step(steps, "inbox", async () => {
      const { recorded, unreadable, failed } = await drainSuppressionInbox(db, {
        pepper,
        privateKey,
        now: deps.now,
      });
      return `recorded:${recorded},unreadable:${unreadable},failed:${failed}`;
    });
    // « Droits des personnes » : la liste d'exclusion consultée pour une adresse scellée par le site.
    await step(
      steps,
      "rights",
      async () =>
        `processed:${await processRightsLookups(db, { pepper, privateKey })}`
    );
    // Un import resté « running » (instance coupée) est repris ici, jamais
    // mis en quarantaine, pas dans la passe de travail, que l'arrêt ou une
    // configuration incomplète retient.
    await step(
      steps,
      "staleImports",
      async () => `recovered:${await recoverStaleImports(db, deps.sequencer)}`
    );
    await step(steps, "imports", async () => {
      const result = await runOppositionImports(db, {
        pepper,
        privateKey,
        sequencer: deps.sequencer,
        now: deps.now,
      });
      return `enqueued:${result.enqueued},done:${result.done},refused:${result.refused},pending:${result.pending},failed:${result.failed}`;
    });
    await step(steps, "forward", async () => {
      const { forwarded, failed } = await forwardFromInbox(db, deps.sequencer, {
        privateKey,
        now: deps.now,
      });
      return `forwarded:${forwarded},failed:${failed}`;
    });
    await step(steps, "poll", async () => {
      const outcome = await pollSequencerEvents(db, deps.sequencer, {
        pepper,
        now: deps.now,
      });
      return outcome.polled
        ? `applied:${outcome.applied},duplicates:${outcome.duplicates}`
        : outcome.reason;
    });
    await step(steps, "requestedReconciliation", async () => {
      const result = await runRequestedReconciliation(db, deps.sequencer, {
        pepper,
        now: deps.now,
        budgetMs: deadline - TICK_TAIL_MS - deps.now(),
      });
      if (result === null) return "none";
      return result === "deferred"
        ? "deferred"
        : `${result.outcome}:${result.gaps}`;
    });
    await step(steps, "recoverQueued", async () => {
      const result = await recoverQueuedMessages(db, deps.sequencer, {
        pepper,
        now: deps.now,
      });
      return `pushed:${result.pushed},requeued:${result.requeued},failed:${result.failed},waiting:${result.waiting}`;
    });
    await step(steps, "silence", async () =>
      silenceSummary(
        await checkSilence(db, deps.sequencer, { pepper, now: deps.now })
      )
    );
    // Le seul pas sous la porte complète : la transmission relit l'arrêt et le plafond du jour.
    if (state.full.ok)
      await step(steps, "push", async () => {
        const result = await pushApprovedMessages(db, deps.sequencer, {
          pepper,
          now: deps.now,
        });
        return "skipped" in result
          ? result.skipped
          : `pushed:${result.pushed},cancelled:${result.cancelled},held:${result.held},failed:${result.failed}`;
      });
  }
  await step(steps, "pause", () => propagateStop(db, deps.sequencer));
  await step(steps, "urgentAlerts", async () => {
    const { sent, waiting } = await dispatchUrgentAlerts(db, deps.channel());
    return `sent:${sent},waiting:${waiting}`;
  });
  await step(steps, "inboxStale", async () =>
    String(await alertStaleInbox(db, deps.now))
  );
  return { pass: "tick", outcome: "done", steps, gatedWork: state.full.ok };
}

/** The silence rule's outcome, as a pass step reads. */
function silenceSummary(result: SilenceOutcome): string {
  return result.stopped
    ? "general_stop"
    : `checked:${result.checked},sent:${result.sent},cancelled:${result.cancelled},rescheduled:${result.rescheduled},not_sent:${result.notSent}`;
}

/**
 * What replaces the page reader's network in tests (the fake web of
 * server/robot/testing/fakeWeb.ts), its wait and the PDF reader. Deployed,
 * the reader builds createSafeFetch from ROBOT_USER_AGENT alone.
 */
export type ReaderOverride = {
  fetcher: SafeFetch;
  sleep?: (ms: number) => Promise<void>;
  pdfReader?: PdfReader;
};

const realSleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms));

/** Every 10 minutes: collection and extraction, full gate and collection window only. */
export async function runWork(
  state: GateState,
  now: () => number = Date.now,
  deps: { reader?: ReaderOverride; aiModel?: AiModelFactory } = {}
): Promise<PassResult> {
  const startedAt = now();
  if (!state.full.ok)
    return {
      pass: "work",
      outcome: "skipped",
      reason: "configuration_incomplete",
      gatedWork: false,
    };
  if (
    !isWithinCollectionWindow(
      state.config.reader.collectionWindow,
      new Date(now())
    )
  )
    return {
      pass: "work",
      outcome: "skipped",
      reason: "outside_collection_window",
      gatedWork: true,
    };
  if (!state.db)
    return {
      pass: "work",
      outcome: "skipped",
      reason: "database_not_installed",
      gatedWork: true,
    };
  const db = state.db;
  // Unreadable settings count as a stop (readGuard fails closed).
  if ((await readGuard(db)).stopped)
    return {
      pass: "work",
      outcome: "skipped",
      reason: "general_stop",
      gatedWork: true,
    };
  const steps: PassSteps = {};
  // Les imports d'oppositions ont leur propre reprise, au tick, sans quarantaine.
  await step(steps, "staleJobs", async () => {
    const { retried, quarantined } = await recoverStaleJobs(
      db,
      JOB_TYPES.filter(type => type !== IMPORT_JOB_TYPE)
    );
    return `retried:${retried},quarantined:${quarantined}`;
  });
  // Établissements et contacts : seulement ici (porte complète, arrêt levé, fenêtre de collecte).
  const pepper = state.config.exclusionPepper;
  if (pepper)
    await step(steps, "dataImports", async () => {
      const result = await runDataImports(db, { pepper, now });
      return `enqueued:${result.enqueued},done:${result.done},refused:${result.refused},pending:${result.pending},failed:${result.failed}${result.stopped ? ",stopped" : ""}`;
    });
  // L'IA allumée, la lecture laisse à l'extraction le temps d'un établissement : un arriéré de pages ne la prive pas de passe.
  const ai = state.config.ai;
  const aiOn = Boolean(
    ai.enabled && ai.extractionModel && (deps.aiModel ?? ai.gatewayApiKey)
  );
  // Le lecteur de pages : éteint tant que le propriétaire n'a pas fixé l'agent (ROBOT_USER_AGENT).
  await step(steps, "readSite", async () => {
    const { enabled, userAgent, readPdf } = state.config.reader;
    if (!enabled || !userAgent) return "reader_off";
    const result = await runSiteReading(db, {
      fetcher: deps.reader?.fetcher ?? createSafeFetch({ userAgent }),
      readPdf,
      pdfReader: deps.reader?.pdfReader,
      now,
      sleep: deps.reader?.sleep ?? realSleep,
      deadline:
        startedAt +
        PASS_BUDGET_MS.work -
        (aiOn ? EXTRACT_ESTABLISHMENT_MIN_MS : 0),
    });
    return `enqueued:${result.enqueued},read:${result.read},blocked:${result.blocked},unreachable:${result.unreachable},skipped:${result.skipped},failed:${result.failed},pages:${result.pages}${result.stopped ? ",stopped" : ""}`;
  });
  // L'extraction : éteinte tant que le propriétaire n'a pas allumé l'IA (ROBOT_AI_ENABLED, avec
  // modèles, fournisseurs, prix et clé : la porte complète les exige) ; ses plafonds, à 0 par
  // défaut, refusent alors toute réservation, donc tout appel.
  await step(steps, "extract", async () => {
    if (!ai.enabled || !ai.extractionModel) return "ai_off";
    const model =
      deps.aiModel ??
      (ai.gatewayApiKey ? gatewayModels(ai.gatewayApiKey) : null);
    if (!model) return "ai_off";
    const result = await runExtraction(db, {
      ai,
      model,
      now,
      deadline: startedAt + PASS_BUDGET_MS.work,
    });
    return `enqueued:${result.enqueued},extracted:${result.extracted},insufficient:${result.insufficient},refused:${result.refused},skipped:${result.skipped},failed:${result.failed}${result.stopped ? ",stopped" : ""}`;
  });
  return { pass: "work", outcome: "done", steps, gatedWork: true };
}

/**
 * Once a day: core gate only, never held by the stop (design § 3.4): day-28
 * erasure, expired contacts, page texts, AI reservations left open, cleanup
 * (finished jobs, processed rights lookups), the near-deadline alert, the
 * reconciliation with the sequencer, the messages the silence rule already
 * reported (asked once a day), the compliance counters, facts older
 * than 12 months marked outdated, the daily mark, and last the precomputed
 * status the site's daily summary reads.
 */
export async function runDaily(
  state: GateState,
  now: () => number = Date.now,
  sequencer: SequencerPort | null = null
): Promise<PassResult> {
  if (!state.db)
    return {
      pass: "daily",
      outcome: "skipped",
      reason: "database_not_installed",
      gatedWork: state.full.ok,
    };
  const db = state.db;
  const steps: PassSteps = {};
  await step(steps, "day28", async () => {
    const result = await eraseUninformedContacts(db, { now });
    return `erased:${result.erased},skipped_pushed:${result.skippedPushed},failed:${result.failed},control:${result.controlResult}`;
  });
  await step(steps, "purgeContacts", async () => {
    const result = await purgeExpiredContacts(db, { now });
    return `erased:${result.erased},failed:${result.failed},complete:${result.complete}`;
  });
  await step(steps, "purgePages", async () => `purged:${await purgePages(db)}`);
  await step(steps, "expireAiReservations", async () =>
    String(await expireAiReservations(db))
  );
  await step(steps, "cleanup", async () => {
    const { jobs, rightsLookups } = await cleanupJobs(db);
    const files = await refuseFilesOfQuarantinedImports(db);
    return `jobs:${jobs},rights_lookups:${rightsLookups},quarantined_files:${files}`;
  });
  await step(
    steps,
    "nearDeadline",
    async () => `contacts:${await alertContactsNearDeadline(db, now)}`
  );
  const pepper = state.config.exclusionPepper;
  if (pepper)
    await step(steps, "reconcile", async () => {
      const result = await reconcileWithSequencer(db, sequencer, {
        trigger: "daily",
        pepper,
        now,
        budgetMs: RECONCILE_DAILY_BUDGET_MS,
      });
      return `${result.outcome}:gaps:${result.gaps},acknowledged:${result.acknowledged}`;
    });
  // Les messages déjà signalés par la règle de silence : demandés une fois par jour.
  if (pepper)
    await step(steps, "silenceReported", async () =>
      silenceSummary(
        await checkSilence(db, sequencer, { pepper, now, reported: true })
      )
    );
  await step(steps, "compliance", async () => {
    const counts = await runComplianceChecks(db);
    return Object.entries(counts)
      .map(([name, count]) => `${name}:${count}`)
      .join(",");
  });
  await step(
    steps,
    "outdateFacts",
    async () => `outdated:${await outdateFacts(db)}`
  );
  await step(steps, "dailyMark", async () =>
    (await writeDailyMark(db)) ? "ok" : "status_row_missing"
  );
  await step(
    steps,
    "status",
    async () => `findings:${(await computeStatus(db)).length}`
  );
  return { pass: "daily", outcome: "done", steps, gatedWork: state.full.ok };
}

/** The database checks of the core gate (§ 4.3); codes only. */
export async function databaseGate(
  db: RobotDb,
  exclusionPepper: Buffer
): Promise<{ core: string[]; full: string[]; warnings: string[] }> {
  const role = await checkRobotRole(db);
  if (!role.ok) {
    // Best effort: an over-privileged login can still record it. A check the
    // database could not answer is no finding about the role: no alert.
    const findings = role.codes.filter(
      code => !TRANSIENT_CORE_CODES.includes(code)
    );
    if (findings.length > 0)
      await raiseAlert(db, {
        kind: "role_check_failed",
        dedupeKey: "role_check_failed",
        details: { codes: findings.join(",") },
      }).catch(() => undefined);
    return { core: role.codes, full: [], warnings: role.warnings };
  }
  const guard = await readGuard(db);
  if (guard.schemaVersion === null)
    return { core: ["schema_unreadable"], full: [], warnings: role.warnings };
  if (guard.schemaVersion < ROBOT_CORE_SCHEMA_VERSION)
    return {
      core: ["schema_version_too_old"],
      full: [],
      warnings: role.warnings,
    };
  const full =
    guard.schemaVersion < ROBOT_SCHEMA_VERSION
      ? ["schema_version_too_old"]
      : [];
  const pepper = await verifyPepperCheck(db, exclusionPepper);
  if (pepper === "mismatch") {
    await triggerStop(db, {
      actorKind: "system",
      actorRef: "robot:pepper_check",
      reason: "pepper_mismatch",
    }).catch(() => undefined);
    await raiseAlert(db, {
      kind: "pepper_mismatch",
      dedupeKey: "pepper_mismatch",
    }).catch(() => undefined);
    return { core: ["pepper_mismatch"], full, warnings: role.warnings };
  }
  if (pepper === "unreadable")
    return { core: ["pepper_check_unreadable"], full, warnings: role.warnings };
  return { core: [], full, warnings: role.warnings };
}

export type RobotRuntimeOptions = ReadRobotConfigOptions & {
  env: RobotEnv;
  context: RobotContext;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Replaces the channel built from ROBOT_URGENT_ALERT_URL (memory channel of `pnpm robot:dev`, tests). */
  urgentChannel?: UrgentChannel;
  /** Opens the robot's database (createRobotDb when deployed); absent, the passes skip. */
  database?: RobotDbFactory;
  /** Replaces the adapter of ROBOT_SEQUENCER (tests: a fake with its webhook secret). */
  sequencer?: SequencerPort;
  /** Replaces the page reader's network (tests: the fake web); never set when deployed. */
  reader?: ReaderOverride;
  /** Replaces the AI gateway's models (tests: a mock model); never set when deployed. */
  aiModel?: AiModelFactory;
};

export type RobotRuntime = {
  gates(): Promise<GateState>;
  runPass(pass: RobotPass, state: GateState): Promise<PassResult>;
  /** The sequencer adapter of these gates: the same instance from one pass to the next. */
  sequencer(state: GateState): SequencerPort | null;
};

export function createRobotRuntime(options: RobotRuntimeOptions): RobotRuntime {
  const now = options.now ?? Date.now;
  let current: {
    state: Promise<GateState>;
    startedAt: number;
    refreshMs: number;
  } | null = null;
  let channel: UrgentChannel | null = options.urgentChannel ?? null;
  let adapter: { name: string | null; port: SequencerPort | null } | null =
    null;
  const sequencer = (state: GateState): SequencerPort | null => {
    if (options.sequencer) return options.sequencer;
    const name = state.config.sequencer.adapter;
    if (adapter?.name !== name)
      adapter = {
        name,
        port: createSequencer(state.config.sequencer, { now }),
      };
    return adapter.port;
  };

  const urgentChannel = (report: RobotConfigReport) =>
    (channel ??= createUrgentChannel({
      url: report.config.urgentAlertUrl,
      adminBaseUrl: report.config.adminBaseUrl,
      fetchImpl: options.fetchImpl,
      now,
    }));

  const evaluate = async (): Promise<GateState> => {
    const report = readRobotConfig(options.env, options.context, {
      handoffPublicKey: options.handoffPublicKey,
    });
    let state: GateState = { ...report, evaluatedAt: now(), db: null };
    const { databaseUrl, exclusionPepper } = state.config;
    if (state.core.ok && options.database && databaseUrl && exclusionPepper) {
      let db: RobotDb | null = null;
      try {
        db = options.database(databaseUrl);
      } catch (error) {
        logError("[Robot] database client refused", error);
      }
      const checks = db
        ? await databaseGate(db, exclusionPepper)
        : { core: ["database_unreachable"], full: [], warnings: [] };
      const core = [...state.core.codes, ...checks.core];
      const full = [...state.full.codes, ...checks.full];
      state = {
        ...state,
        core: { ok: core.length === 0, codes: core },
        full: { ok: full.length === 0, codes: full },
        warnings: [...state.warnings, ...checks.warnings],
        db: core.length === 0 ? db : null,
      };
    }
    if (!state.core.ok) {
      console.error(`[Robot] refused to start: ${state.core.codes.join(", ")}`);
      await urgentChannel(state).send({
        kind: "configuration_refused",
        reference: state.core.codes.join(","),
      });
    }
    return state;
  };

  return {
    gates() {
      // Concurrent requests share one evaluation.
      if (!current || now() - current.startedAt >= current.refreshMs) {
        const entry = {
          state: evaluate(),
          startedAt: now(),
          refreshMs: GATE_REFRESH_MS,
        };
        void entry.state.then(
          state => {
            if (isTransientRefusal(state)) entry.refreshMs = GATE_RETRY_MS;
          },
          () => undefined
        );
        current = entry;
      }
      return current.state;
    },
    sequencer,
    runPass(pass, state) {
      switch (pass) {
        case "tick":
          return runTick(state, {
            channel: () => urgentChannel(state),
            sequencer: sequencer(state),
            now,
          });
        case "work":
          return runWork(state, now, {
            reader: options.reader,
            aiModel: options.aiModel,
          });
        case "daily":
          return runDaily(state, now, sequencer(state));
      }
    },
  };
}
