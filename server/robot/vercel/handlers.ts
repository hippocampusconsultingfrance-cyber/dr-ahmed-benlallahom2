import { isAuthorizedVercelCronRequest } from "../../_core/cronAuth";
import { logError } from "../../_core/logError";
import {
  runMonitoredScheduledJob,
  scheduledJobMonitorVariable,
} from "../../_core/scheduledJobMonitor";
import { runWithProcessingDeadline } from "../../processingDeadline";
import type { RobotContext, RobotEnv, RobotPass } from "../config";
import { createRobotDb, type RobotDbFactory } from "../db/client";
import { triggerStop } from "../db/guard";
import { applySequencerEvents } from "../sequencer/events";
import { propagateStop } from "../sequencer/pause";
import {
  SEQUENCER_WEBHOOK_MAX_BYTES as WEBHOOK_MAX_BYTES,
  type SequencerPort,
} from "../sequencer/port";
import {
  createRobotRuntime,
  failedCriticalSteps,
  PASS_BUDGET_MS,
  type GateState,
  type PassResult,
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
 *    the ping of its probe (ROBOT_PROBE_URL_<PASS>): that URL after a pass
 *    that did its work (200), that URL + /fail after a pass that threw
 *    (500 `robot_pass_failed`) or whose critical step failed (500
 *    `robot_critical_steps_failed` with those steps, CRITICAL_STEPS);
 *  - health: public status (ok, degraded, refused), the codes only with the
 *    cron secret; 503 on a core refusal;
 *  - stop: `Authorization: Bearer <ROBOT_EMERGENCY_STOP_TOKEN>`, compared
 *    in constant time; it sets the stop in the database (trigger_stop) and
 *    pauses the sequencer at once, never lifts it;
 *  - sequencer webhook: 404 when the adapter verifies no webhook; 401 for a
 *    bad or stale signature; then the core gate; each event applied once
 *    (a duplicate has no effect); 503 when the database does not answer, so
 *    that the sequencer delivers again.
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
  /** Replaces the adapter of ROBOT_SEQUENCER (tests: a fake with its webhook secret). */
  sequencer?: SequencerPort;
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

/**
 * What a pass answers, and reports to its probe through httpStatus
 * (scheduledJobOutcome): 500 when one of its critical steps failed, which
 * pings the probe's /fail, 200 otherwise.
 */
function passReport(result: PassResult): {
  httpStatus: number;
  body: Record<string, unknown>;
} {
  const failed = failedCriticalSteps(result);
  if (failed.length === 0) return { httpStatus: 200, body: result };
  console.error(
    `[Robot] ${result.pass} pass: critical steps failed (${failed.join(", ")})`
  );
  return {
    httpStatus: 500,
    body: {
      error: "robot_critical_steps_failed",
      failedCriticalSteps: failed,
      ...result,
    },
  };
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
    sequencer: options.sequencer,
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
        const report = await runWithProcessingDeadline(
          now() + PASS_BUDGET_MS[pass],
          () =>
            runMonitoredScheduledJob(
              path,
              async () => passReport(await run(state)),
              {
                environment: {
                  [scheduledJobMonitorVariable(path)]:
                    state.config.probes[pass] ?? undefined,
                },
                fetchImpl: options.fetchImpl,
              }
            ),
          now
        );
        return json(report.httpStatus, {
          ...report.body,
          fullCodes: state.full.codes,
        });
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

    // The adapter's own signature is the authentication: none of this
    // version's adapters receives webhooks once deployed (none has no
    // webhook, the fake one is refused there), so the route answers 404.
    async webhookPOST(request) {
      const state = await runtime.gates();
      const webhook = runtime.sequencer(state)?.webhook ?? null;
      if (!webhook) return json(404, { error: "not_found" });
      const declared = Number(request.headers.get("content-length") ?? 0);
      if (declared > WEBHOOK_MAX_BYTES)
        return json(413, { error: "payload_too_large" });
      // Sans longueur annoncée (envoi par morceaux), la lecture s'arrête à la limite.
      const body = await readCapped(request, WEBHOOK_MAX_BYTES);
      if (body === null) return json(413, { error: "payload_too_large" });
      const events = webhook.verify(
        { headers: request.headers, body },
        new Date(now())
      );
      if (events === null) return json(401, { error: "invalid_signature" });
      if (!state.core.ok) return refused(state);
      const pepper = state.config.exclusionPepper;
      if (!state.db || !pepper)
        return json(503, {
          error: "sequencer_events_unavailable",
          reason: "database_not_installed",
        });
      try {
        const result = await applySequencerEvents(state.db, events, {
          via: "webhook",
          pepper,
        });
        return json(200, result);
      } catch (error) {
        // Not recorded: the sequencer delivers again, and a duplicate has no effect.
        logError("[Robot] sequencer webhook failed", error);
        return json(503, {
          error: "sequencer_events_unavailable",
          reason: "database_error",
        });
      }
    },

    async stopPOST(request) {
      const state = await runtime.gates();
      if (!bearerMatches(request, state.config.emergencyStopToken))
        return json(403, { error: "forbidden" });
      if (!state.core.ok) return refused(state);
      if (!state.db)
        return json(503, {
          error: "emergency_stop_unavailable",
          reason: "database_not_installed",
        });
      let changed: boolean;
      try {
        changed = await triggerStop(state.db, {
          actorKind: "system",
          actorRef: "robot:emergency_stop",
          reason: "Arrêt d'urgence (POST /api/stop)",
        });
      } catch (error) {
        logError("[Robot] emergency stop failed", error);
        return json(503, {
          error: "emergency_stop_unavailable",
          reason: "database_error",
        });
      }
      // The sequencer at once rather than at the next tick; a failure raises
      // its urgent alert (propagateStop) and the tick retries it.
      const sequencer = await propagateStop(
        state.db,
        runtime.sequencer(state)
      ).catch((error: unknown) => {
        logError("[Robot] sequencer pause failed", error);
        return "failed" as const;
      });
      return json(200, { stopped: true, changed, sequencer });
    },
  };
}

/** The body as UTF-8 text, or null past `limit` bytes: reading stops there, the rest is never buffered. */
async function readCapped(
  request: Request,
  limit: number
): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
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
