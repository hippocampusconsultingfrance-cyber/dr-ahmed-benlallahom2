// @vitest-environment happy-dom
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  importsRobotAbsentNotice,
  ROBOT_NOT_IN_SERVICE_NOTICE,
} from "@shared/prospection/labels";

// L'onglet « Prospection » entier, chaque section chargée à la demande,
// monté par React dans un DOM avec un faux tRPC (D3-07) :
//  - l'état de la production (module installé, arrêt général posé à
//    l'installation, plafonds à 0, robot jamais vu, une opposition
//    transmise par le site qui attend le robot) : rien en rouge qui ne
//    soit une vraie urgence, le robot dit « pas encore en service », la
//    levée renvoie à la liste de contrôle, les imports de données sont
//    refusés d'avance ;
//  - le robot en service, arrêt levé : « La prospection tourne. » ;
//  - une liste en cours de lecture ou en échec n'est jamais montrée comme
//    « 0 » ou « Aucun … » (D3-05).

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Answer = { data?: unknown; error?: { message: string } };
const view = vi.hoisted(() => ({
  /** La réponse de chaque requête, par son chemin ; absente : lecture en cours. */
  queries: {} as Record<string, Answer>,
}));

vi.mock("@/lib/trpc", async () => {
  const { useMutation } = await import("@tanstack/react-query");
  // Tout chemin du routeur : useQuery lit view.queries, useMutation ne renvoie rien, invalidate ne fait rien.
  const node = (path: string[]): unknown =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (typeof key !== "string") return undefined;
          if (key === "useQuery")
            return () => {
              const answer = view.queries[path.join(".")] ?? {};
              return {
                data: answer.data,
                error: answer.error ?? null,
                isLoading: answer.data === undefined && !answer.error,
                isFetching: false,
                refetch: () => Promise.resolve(),
              };
            };
          if (key === "useMutation")
            return (options: object) =>
              useMutation({ mutationFn: async () => ({}), ...options });
          if (key === "useUtils") return () => node(["utils"]);
          if (key === "invalidate") return () => Promise.resolve();
          return node([...path, key]);
        },
      }
    );
  return { trpc: node([]) };
});
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

const { default: ProspectionTab } = await import("./ProspectionTab");

const P = "admin.prospection";

/** La production aujourd'hui : 0006/0007 appliquées, robot pas déployé. */
function productionState(): Record<string, Answer> {
  const installedAt = ago(24 * 60 * MINUTE);
  return {
    [`${P}.status`]: {
      data: {
        installed: true,
        isOwner: true,
        stop: {
          active: true,
          reason: "Installation : arrêt initial, à lever par le propriétaire",
          by: "system:migration",
          since: installedAt,
          liftedBy: null,
          liftedAt: null,
          liftReason: null,
        },
        caps: {
          monthlyCapCents: 0,
          dailyCapCents: 0,
          establishmentCapCents: 0,
          softCapPercent: 80,
        },
        settings: {
          infoDeadlineDays: 28,
          day28WritesSuppression: true,
          maxPagesPerEstablishment: 10,
          dailyPushCap: 0,
          silenceMarginMinutes: 240,
          extractionMinFillPercent: 30,
          senderSignature: null,
          rightsContactEmail: null,
          sequencerCampaigns: { fr: null, en: null },
          sequencerSendWindow: {
            days: [1, 2, 3, 4, 5],
            start: "08:00",
            end: "19:00",
          },
        },
        spend: { monthCents: 0, dayCents: 0 },
        robot: {
          heartbeatAt: null,
          dailyAt: null,
          chainHead: { head: "0123456789abcdef", source: "live" },
          findings: [],
        },
      },
    },
    [`${P}.attention`]: {
      data: {
        installed: true,
        stop: {
          active: true,
          reason: "Installation : arrêt initial, à lever par le propriétaire",
          since: installedAt,
        },
        alerts: [],
        drafts: { count: 0, oldestAt: null },
        quarantinedJobs: 0,
        inbox: { pending: 1, oldestAt: ago(3 * 60 * MINUTE) },
        siteOppositionsPending: 0,
        knownClientActive: 0,
        contactsNearDeadline: 0,
        spend: { monthPercent: 0, dayPercent: 0, atLeastSoftCap: false },
        reconciliation: null,
        heartbeatAt: null,
        dailyAt: null,
      },
    },
    [`${P}.jobs.quarantined`]: { data: [] },
    [`${P}.queue.list`]: { data: { drafts: [], inFlight: [] } },
    [`${P}.queue.candidates`]: { data: [] },
    [`${P}.reconciliation.list`]: { data: { runs: [], requestedAt: null } },
    [`${P}.countries.list`]: {
      data: [
        {
          id: 1,
          jurisdiction: "FR",
          version: 1,
          status: "to_review",
          b2bEmailRegime: "opt_out_with_info",
          genericEmailAllowed: true,
          namesAllowed: false,
          legalNote: "À revoir avec l'avocat avant toute ouverture.",
          reviewedAt: null,
          current: true,
        },
      ],
    },
    [`${P}.oppositions.pendingFromSite`]: {
      data: { count: 0, items: [], patient: { count: 0, items: [] } },
    },
    [`${P}.oppositions.recent`]: {
      data: {
        handOffs: [
          {
            id: 1,
            scope: "email",
            reason: "opposition",
            origin: "site_erasure",
            sourceRef: "G2026ABCDEF",
            status: "pending",
            createdAt: ago(3 * 60 * MINUTE),
            forwardedAt: null,
            lastForwardError: null,
          },
        ],
        suppressions: [],
      },
    },
    [`${P}.sources.list`]: { data: [] },
    [`${P}.imports.list`]: {
      data: { files: [], robot: { presence: "never_seen", since: null } },
    },
  };
}

/** Le robot en service, arrêt levé après la liste de contrôle. */
function aliveState(): Record<string, Answer> {
  const state = productionState();
  const status = state[`${P}.status`]!.data as Record<string, unknown>;
  state[`${P}.status`] = {
    data: {
      ...status,
      stop: {
        ...(status.stop as object),
        active: false,
        reason: null,
        liftedBy: "admin:user_owner",
        liftedAt: ago(2 * 60 * MINUTE),
        liftReason: "Liste de contrôle suivie, rapprochement sans écart",
      },
      robot: {
        heartbeatAt: ago(MINUTE),
        dailyAt: ago(60 * MINUTE),
        chainHead: { head: "fedcba9876543210", source: "daily_pass" },
        findings: [],
      },
    },
  };
  state[`${P}.imports.list`] = {
    data: { files: [], robot: { presence: "alive", since: null } },
  };
  return state;
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ProspectionTab, { reference: "" })
    )
  );
}

/** L'onglet monté, une fois toutes ses sections chargées. */
async function mounted() {
  const result = mount();
  await screen.findByRole("heading", { name: "Journal et sauvegarde" });
  return result;
}

const section = (name: string) => screen.getByRole("region", { name });
const red = (element: Element) => element.className.includes("text-red-400");

beforeEach(() => {
  view.queries = productionState();
});
afterEach(() => {
  cleanup();
});

describe("l'état de la production : installé, arrêt posé, plafonds à 0, robot jamais vu, une opposition qui attend", () => {
  it("le pilotage dit le robot pas encore en service, sans rouge, et la levée renvoie à la liste de contrôle", async () => {
    await mounted();
    const control = section("Pilotage");

    const stop = within(control).getByText(/^Arrêt général en cours depuis le/);
    expect(stop.textContent).toContain(
      "Installation : arrêt initial, à lever par le propriétaire"
    );
    expect(stop.textContent).toContain(ROBOT_NOT_IN_SERVICE_NOTICE);
    expect(red(stop)).toBe(false);
    expect(
      within(control).getByText("État").nextElementSibling?.textContent
    ).toBe("Pas encore en service (jamais vu sur cette base)");
    expect(
      within(control).getByText(/Le robot n'est pas encore en service/)
        .textContent
    ).toContain(
      "« Liste de contrôle du séquenceur (avant la première levée) »"
    );
    expect(
      within(control).getByText(
        "Ne levez pas l'arrêt général tant que le robot n'est pas déployé et affiché « En service » : il doit démarrer arrêté."
      )
    ).toBeTruthy();
    expect(
      within(control).getByText("Dépense IA du mois").nextElementSibling
        ?.textContent
    ).toMatch(/^0,00\s€ sur 0,00\s€$/);
    expect(
      within(control).getByText("Tête du journal").nextElementSibling
        ?.textContent
    ).toBe("0123456789abcdef (tête actuelle, pas encore relevée par le robot)");
    expect(
      within(control).getByRole("heading", { name: "Alertes ouvertes (0)" })
    ).toBeTruthy();
    expect(within(control).getByText("Aucune alerte ouverte.")).toBeTruthy();
    expect(
      within(control).getByRole("heading", {
        name: "Tâches en quarantaine (0)",
      })
    ).toBeTruthy();
    expect(control.textContent).not.toContain("La prospection tourne");
    expect(control.textContent).not.toContain("Robot silencieux");
  });

  it("l'opposition transmise attend le robot ; les imports de données sont refusés d'avance ; rien ne promet une minute", async () => {
    const { container } = await mounted();

    const oppositions = section("Oppositions");
    expect(
      within(oppositions).getByRole("heading", {
        name: "Oppositions reçues par le site (0)",
      })
    ).toBeTruthy();
    expect(
      within(oppositions).getByText("Aucune demande à transmettre.")
    ).toBeTruthy();
    expect(
      within(oppositions).getByText(/En attente du robot/).textContent
    ).toContain("G2026ABCDEF");
    expect(
      within(oppositions).getByText("Aucune exclusion inscrite.")
    ).toBeTruthy();

    const imports = section("Sources et imports");
    const notice = within(imports).getByText(
      importsRobotAbsentNotice("never_seen", null)
    );
    expect(notice.getAttribute("role")).toBe("status");
    expect(
      (
        within(imports).getByRole("button", {
          name: "Envoyer le fichier",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(
      within(imports).getByText("Aucune source enregistrée.")
    ).toBeTruthy();
    expect(within(imports).getByText("Aucun fichier déposé.")).toBeTruthy();

    expect(screen.getByText("Brouillons à relire (0)")).toBeTruthy();
    expect(
      screen.getByText("Aucun rapprochement pour l'instant.")
    ).toBeTruthy();
    expect(
      within(section("Pays")).getByText(/^FR · version 1/).textContent
    ).toContain("À revoir");
    expect(
      screen.getByText(
        /^Tête de chaîne actuelle \(le robot ne l'a pas encore relevée\)/
      ).textContent
    ).toContain("0123456789abcdef");
    expect(container.textContent).not.toContain("une minute");
  });
});

describe("ajout d'une opposition : ce que dit la confirmation selon l'état du robot", () => {
  const add = async () => {
    const oppositions = section("Oppositions");
    fireEvent.change(within(oppositions).getByLabelText("Adresse ou domaine"), {
      target: { value: "direction@clinique-exemple.fr" },
    });
    fireEvent.click(
      within(oppositions).getByRole("button", {
        name: "Ajouter une opposition",
      })
    );
    await waitFor(() => expect(vi.mocked(toast.success)).toHaveBeenCalled());
    return vi.mocked(toast.success).mock.calls.map(([text]) => text);
  };
  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
  });

  it("robot jamais vu : inscrite à son premier passage, après sa mise en service", async () => {
    await mounted();

    expect(await add()).toEqual([
      "Opposition transmise au robot : elle sera inscrite et transmise au séquenceur à son premier passage, après sa mise en service.",
    ]);
  });

  it("robot en service : au prochain passage", async () => {
    view.queries = aliveState();
    await mounted();

    expect(await add()).toEqual([
      "Opposition transmise au robot : elle sera inscrite et transmise au séquenceur au prochain passage.",
    ]);
  });
});

describe("le robot en service, arrêt levé", () => {
  it("« La prospection tourne. », robot « En service », ni avertissement de levée ni refus d'import d'avance", async () => {
    view.queries = aliveState();
    await mounted();
    const control = section("Pilotage");

    expect(within(control).getByText(/^La prospection tourne\./)).toBeTruthy();
    expect(
      within(control).getByText("État").nextElementSibling?.textContent
    ).toBe("En service");
    expect(
      within(control).queryByText(/Le robot n'est pas encore en service/)
    ).toBeNull();
    expect(control.textContent).not.toContain(ROBOT_NOT_IN_SERVICE_NOTICE);
    expect(
      within(control).getByText("Tête du journal").nextElementSibling
        ?.textContent
    ).toBe("fedcba9876543210");
    expect(
      within(section("Sources et imports")).queryByText(
        /Les fichiers d'établissements, de contacts et d'oppositions sont refusés/
      )
    ).toBeNull();
    expect(
      screen.getByText(/^Tête de chaîne relevée par le robot/).textContent
    ).toContain("fedcba9876543210");
  });
});

describe("une liste pas encore lue, ou en échec, n'est jamais « 0 » ni « Aucun … » (D3-05)", () => {
  const LISTS = [
    `${P}.attention`,
    `${P}.jobs.quarantined`,
    `${P}.queue.list`,
    `${P}.reconciliation.list`,
    `${P}.countries.list`,
    `${P}.oppositions.pendingFromSite`,
    `${P}.oppositions.recent`,
    `${P}.sources.list`,
    `${P}.imports.list`,
  ];
  const EMPTY_TEXTS = [
    "Aucune alerte ouverte.",
    "Aucune tâche en quarantaine.",
    "Aucun brouillon à relire.",
    "Aucun message approuvé en attente.",
    "Aucun rapprochement pour l'instant.",
    "Aucune règle de pays enregistrée.",
    "Aucune demande à transmettre.",
    "Aucune transmission récente.",
    "Aucune exclusion inscrite.",
    "Aucune source enregistrée.",
    "Aucun fichier déposé.",
  ];

  const expectNoCountNorEmpty = (container: HTMLElement) => {
    for (const text of EMPTY_TEXTS)
      expect(container.textContent).not.toContain(text);
    expect(container.textContent).not.toMatch(/\(0\)/);
  };

  it("en cours de lecture : « Chargement… », sans compte", async () => {
    for (const path of LISTS) delete view.queries[path];
    delete view.queries[`${P}.queue.candidates`];
    const { container } = await mounted();

    for (const text of [
      "Chargement des alertes…",
      "Chargement des tâches en quarantaine…",
      "Chargement de la file de validation…",
      "Chargement des rapprochements…",
      "Chargement des règles de pays…",
      "Chargement des demandes reçues par le site…",
      "Chargement des transmissions et de la liste d'exclusion…",
      "Chargement des fichiers déposés…",
      "Chargement des contacts…",
    ])
      expect(screen.getByText(text)).toBeTruthy();
    // Les sources : la liste et les choix du formulaire d'import.
    expect(screen.getAllByText("Chargement des sources…")).toHaveLength(2);
    expect(
      screen.getByRole("heading", { name: "Alertes ouvertes" })
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Oppositions reçues par le site" })
    ).toBeTruthy();
    expectNoCountNorEmpty(container);
  });

  it("en échec : son erreur seule, sans compte ni « Aucun … »", async () => {
    for (const path of LISTS)
      view.queries[path] = { error: { message: `Lecture refusée (${path})` } };
    view.queries[`${P}.queue.candidates`] = {
      error: { message: "Lecture refusée (contacts)" },
    };
    const { container } = await mounted();

    for (const path of LISTS)
      expect(screen.getByText(`Lecture refusée (${path})`)).toBeTruthy();
    expect(
      screen.getByText("Contacts illisibles : Lecture refusée (contacts)")
    ).toBeTruthy();
    expect(screen.getAllByRole("alert").length).toBeGreaterThanOrEqual(
      LISTS.length
    );
    expect(
      screen.getByRole("heading", { name: "Tâches en quarantaine" })
    ).toBeTruthy();
    expectNoCountNorEmpty(container);
  });
});
