// @vitest-environment happy-dom
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KEEP_STOP_UNTIL_IN_SERVICE_NOTICE,
  ROBOT_NOT_IN_SERVICE_NOTICE,
} from "@shared/prospection/labels";

// Le pilotage de l'onglet Prospection monté par React dans un DOM, avec un
// faux tRPC : il ne dit jamais « La prospection tourne. » quand le robot
// n'a jamais été vu ou se tait ; robot jamais vu, la levée avertit et
// renvoie à la liste de contrôle du runbook ; les messages ne donnent pas
// pour fait ce que seul le robot fera (pause du séquenceur) ; une alerte
// close ailleurs est dite « déjà close » et la liste se relit.

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const view = vi.hoisted(() => ({
  calls: {
    stop: [] as unknown[],
    lift: [] as unknown[],
    settings: [] as unknown[],
  },
  /** Le refus du serveur à la prochaine résolution d'alerte, s'il y en a un. */
  resolveRefusal: null as string | null,
  alerts: [] as unknown[],
  /** La réponse des lectures d'alertes et de tâches ; absente : la réponse par défaut. */
  attention: null as null | {
    data?: unknown;
    error: { message: string } | null;
  },
  jobs: null as null | { data?: unknown; error: { message: string } | null },
  invalidated: [] as string[],
  toasts: [] as Array<[string, string]>,
}));

vi.mock("@/lib/trpc", async () => {
  const { useMutation } = await import("@tanstack/react-query");
  const fakeMutation =
    (name: string, answer: (input: unknown) => unknown) => (options: object) =>
      useMutation({
        mutationFn: async (input: unknown) => {
          if (name === "stop" || name === "lift" || name === "settings")
            view.calls[name].push(input);
          if (name === "resolve" && view.resolveRefusal)
            throw new Error(view.resolveRefusal);
          return answer(input);
        },
        ...options,
      });
  const invalidate = (name: string) => ({
    invalidate: () => {
      view.invalidated.push(name);
      return Promise.resolve();
    },
  });
  return {
    trpc: {
      useUtils: () => ({
        admin: {
          prospection: {
            status: invalidate("status"),
            attention: invalidate("attention"),
            jobs: { quarantined: invalidate("jobs") },
          },
        },
      }),
      admin: {
        prospection: {
          attention: {
            useQuery: () =>
              view.attention ?? {
                data: { installed: true, alerts: view.alerts },
                error: null,
              },
          },
          jobs: {
            quarantined: {
              useQuery: () => view.jobs ?? { data: [], error: null },
            },
            retry: { useMutation: fakeMutation("retry", () => ({ ok: true })) },
          },
          alerts: {
            resolve: {
              useMutation: fakeMutation("resolve", () => ({ ok: true })),
            },
          },
          control: {
            stop: {
              useMutation: fakeMutation("stop", () => ({ changed: true })),
            },
            lift: {
              useMutation: fakeMutation("lift", () => ({ changed: true })),
            },
            setCaps: { useMutation: fakeMutation("caps", () => ({})) },
            setSettings: { useMutation: fakeMutation("settings", () => ({})) },
          },
        },
      },
    },
  };
});
vi.mock("sonner", () => ({
  toast: Object.fromEntries(
    ["success", "warning", "error", "info"].map(tone => [
      tone,
      (message: string) => view.toasts.push([tone, message]),
    ])
  ),
}));

const { default: ControlSection } = await import("./ControlSection");

type Robot = {
  heartbeatAt: string | null;
  dailyAt: string | null;
  chainHead: { head: string; source: "daily_pass" | "live" } | null;
};

const NEVER_SEEN: Robot = { heartbeatAt: null, dailyAt: null, chainHead: null };
const ALIVE: Robot = {
  heartbeatAt: ago(MINUTE),
  dailyAt: ago(60 * MINUTE),
  chainHead: { head: "0123456789abcdef", source: "daily_pass" },
};
const SILENT: Robot = { ...ALIVE, heartbeatAt: ago(40 * MINUTE) };

type Stop = {
  active: boolean;
  reason: string | null;
  by: string;
  since: string;
  liftedBy: string | null;
  liftedAt: string | null;
  liftReason: string | null;
};

const STOPPED: Stop = {
  active: true,
  reason: "Installation : arrêt initial, à lever par le propriétaire",
  by: "system:migration",
  since: ago(24 * 60 * MINUTE),
  liftedBy: null,
  liftedAt: null,
  liftReason: null,
};
const LIFTED: Stop = {
  ...STOPPED,
  active: false,
  reason: null,
  liftedBy: "admin:user_owner",
  liftedAt: ago(60 * MINUTE),
  liftReason: "Levée pour essai",
};

function mount(robot: Robot, stop: Stop = LIFTED) {
  const status = {
    installed: true,
    isOwner: true,
    stop,
    caps: {
      monthlyCapCents: 0,
      dailyCapCents: 0,
      establishmentCapCents: 0,
      softCapPercent: 80,
    },
    settings: {
      infoDeadlineDays: 30,
      day28WritesSuppression: true,
      maxPagesPerEstablishment: 10,
      dailyPushCap: 0,
      silenceMarginMinutes: 30,
      extractionMinFillPercent: 50,
      senderSignature: null,
      rightsContactEmail: null,
      sequencerCampaigns: { fr: null, en: null },
      sequencerSendWindow: {
        days: [1, 2, 3, 4, 5],
        start: "09:00",
        end: "18:00",
      },
    },
    spend: { monthCents: 0, dayCents: 0 },
    robot: { ...robot, findings: [] },
  };
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ControlSection, {
        status: status as never,
        reference: "",
      })
    )
  );
}

const stopStatus = () =>
  screen
    .getAllByRole("status")
    .map(node => node.textContent ?? "")
    .join(" ");
const robotState = () =>
  screen.getByText("État").nextElementSibling as HTMLElement;

beforeEach(() => {
  view.calls = { stop: [], lift: [], settings: [] };
  view.attention = null;
  view.jobs = null;
  view.resolveRefusal = null;
  view.alerts = [];
  view.invalidated = [];
  view.toasts = [];
});
afterEach(() => {
  cleanup();
});

describe("l'état de l'arrêt général dit ce qui tourne vraiment", () => {
  it("arrêt levé, robot jamais vu : pas « La prospection tourne. », mais le robot pas encore en service", () => {
    const { container } = mount(NEVER_SEEN);

    expect(container.textContent).not.toContain("La prospection tourne");
    expect(stopStatus()).toContain(
      `Arrêt levé. ${ROBOT_NOT_IN_SERVICE_NOTICE}`
    );
    expect(stopStatus()).toContain("Dernière levée le ");
    expect(robotState().textContent).toBe(
      "Pas encore en service (jamais vu sur cette base)"
    );
  });

  it("arrêt levé, robot silencieux : pas « La prospection tourne. », et l'état du robot est rouge", () => {
    const { container } = mount(SILENT);

    expect(container.textContent).not.toContain("La prospection tourne");
    expect(stopStatus()).toContain(
      "Arrêt levé, mais le robot est silencieux (voir « État du robot ») : rien ne dit que la prospection tourne."
    );
    expect(robotState().textContent).toBe("Silencieux");
    expect(robotState().className).toContain("text-red-400");
  });

  it("arrêt levé, robot en service : « La prospection tourne. »", () => {
    mount(ALIVE);

    expect(screen.getByText(/^La prospection tourne\./)).toBeTruthy();
    expect(robotState().textContent).toBe("En service");
  });

  it("arrêt posé, robot jamais vu : rien ne tourne, sans rouge ni « les oppositions et les effacements continuent »", () => {
    mount(NEVER_SEEN, STOPPED);

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Arrêt général en cours depuis le ");
    expect(status.textContent).toContain(ROBOT_NOT_IN_SERVICE_NOTICE);
    expect(status.textContent).not.toContain("continuent");
    expect(status.className).not.toContain("text-red-400");
  });

  it("arrêt posé, robot en service : l'arrêt en rouge, les oppositions et les effacements continuent", () => {
    mount(ALIVE, STOPPED);

    const status = screen.getByRole("status");
    expect(status.textContent).toContain(
      "les oppositions et les effacements continuent."
    );
    expect(status.className).toContain("text-red-400");
  });
});

describe("levée de l'arrêt avant la mise en service du robot", () => {
  const lift = () => {
    fireEvent.click(
      screen.getByLabelText("Je confirme la levée de l'arrêt général")
    );
    fireEvent.change(
      screen.getByLabelText("Motif de la levée (10 caractères au moins)"),
      { target: { value: "Levée après vérification" } }
    );
    fireEvent.click(screen.getByRole("button", { name: "Lever l'arrêt" }));
  };

  it("robot jamais vu : le formulaire dit d'abord, en clair, de ne pas lever l'arrêt, avertit et renvoie à la liste de contrôle du runbook ; le message de levée ne promet rien", async () => {
    mount(NEVER_SEEN, STOPPED);

    const warning = screen.getByText(/Le robot n'est pas encore en service/);
    // La consigne, sans chemin du dépôt, en tête de l'avertissement.
    const instruction = screen.getByText(KEEP_STOP_UNTIL_IN_SERVICE_NOTICE);
    expect(instruction.parentElement).toBe(warning);
    expect(
      warning.textContent?.startsWith(KEEP_STOP_UNTIL_IN_SERVICE_NOTICE)
    ).toBe(true);
    expect(instruction.textContent).not.toContain("docs/");
    expect(warning.textContent).toContain(
      "Avant de lever, suivez la « Liste de contrôle du séquenceur (avant la première levée) » de docs/robot/EXPLOITATION.md."
    );
    lift();
    await waitFor(() =>
      expect(view.toasts).toEqual([
        [
          "success",
          "Arrêt levé. Le robot n'est pas encore en service : rien ne part avant sa mise en service.",
        ],
      ])
    );
    expect(view.calls.lift).toEqual([
      { reason: "Levée après vérification", confirmed: true },
    ]);
  });

  it("robot en service : pas d'avertissement, le message de levée rappelle les campagnes en pause", async () => {
    mount(ALIVE, STOPPED);

    expect(
      screen.queryByText(/Le robot n'est pas encore en service/)
    ).toBeNull();
    expect(screen.queryByText(KEEP_STOP_UNTIL_IN_SERVICE_NOTICE)).toBeNull();
    lift();
    await waitFor(() =>
      expect(view.toasts).toEqual([
        [
          "success",
          "Arrêt levé. Les campagnes mises en pause restent en pause : reprenez-les dans le séquenceur.",
        ],
      ])
    );
  });
});

describe("messages et tête du journal", () => {
  it("l'arrêt général dit que le robot mettra le séquenceur en pause à son prochain passage", async () => {
    mount(ALIVE);

    fireEvent.change(screen.getByLabelText("Motif de l'arrêt"), {
      target: { value: "Plainte reçue" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Arrêt général" }));
    await waitFor(() =>
      expect(view.toasts).toEqual([
        [
          "success",
          "Arrêt général déclenché. Le robot met le séquenceur en pause à son prochain passage.",
        ],
      ])
    );
    expect(view.calls.stop).toEqual([{ reason: "Plainte reçue" }]);
  });

  it("dit quand la tête du journal est la tête actuelle, pas encore relevée par le robot", () => {
    mount({
      ...NEVER_SEEN,
      chainHead: { head: "fedcba9876543210", source: "live" },
    });
    const head = screen.getByText("Tête du journal")
      .nextElementSibling as HTMLElement;
    expect(head.textContent).toBe(
      "fedcba9876543210 (tête actuelle, pas encore relevée par le robot)"
    );
    cleanup();

    mount(ALIVE);
    expect(
      (screen.getByText("Tête du journal").nextElementSibling as HTMLElement)
        .textContent
    ).toBe("0123456789abcdef");
  });

  it("une alerte déjà close ailleurs : « déjà close », et la liste des alertes se relit", async () => {
    view.alerts = [
      {
        reference: "ALR-ESSAI01",
        kind: "general_stop",
        severity: "urgent",
        entityRef: null,
        occurrences: 1,
        lastSeenAt: ago(MINUTE),
        label: "Arrêt général déclenché",
      },
    ];
    view.resolveRefusal = "Alerte introuvable ou déjà close.";
    mount(ALIVE);

    fireEvent.click(screen.getByRole("button", { name: "Résoudre" }));
    await waitFor(() =>
      expect(view.toasts).toEqual([
        ["error", "Alerte introuvable ou déjà close."],
      ])
    );
    expect(view.invalidated).toContain("attention");
  });
});

describe("réglages : les bornes du serveur, dites avant l'envoi (D3-01)", () => {
  const save = () =>
    screen.getByRole("button", {
      name: "Enregistrer les réglages",
    }) as HTMLButtonElement;

  it("chaque nombre porte les bornes du serveur", () => {
    mount(ALIVE);
    const bounds = (label: string) => {
      const input = screen.getByLabelText(label) as HTMLInputElement;
      return [input.type, input.min, input.max, input.step, input.required];
    };

    expect(bounds("Délai d'information (jours)")).toEqual([
      "number",
      "1",
      "30",
      "1",
      true,
    ]);
    expect(bounds("Messages poussés par jour")).toEqual([
      "number",
      "0",
      "200",
      "1",
      true,
    ]);
    expect(bounds("Seuil d'alerte (%)")).toEqual([
      "number",
      "50",
      "100",
      "1",
      true,
    ]);
    expect(bounds("Mois (€)")).toEqual([
      "number",
      "0",
      "1000000",
      "0.01",
      true,
    ]);
  });

  it("aucun jour coché : la fenêtre d'envoi est refusée avant l'envoi, en français", () => {
    mount(ALIVE);

    for (const day of ["lundi", "mardi", "mercredi", "jeudi", "vendredi"])
      fireEvent.click(screen.getByLabelText(day));
    expect(screen.getByText("Cochez au moins un jour d'envoi.")).toBeTruthy();
    expect(save().disabled).toBe(true);
    expect(save().getAttribute("aria-describedby")).toBe("send-window-problem");
    fireEvent.submit(save().closest("form") as HTMLFormElement);
    expect(view.calls.settings).toEqual([]);
  });

  it("fin avant le début : refusée avant l'envoi ; corrigée, les réglages partent", async () => {
    mount(ALIVE);

    fireEvent.change(screen.getByLabelText("à"), {
      target: { value: "08:00" },
    });
    expect(
      screen.getByText(
        "L'heure de fin de la fenêtre d'envoi doit venir après l'heure de début."
      )
    ).toBeTruthy();
    expect(save().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("à"), {
      target: { value: "19:00" },
    });
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await waitFor(() => expect(view.calls.settings).toHaveLength(1));
    expect(view.calls.settings[0]).toMatchObject({
      sequencerSendWindow: {
        days: [1, 2, 3, 4, 5],
        start: "09:00",
        end: "19:00",
      },
    });
  });
});

describe("alertes et tâches en quarantaine : jamais « 0 » ni « Aucune … » avant d'avoir lu (D3-05)", () => {
  it("en cours de lecture : « Chargement… », titres sans compte", () => {
    view.attention = { data: undefined, error: null };
    view.jobs = { data: undefined, error: null };
    const { container } = mount(ALIVE);

    expect(screen.getByText("Chargement des alertes…")).toBeTruthy();
    expect(
      screen.getByText("Chargement des tâches en quarantaine…")
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Alertes ouvertes" })
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Tâches en quarantaine" })
    ).toBeTruthy();
    expect(container.textContent).not.toContain("Aucune");
    expect(container.textContent).not.toContain("(0)");
  });

  it("en échec : chaque liste dit son erreur, et seulement elle", () => {
    view.attention = { error: { message: "Alertes illisibles." } };
    view.jobs = { error: { message: "Tâches illisibles." } };
    const { container } = mount(ALIVE);

    expect(screen.getByText("Alertes illisibles.")).toBeTruthy();
    expect(screen.getByText("Tâches illisibles.")).toBeTruthy();
    expect(container.textContent).not.toContain("Aucune");
    expect(container.textContent).not.toContain("(0)");
    expect(container.textContent).not.toContain(
      "État de la prospection illisible"
    );
  });

  it("lues et vides : « Aucune … » et « (0) »", () => {
    mount(ALIVE);

    expect(
      screen.getByRole("heading", { name: "Alertes ouvertes (0)" })
    ).toBeTruthy();
    expect(screen.getByText("Aucune alerte ouverte.")).toBeTruthy();
    expect(screen.getByText("Aucune tâche en quarantaine.")).toBeTruthy();
  });
});
