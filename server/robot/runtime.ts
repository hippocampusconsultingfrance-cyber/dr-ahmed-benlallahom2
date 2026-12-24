import {
  isWithinCollectionWindow,
  readRobotConfig,
  type ReadRobotConfigOptions,
  type RobotConfigReport,
  type RobotContext,
  type RobotEnv,
  type RobotPass,
} from "./config";
import { createUrgentChannel, type UrgentChannel } from "./urgentChannel";

/**
 * The robot's gates and passes (design § 3.4, § 4.4).
 *
 * The gates are evaluated once per instance and again every 10 minutes.
 * A fresh core refusal sends one urgent alert `configuration_refused`
 * (codes only), which the urgent channel itself holds to one per hour.
 * In this version the gates are those of the configuration alone: the
 * database checks (role, schema version, pepper check) come with the
 * database, and until then every pass returns `skipped`.
 */
export const GATE_REFRESH_MS = 10 * 60_000;

/** The time a pass may use, under its function's maxDuration (deploy/robot/vercel.json), keeping room for the probe's ping. */
export const PASS_BUDGET_MS: Readonly<Record<RobotPass, number>> = {
  tick: 50_000,
  work: 280_000,
  daily: 280_000,
};

export type GateState = RobotConfigReport & { evaluatedAt: number };

export type PassSkipReason =
  | "database_not_installed"
  | "configuration_incomplete"
  | "outside_collection_window";

export type PassResult = {
  pass: RobotPass;
  outcome: "skipped";
  reason: PassSkipReason;
  /** Whether the gated steps (push, collection, extraction) may run once the database exists. */
  gatedWork: boolean;
};

export type PassRunner = (state: GateState) => Promise<PassResult>;

/** Every minute. The ungated steps need only the core gate; the gated ones also the full gate (and, later, the stop off). */
export async function runTick(state: GateState): Promise<PassResult> {
  return {
    pass: "tick",
    outcome: "skipped",
    reason: "database_not_installed",
    gatedWork: state.full.ok,
  };
}

/** Every 10 minutes: collection and extraction, full gate and collection window only. */
export async function runWork(
  state: GateState,
  now: () => number = Date.now
): Promise<PassResult> {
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
  return {
    pass: "work",
    outcome: "skipped",
    reason: "database_not_installed",
    gatedWork: true,
  };
}

/** Once a day: reconciliation, erasures and purges, core gate only, never held by the stop. */
export async function runDaily(state: GateState): Promise<PassResult> {
  return {
    pass: "daily",
    outcome: "skipped",
    reason: "database_not_installed",
    gatedWork: state.full.ok,
  };
}

export type RobotRuntimeOptions = ReadRobotConfigOptions & {
  env: RobotEnv;
  context: RobotContext;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Replaces the channel built from ROBOT_URGENT_ALERT_URL (memory channel of `pnpm robot:dev`, tests). */
  urgentChannel?: UrgentChannel;
};

export type RobotRuntime = {
  gates(): Promise<GateState>;
  runPass(pass: RobotPass, state: GateState): Promise<PassResult>;
};

export function createRobotRuntime(options: RobotRuntimeOptions): RobotRuntime {
  const now = options.now ?? Date.now;
  let current: { state: Promise<GateState>; startedAt: number } | null = null;
  let channel: UrgentChannel | null = options.urgentChannel ?? null;

  const evaluate = async (): Promise<GateState> => {
    const report = readRobotConfig(options.env, options.context, {
      handoffPublicKey: options.handoffPublicKey,
    });
    const state: GateState = { ...report, evaluatedAt: now() };
    if (!state.core.ok) {
      console.error(`[Robot] refused to start: ${state.core.codes.join(", ")}`);
      channel ??= createUrgentChannel({
        url: state.config.urgentAlertUrl,
        adminBaseUrl: state.config.adminBaseUrl,
        fetchImpl: options.fetchImpl,
        now,
      });
      await channel.send({
        kind: "configuration_refused",
        reference: state.core.codes.join(","),
      });
    }
    return state;
  };

  return {
    gates() {
      // Concurrent requests share one evaluation.
      if (!current || now() - current.startedAt >= GATE_REFRESH_MS)
        current = { state: evaluate(), startedAt: now() };
      return current.state;
    },
    runPass(pass, state) {
      switch (pass) {
        case "tick":
          return runTick(state);
        case "work":
          return runWork(state, now);
        case "daily":
          return runDaily(state);
      }
    },
  };
}
