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
// « Bilan quotidien de sécurité » envoyé par notifyOwner ; la conservation
// des données tourne ensuite, même quand cette lecture échoue. La base du
// site est la base en mémoire des autres tests, et la lecture de la
// prospection, un lot dont la réponse est posée par chaque test.

const CRON_SECRET = "synthetic-cron-secret-for-prospection-findings";
const DAY_MS = 86_400_000;

type StatusRow = {
  heartbeat_at: Date | null;
  daily_at: Date | null;
  findings: unknown[];
  chain_head: string | null;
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

/** prosp_status tel que 0007 le pose et que la production le garde : robot jamais vu. */
const NEVER_SEEN: StatusRow = {
  heartbeat_at: null,
  daily_at: null,
  findings: [],
  chain_head: null,
};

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
  it("robot jamais vu (production aujourd'hui) : le bilan le dit, sans URGENT, et la conservation tourne", async () => {
    const result = await runSecurityPosture();

    expect(result).toMatchObject({
      status: 200,
      body: { ok: true, scheduler: "vercel-cron" },
    });
    expect(emailedFindings()).toEqual([ROBOT_NEVER_SEEN_FINDING]);
    // Une seule lecture, bornée par statement_timeout, de l'état et de la boîte de dépôt.
    expect(state.statements).toHaveLength(1);
    expect(state.statements[0]).toContain("statement_timeout");
    expect(state.statements[0]).toContain("prosp_status");
    expect(state.statements[0]).toContain("prosp_suppression_inbox");
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("robot jamais vu, une opposition transmise depuis 8 jours : une information à la fin du bilan, jamais URGENT, avec l'ancre du journal", async () => {
    memory.seed(securityEvents, {
      actorKind: "system",
      category: "admin_login_failed",
      outcome: "failed",
      severity: "high",
      metadata: "{}",
      createdAt: new Date(Date.now() - 3_600_000),
    });
    state.prospection.status = {
      ...NEVER_SEEN,
      // La tête actuelle du journal, lue faute de relevé par la passe quotidienne.
      chain_head: "0123456789abcdef",
    };
    state.prospection.inbox = {
      pending: 1,
      oldest: new Date(Date.now() - 8 * DAY_MS - 60_000),
    };

    await runSecurityPosture();

    const findings = emailedFindings();
    // Les constats du site d'abord, ceux de la prospection à la fin.
    expect(findings[0]).toContain(
      "1 événement(s) de sécurité à gravité élevée"
    );
    expect(findings.slice(1)).toEqual([
      ROBOT_NEVER_SEEN_FINDING,
      chainHeadFinding("0123456789abcdef"),
      pendingOppositionsFinding(1, 8 * 24, { robotNeverSeen: true }),
    ]);
    expect(findings.at(-1)).toContain(
      "en attente depuis 8 jours du premier démarrage du robot (non déployé)"
    );
    expect(findings.some(finding => finding.includes("URGENT"))).toBe(false);
    expect(state.retention).toHaveBeenCalledTimes(1);
  });

  it("robot en service : la même attente de 8 jours part en URGENT", async () => {
    state.prospection.status = {
      heartbeat_at: new Date(Date.now() - 60_000),
      daily_at: new Date(Date.now() - 3_600_000),
      findings: [],
      chain_head: "fedcba9876543210",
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
