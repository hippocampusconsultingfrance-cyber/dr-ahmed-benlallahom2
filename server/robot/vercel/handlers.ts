import { isAuthorizedVercelCronRequest } from "../../_core/cronAuth";
import { logError } from "../../_core/logError";
import {
  runMonitoredScheduledJob,
  scheduledJobMonitorVariable,
} from "../../_core/scheduledJobMonitor";
import { runWithProcessingDeadline } from "../../processingDeadline";
import type { RobotContext, RobotEnv, RobotPass } from "../config";
import { createRobotDb, type RobotDbFactory } from "../db/client";
import {
  createRobotRuntime,
  PASS_BUDGET_MS,
  type GateState,
  type PassRunner,
  type RobotRuntime,
} from "../runtime";
import type { UrgentChannel } from "../urgentChannel";

/**
 * Entry of the robot's bundle (`pnpm build:robot`, dist/robot/handlers.mjs),
 * re-exported by the one-line functions of deploy/robot/api (design § 3.3).
 * Web-standard handlers: a Request in, a Response out.
 *
 * Every route reads the gates first (memoised per instance). Then:
 *  - tick, work, daily: `Authorization: Bearer <CRON_SECRET>` of the robot's
 *    project (403 without it), then 503 `robot_refused_to_start` with the
 *    codes on a core refusal; then the pass, under its deadline, followed by
 *    the ping of its probe (ROBOT_PROBE_URL_<PASS>, or that URL + /fail);
 *  - health: public status (ok, degraded, refused), the codes only with the
 *    cron secret; 503 on a core refusal;
 *  - stop: `Authorization: Bearer <ROBOT_EMERGENCY_STOP_TOKEN>`, compared
 *    in constant time; it will set the stop in the database, never lift it;
 *  - sequencer webhook: 404 while no adapter verifies webhooks.
 * Answers never hold a value of the configuration, only codes.
 */

export type RobotHandler = (request: Request) => Promise<Response>;

export type RobotHandlers = {
  tickGET: RobotHandler;
  workGET: RobotHandler;
  dailyGET: RobotHandler;
  healthGET: RobotHandler;
  webhookPOST: RobotHandler;
  stopPOST: RobotHandler;
};

export type RobotHandlersOptions = {
  env: RobotEnv;
  context: RobotContext;
  now?: () => number;
  fetchImpl?: typeof fetch;
  handoffPublicKey?: string | null;
  urgentChannel?: UrgentChannel;
  /** Opens the robot's database: createRobotDb when deployed; absent (tests), passes skip. */
  database?: RobotDbFactory;
  /** Replaces a pass (tests). */
  passes?: Partial<Record<RobotPass, PassRunner>>;
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function authorization(request: Request): string | undefined {
  return request.headers.get("authorization") ?? undefined;
}

/**
 * The same constant-time Bearer comparison as the site's cron routes
 * (server/_core/cronAuth.ts): both sides hashed to a fixed length, then
 * timingSafeEqual; refused when the secret is not configured.
 *
 * A secret the configuration refused (null) never reaches that function:
 * its parameter defaults to process.env.CRON_SECRET, which would let the
 * robot's cron secret open the stop route, or a cron secret refused as too
 * short open the passes and the health codes.
 */
const bearerMatches = (request: Request, secret: string | null) =>
  secret !== null &&
  isAuthorizedVercelCronRequest(authorization(request), secret);

export function createRobotHandlers(
  options: RobotHandlersOptions
): RobotHandlers {
  const now = options.now ?? Date.now;
  const runtime: RobotRuntime = createRobotRuntime({
    env: options.env,
    context: options.context,
    now,
    fetchImpl: options.fetchImpl,
    handoffPublicKey: options.handoffPublicKey,
    urgentChannel: options.urgentChannel,
    database: options.database,
  });

  const refused = (state: GateState) =>
    json(503, { error: "robot_refused_to_start", codes: state.core.codes });

  const passRoute =
    (pass: RobotPass): RobotHandler =>
    async request => {
      const state = await runtime.gates();
      if (!bearerMatches(request, state.config.cronSecret))
        return json(403, { error: "cron-only" });
      if (!state.core.ok) return refused(state);
      const path = `/api/${pass}`;
      const run =
        options.passes?.[pass] ?? (() => runtime.runPass(pass, state));
      try {
        const result = await runWithProcessingDeadline(
          now() + PASS_BUDGET_MS[pass],
          () =>
            runMonitoredScheduledJob(path, () => run(state), {
              environment: {
                [scheduledJobMonitorVariable(path)]:
                  state.config.probes[pass] ?? undefined,
              },
              fetchImpl: options.fetchImpl,
            }),
          now
        );
        return json(200, { ...result, fullCodes: state.full.codes });
      } catch (error) {
        logError(`[Robot] ${pass} pass failed`, error);
        return json(500, { error: "robot_pass_failed", pass });
      }
    };

  return {
    tickGET: passRoute("tick"),
    workGET: passRoute("work"),
    dailyGET: passRoute("daily"),

    async healthGET(request) {
      const state = await runtime.gates();
      const status = !state.core.ok
        ? "refused"
        : !state.full.ok
          ? "degraded"
          : "ok";
      const report = { status, timestamp: new Date(now()).toISOString() };
      return json(
        status === "refused" ? 503 : 200,
        bearerMatches(request, state.config.cronSecret)
          ? {
              ...report,
              core: state.core.codes,
              full: state.full.codes,
              warnings: state.warnings,
            }
          : report
      );
    },

    // No adapter of this version receives webhooks (the fake one never does
    // over HTTP): nothing to verify, so nothing is accepted.
    async webhookPOST() {
      return json(404, { error: "not_found" });
    },

    async stopPOST(request) {
      const state = await runtime.gates();
      if (!bearerMatches(request, state.config.emergencyStopToken))
        return json(403, { error: "forbidden" });
      if (!state.core.ok) return refused(state);
      // The stop lives in the database, which this version does not reach
      // yet: say so rather than answer a stop that was not recorded.
      return json(503, {
        error: "emergency_stop_unavailable",
        reason: "database_not_installed",
      });
    },
  };
}

/** The deployed handlers: process.env is read at the first request, never at import. */
let deployed: RobotHandlers | null = null;
const handlers = () =>
  (deployed ??= createRobotHandlers({
    env: process.env,
    context: "vercel",
    database: createRobotDb,
  }));

export const tickGET: RobotHandler = request => handlers().tickGET(request);
export const workGET: RobotHandler = request => handlers().workGET(request);
export const dailyGET: RobotHandler = request => handlers().dailyGET(request);
export const healthGET: RobotHandler = request => handlers().healthGET(request);
export const webhookPOST: RobotHandler = request =>
  handlers().webhookPOST(request);
export const stopPOST: RobotHandler = request => handlers().stopPOST(request);
