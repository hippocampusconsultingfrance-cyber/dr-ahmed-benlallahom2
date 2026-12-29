import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { securityEvents } from "../drizzle/schema";
import {
  chainHeadFinding,
  pendingOppositionsFinding,
  ROBOT_NEVER_SEEN_FINDING,
  STATUS_UNREADABLE_FINDING,
} from "../shared/prospection/labels";
import { listen } from "./testSupport/candidateUploadApp";
import {
  createInMemoryDrizzle,
  type InMemoryDrizzle,
} from "./testSupport/inMemoryDrizzle";

// Les constats de la prospection jusqu'au propriétaire : la vraie route du
// cron security-posture lit l'état de la prospection (summary.ts, une
// lecture bornée), le passe à la revue de sécurité, qui les met à la fin du
// « Bilan quotidien de sécurité » envoyé par notifyOwner : la tête du
// journal relevée par le robot en est un, qui fait partir l'email chaque
// jour ; tant qu'il n'en a relevé aucune, la tête actuelle les suit, sans
// jamais faire partir l'email seule ; la conservation des données tourne
// ensuite, même quand cette lecture échoue. La base du site
// est la base en mémoire des autres tests, et la lecture de la prospection,
// un lot dont la réponse est posée par chaque test.

const CRON_SECRET = "synthetic-cron-secret-for-prospection-findings";
const DAY_MS = 86_400_000;

type StatusRow = {
  heartbeat_at: Date | null;
  daily_at: Date | null;
  findings: unknown[];
  chain_head: string | null;
  live_head: string | null;
  general_stop: boolean | null;
  open_alerts: boolean;
};

const state = vi.hoisted(() => {
  process.env.VERCEL = "1";
  return {
    db: null as unknown,
    /** La réponse du lot de summary.ts : l'état du robot et la boîte de dépôt, ou un refus de la base. */
    prospection: {
      status: null as unknown,
      inbox: null as unknown,
      refusal: null as Error | null,
    },
    statements: [] as string[],
    retention: vi.fn(async () => ({ erased: 0 })),
  };
});

vi.mock("./db", () => ({ getDb: async () => state.db }));
vi.mock("./_core/notification", () => ({
  notifyOwner: vi.fn(
    async (_payload: { title: string; content: string }) => true
  ),
}));
vi.mock("@clerk/express", () => ({
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  getAuth: () => ({ userId: null }),
  clerkClient: { users: { getUser: vi.fn() } },
}));
vi.mock("./personalDataRetention", () => ({
  runPersonalDataRetention: state.retention,
}));

const { createApp } = await import("./_core/index");
const { notifyOwner } = await import("./_core/notification");

/**
 * La base du site : celle en mémoire, plus les instructions SQL brutes de la
 * lecture de la prospection, rendues par un lot qui répond ce que le test a
 * posé (le reste du bilan passe par la base en mémoire).
 */
function siteDatabase(memory: InMemoryDrizzle) {
  const statement = (query: unknown) => ({ prospectionStatement: query });
  const isStatement = (query: unknown) =>
    typeof query === "object" &&
    query !== null &&
    "prospectionStatement" in query;
  return new Proxy(memory, {
    get(target, property) {
      if (property === "execute") return statement;
      if (property === "batch")
        return async (queries: unknown[]) => {
          if (!queries.every(isStatement))
            return target.batch(queries as never);
          state.statements.push(JSON.stringify(queries));
          if (state.prospection.refusal) throw state.prospection.refusal;
          return [[], [state.prospection.status], [state.prospection.inbox]];
        };
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** prosp_status et prosp_settings tels que 0007 les pose et que la production les garde : robot jamais vu, arrêt général posé. */
const NEVER_SEEN: StatusRow = {
  heartbeat_at: null,
  daily_at: null,
  findings: [],
  chain_head: null,
  live_head: null,
  general_stop: true,
  open_alerts: false,
};

/** Un événement de sécurité à gravité élevée : un constat du site, qui fait partir le bilan. */
function seedSiteFinding() {
  memory.seed(securityEvents, {
    actorKind: "system",
    category: "admin_login_failed",
    outcome: "failed",
    severity: "high",
    metadata: "{}",
    createdAt: new Date(Date.now() - 3_600_000),
  });
}

let memory: InMemoryDrizzle;
let baseUrl = "";
let close: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  const listening = await listen((await createApp()) as never);
  baseUrl = listening.baseUrl;
  close = () => new Promise(resolve => listening.server.close(() => resolve()));
});
afterAll(async () => {
  await close();
});
beforeEach(() => {
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
  memory = createInMemoryDrizzle();
  state.db = siteDatabase(memory);
  state.prospection = {
    status: NEVER_SEEN,
    inbox: { pending: 0, oldest: null },
    refusal: null,
  };
  state.statements = [];
  state.retention.mockClear();
  vi.mocked(notifyOwner).mockClear();
});

async function runSecurityPosture() {
  const response = await fetch(`${baseUrl}/api/scheduled/security-posture`, {
    headers: { authorization: `Bearer ${CRON_SECRET}` },
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

/** Le bilan envoyé au propriétaire, ligne à ligne (un constat par paragraphe). */
function emailedFindings(): string[] {
  expect(vi.mocked(notifyOwner)).toHaveBeenCalledTimes(1);
  const [payload] = vi.mocked(notifyOwner).mock.calls[0]!;
  expect(payload.title).toBe("Bilan quotidien de sécurité");
  return payload.content.split("\n\n");
}

describe("bilan quotidien de sécurité : les constats de la prospection, de la route du cron à l'email", () => {
  it("robot jamais vu sous l'arrêt général (production aujourd'hui), rien d'autre : pas d'email, et la conservation tourne", async () => {
    const result = await runSecurityPosture();

    expect(result).toMatchObject({
      status: 200,
      body: { ok: true, scheduler: "vercel-cron" },
    });
    expect(vi.mocked(notifyOwner)).not.toHaveBeenCalled();
    // Une seule lecture, bornée par statement_timeout, de l'état, de l'arrêt général et de la boîte de dépôt.
    expect(state.statements).toHaveLength(1);
    expect(state.statements[0]).toContain("statement_timeout");
    expect(state.statements[0]).toContain("prosp_status");
    expect(state.statements[0]).toContain("prosp_settings");
    expect(state.statements[0]).toContain("general_stop");
    expect(state.statements[0]).toContain("prosp_suppression_inbox");
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("robot jamais vu sous l'arrêt général, une ligne au journal : l'ancre seule ne fait pas partir l'email", async () => {
    state.prospection.status = {
      ...NEVER_SEEN,
      live_head: "0123456789abcdef",
    };

    await runSecurityPosture();

    expect(vi.mocked(notifyOwner)).not.toHaveBeenCalled();
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("robot jamais vu sous l'arrêt général, un constat du site : l'ancre du journal le suit, sans « robot jamais vu »", async () => {
    seedSiteFinding();
    state.prospection.status = {
      ...NEVER_SEEN,
      live_head: "0123456789abcdef",
    };

    await runSecurityPosture();

    const findings = emailedFindings();
    expect(findings).toHaveLength(2);
    expect(findings[0]).toContain(
      "1 événement(s) de sécurité à gravité élevée"
    );
    expect(findings[1]).toBe(chainHeadFinding("0123456789abcdef"));
    expect(findings).not.toContain(ROBOT_NEVER_SEEN_FINDING);
  });

  it("robot jamais vu, arrêt général levé : le propriétaire attend le robot, le bilan le dit, sans URGENT", async () => {
    state.prospection.status = {
      ...NEVER_SEEN,
      general_stop: false,
      live_head: "0123456789abcdef",
    };

    await runSecurityPosture();

    expect(emailedFindings()).toEqual([
      ROBOT_NEVER_SEEN_FINDING,
      chainHeadFinding("0123456789abcdef"),
    ]);
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("robot jamais vu sous l'arrêt général, une opposition transmise depuis 8 jours : une information, jamais URGENT, avec l'ancre du journal", async () => {
    state.prospection.status = {
      ...NEVER_SEEN,
      // La tête actuelle du journal, lue faute de relevé par la passe quotidienne.
      live_head: "0123456789abcdef",
    };
    state.prospection.inbox = {
      pending: 1,
      oldest: new Date(Date.now() - 8 * DAY_MS - 60_000),
    };

    await runSecurityPosture();

    const findings = emailedFindings();
    expect(findings).toEqual([
      pendingOppositionsFinding(1, 8 * 24, { robotNeverSeen: true }),
      chainHeadFinding("0123456789abcdef"),
    ]);
    expect(findings[0]).toBe(
      "Prospection : 1 opposition transmise par le site, en attente du premier démarrage du robot (non déployé) depuis 8 jours ; rien ne part d'ici là."
    );
    expect(findings.some(finding => finding.includes("URGENT"))).toBe(false);
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("constats du site et de la prospection : ceux du site d'abord, puis ceux de la prospection, l'ancre à la fin", async () => {
    seedSiteFinding();
    state.prospection.status = {
      ...NEVER_SEEN,
      general_stop: false,
      live_head: "0123456789abcdef",
    };
    state.prospection.inbox = {
      pending: 1,
      oldest: new Date(Date.now() - 8 * DAY_MS - 60_000),
    };

    await runSecurityPosture();

    const findings = emailedFindings();
    expect(findings[0]).toContain(
      "1 événement(s) de sécurité à gravité élevée"
    );
    expect(findings.slice(1)).toEqual([
      ROBOT_NEVER_SEEN_FINDING,
      pendingOppositionsFinding(1, 8 * 24, { robotNeverSeen: true }),
      chainHeadFinding("0123456789abcdef"),
    ]);
  });

  it("robot en service, aucun constat du site ni du robot : la tête relevée par la passe quotidienne fait partir l'email chaque jour", async () => {
    state.prospection.status = {
      heartbeat_at: new Date(Date.now() - 60_000),
      daily_at: new Date(Date.now() - 3_600_000),
      findings: [],
      chain_head: "fedcba9876543210",
      // Le journal a avancé depuis la passe : c'est la tête relevée qui part, pas la tête actuelle.
      live_head: "0123456789abcdef",
      general_stop: false,
      open_alerts: false,
    };

    const result = await runSecurityPosture();

    expect(result.status).toBe(200);
    expect(emailedFindings()).toEqual([chainHeadFinding("fedcba9876543210")]);
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("robot en service : la même attente de 8 jours part en URGENT, après la tête relevée", async () => {
    state.prospection.status = {
      heartbeat_at: new Date(Date.now() - 60_000),
      daily_at: new Date(Date.now() - 3_600_000),
      findings: [],
      chain_head: "fedcba9876543210",
      live_head: "fedcba9876543210",
      general_stop: false,
      open_alerts: false,
    };
    state.prospection.inbox = {
      pending: 1,
      oldest: new Date(Date.now() - 8 * DAY_MS - 60_000),
    };

    await runSecurityPosture();

    expect(emailedFindings()).toEqual([
      chainHeadFinding("fedcba9876543210"),
      "URGENT Prospection : 1 opposition transmise par le site en attente depuis 8 jours.",
    ]);
  });

  it("robot jamais vu sous l'arrêt général, une alerte du robot ouverte (déployé, il refuse de démarrer) : « robot jamais vu » part", async () => {
    state.prospection.status = { ...NEVER_SEEN, open_alerts: true };

    await runSecurityPosture();

    expect(emailedFindings()).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("lecture de la prospection refusée : « état illisible » dans le bilan, et la conservation tourne quand même", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    state.prospection.refusal = Object.assign(new Error("permission denied"), {
      code: "42501",
    });

    const result = await runSecurityPosture();

    expect(result.status).toBe(200);
    expect(emailedFindings()).toEqual([STATUS_UNREADABLE_FINDING]);
    expect(state.retention).toHaveBeenCalledTimes(1);
  });
});
