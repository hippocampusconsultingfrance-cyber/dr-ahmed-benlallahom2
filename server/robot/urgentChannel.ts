import {
  URGENT_ALERT_KINDS,
  type UrgentAlertKind,
} from "../../shared/prospection/constants";

/**
 * The robot's own urgent channel (decision 22): a POST to
 * ROBOT_URGENT_ALERT_URL, a service the owner sets up to fan each alert out
 * to the owner and a second person (docs/robot/EXPLOITATION.md). Never the
 * site's Resend, never its owner notifications.
 *
 * - https only: without a valid URL nothing is sent ("unconfigured");
 * - the body is `{ kind, reference, link }`: a closed kind, a reference
 *   made of codes and references only (each comma-separated part must be a
 *   configuration code or an uppercase reference, any other part becomes
 *   `reference_refused`, so no part of an address gets through), and a link
 *   to the admin when ROBOT_ADMIN_BASE_URL is set;
 * - 3 s at most, no redirect followed;
 * - at most one alert of each kind per hour from one instance, counted from
 *   the last one the service acknowledged (a failed one is tried again at
 *   the next occasion);
 * - never throws: the URL holds the service's secret, so only the
 *   variable's name is logged.
 */
export const URGENT_ALERT_TIMEOUT_MS = 3_000;
export const URGENT_ALERT_INTERVAL_MS = 60 * 60_000;

const VARIABLE = "ROBOT_URGENT_ALERT_URL";
const REFERENCE_MAX_LENGTH = 200;
const ADMIN_REFERENCE = /^[A-Za-z0-9-]{1,40}$/;

export type UrgentAlert = { kind: UrgentAlertKind; reference: string };

export type UrgentAlertPayload = {
  kind: UrgentAlertKind;
  reference: string;
  link: string | null;
};

export type UrgentSendOutcome =
  | "sent"
  | "unconfigured"
  | "throttled"
  | "refused"
  | "failed";

export interface UrgentChannel {
  send(alert: UrgentAlert): Promise<UrgentSendOutcome>;
}

/** A code (`forbidden_variable_present:NAME`, `handoff_key_not_committed`). */
const CODE_PART = /^[a-z][a-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)?$/;
/** A reference (MSG-…, REC-…, BRIEF…): uppercase letters, digits and dashes. */
const REFERENCE_PART = /^[A-Z][A-Z0-9-]{1,40}$/;
const REFUSED_PART = "reference_refused";

/** Codes and references only: any other comma-separated part is replaced whole. */
function safeReference(reference: string): string {
  return String(reference)
    .split(",")
    .map(part =>
      CODE_PART.test(part) || REFERENCE_PART.test(part) ? part : REFUSED_PART
    )
    .join(",")
    .slice(0, REFERENCE_MAX_LENGTH);
}

function httpsUrl(value: string | null | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** The body posted for an alert: the admin's prospection tab, with the reference when it is one (MSG-…, REC-…). */
export function urgentAlertPayload(
  alert: UrgentAlert,
  adminBaseUrl: string | null = null
): UrgentAlertPayload {
  const reference = safeReference(alert.reference);
  const base = httpsUrl(adminBaseUrl);
  let link: string | null = null;
  if (base) {
    const url = new URL("/admin", base);
    url.searchParams.set("tab", "prospection");
    if (ADMIN_REFERENCE.test(reference)) url.searchParams.set("ref", reference);
    link = url.href;
  }
  return { kind: alert.kind, reference, link };
}

export function createUrgentChannel(options: {
  url: string | null;
  adminBaseUrl?: string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}): UrgentChannel {
  const lastSentAt = new Map<UrgentAlertKind, number>();
  const now = options.now ?? Date.now;
  return {
    async send(alert) {
      if (!(URGENT_ALERT_KINDS as readonly string[]).includes(alert.kind))
        return "refused";
      const url = httpsUrl(options.url);
      if (!url) return "unconfigured";
      const last = lastSentAt.get(alert.kind);
      if (last !== undefined && now() - last < URGENT_ALERT_INTERVAL_MS)
        return "throttled";
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        options.timeoutMs ?? URGENT_ALERT_TIMEOUT_MS
      );
      try {
        const response = await (options.fetchImpl ?? fetch)(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            urgentAlertPayload(alert, options.adminBaseUrl ?? null)
          ),
          redirect: "error",
          signal: controller.signal,
        });
        if (!response.ok) {
          console.warn(
            `[Robot] ${VARIABLE} alert ${alert.kind} refused: HTTP ${response.status}`
          );
          return "failed";
        }
        lastSentAt.set(alert.kind, now());
        return "sent";
      } catch (error) {
        console.warn(
          `[Robot] ${VARIABLE} alert ${alert.kind} failed:`,
          error instanceof Error ? error.name : "UnknownError"
        );
        return "failed";
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** For `pnpm robot:dev` and the tests: keeps the payloads instead of sending them. */
export function createMemoryUrgentChannel(
  adminBaseUrl: string | null = null
): UrgentChannel & { readonly sent: UrgentAlertPayload[] } {
  const sent: UrgentAlertPayload[] = [];
  return {
    sent,
    async send(alert) {
      if (!(URGENT_ALERT_KINDS as readonly string[]).includes(alert.kind))
        return "refused";
      sent.push(urgentAlertPayload(alert, adminBaseUrl));
      return "sent";
    },
  };
}
