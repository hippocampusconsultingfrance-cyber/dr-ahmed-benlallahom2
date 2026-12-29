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
  RIGHTS_ROBOT_NEVER_SEEN_TEXT,
  rightsPendingFilesText,
} from "@shared/prospection/labels";

// « Droits des personnes » selon l'état du robot (D1-01, D2-03, D3-02) :
// jamais vu, l'écran le dit, ne relit rien et permet l'export ; silencieux,
// il dit depuis quand, ne promet plus « une minute », ne relit plus seul et
// dit en clair pourquoi l'export attend ; les fichiers déposés pas encore
// traités qui contiennent l'adresse sont signalés.

type Lookup = {
  state: "en_cours" | "traité";
  suppressions: unknown[];
  unreadable: boolean;
  robot: { presence: string; since: string | null } | null;
};
const view = vi.hoisted(() => ({
  found: null as unknown,
  lookup: null as null | { data: Lookup | undefined },
  lookupQueries: [] as Array<{ input: unknown; options: { enabled: boolean } }>,
  refetch: vi.fn(),
  exported: [] as unknown[],
  downloads: [] as string[],
  downloadRefused: false,
  toasts: [] as Array<[string, string]>,
}));

vi.mock("@/lib/trpc", async () => {
  const { useMutation } = await import("@tanstack/react-query");
  const mutation = (run: (input: unknown) => unknown) => ({
    useMutation: (options: object) =>
      useMutation({
        mutationFn: async (input: unknown) => run(input),
        ...options,
      }),
  });
  return {
    trpc: {
      admin: {
        prospection: {
          rights: {
            find: mutation(() => view.found),
            lookupResult: {
              useQuery: (input: unknown, options: { enabled: boolean }) => {
                view.lookupQueries.push({ input, options });
                return {
                  data: options.enabled ? view.lookup?.data : undefined,
                  error: null,
                  isFetching: false,
                  refetch: view.refetch,
                };
              },
            },
            export: mutation(input => {
              view.exported.push(input);
              return { filename: "donnees.json", content: "{}" };
            }),
            erase: mutation(() => ({ requested: true, override: false })),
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
      (text: string) => view.toasts.push([tone, text]),
    ])
  ),
}));
// Le téléchargement commun du site (adresse gardée 40 s) ; refusé quand le test le demande.
vi.mock("../fileDownload", () => ({
  downloadTextFile: (file: { filename: string }) => {
    if (view.downloadRefused) throw new Error("blob refusé");
    view.downloads.push(file.filename);
  },
}));

const { EXPORT_NOT_SAVED_MESSAGE } = await import("./prospectionCopy");
const {
  default: RightsSection,
  lookupRefreshInterval,
  LOOKUP_REFRESH_MAX,
} = await import("./RightsSection");

function mount() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RightsSection, { isOwner: true })
    )
  );
}

async function search(email = "personne@clinique.test") {
  fireEvent.change(screen.getByLabelText("Adresse de la personne"), {
    target: { value: email },
  });
  fireEvent.click(screen.getByRole("button", { name: "Rechercher" }));
  await screen.findByText(/Aucune donnée de prospection/);
}

const exportButton = () =>
  screen.getByRole("button", {
    name: "Exporter la réponse (JSON)",
  }) as HTMLButtonElement;

beforeEach(() => {
  view.found = null;
  view.lookup = null;
  view.lookupQueries = [];
  view.refetch = vi.fn();
  view.exported = [];
  view.downloads = [];
  view.downloadRefused = false;
  view.toasts = [];
});
afterEach(cleanup);

describe("robot jamais en service", () => {
  it("dit que la liste d'exclusion n'a pas été consultée, ne relit rien et exporte aussitôt", async () => {
    view.found = {
      email: "personne@clinique.test",
      contacts: [],
      pendingFiles: [],
      lookupReference: null,
      exclusionLookup: "robot_never_seen",
      robot: { presence: "never_seen", since: null },
    };
    mount();
    await search();

    expect(screen.getByText(RIGHTS_ROBOT_NEVER_SEEN_TEXT)).toBeTruthy();
    expect(document.body.textContent).not.toContain("une minute environ");
    expect(screen.queryByRole("button", { name: "Actualiser" })).toBeNull();
    expect(view.lookupQueries.every(query => !query.options.enabled)).toBe(
      true
    );
    expect(exportButton().disabled).toBe(false);
    fireEvent.click(exportButton());
    await waitFor(() =>
      expect(view.exported).toEqual([
        { email: "personne@clinique.test", lookupReference: null },
      ])
    );
    await waitFor(() => expect(view.downloads).toEqual(["donnees.json"]));
    expect(view.toasts).toEqual([
      ["success", "Réponse exportée. L'export est journalisé."],
    ]);
  });

  it("un fichier que le navigateur n'a pas pris n'est pas annoncé comme exporté (D3-04)", async () => {
    view.found = {
      email: "personne@clinique.test",
      contacts: [],
      pendingFiles: [],
      lookupReference: null,
      exclusionLookup: "robot_never_seen",
      robot: { presence: "never_seen", since: null },
    };
    view.downloadRefused = true;
    mount();
    await search();

    fireEvent.click(exportButton());
    await waitFor(() =>
      expect(view.toasts).toEqual([["error", EXPORT_NOT_SAVED_MESSAGE]])
    );
    expect(view.downloads).toEqual([]);
  });

  it("signale les fichiers déposés, pas encore traités, qui contiennent l'adresse", async () => {
    view.found = {
      email: "personne@clinique.test",
      contacts: [],
      pendingFiles: ["IMP-AAAAAAAAAAAA"],
      lookupReference: null,
      exclusionLookup: "robot_never_seen",
      robot: { presence: "never_seen", since: null },
    };
    mount();
    await search();

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(
      rightsPendingFilesText(["IMP-AAAAAAAAAAAA"])
    );
    expect(alert.textContent).toContain(
      "1 fichier déposé, pas encore traité, contient cette adresse (IMP-AAAAAAAAAAAA)"
    );
  });
});

describe("robot silencieux", () => {
  it("dit depuis quand il ne répond pas, sans promettre une minute, et pourquoi l'export attend", async () => {
    view.found = {
      email: "personne@clinique.test",
      contacts: [],
      pendingFiles: [],
      lookupReference: "RGT-AAAAAAAAAAAA",
      exclusionLookup: "requested",
      robot: { presence: "silent", since: "2026-12-28T13:05:00.000Z" },
    };
    view.lookup = {
      data: {
        state: "en_cours",
        suppressions: [],
        unreadable: false,
        robot: { presence: "silent", since: "2026-12-28T13:05:00.000Z" },
      },
    };
    mount();
    await search();

    expect(
      screen.getByText(
        "Liste d'exclusion : recherche RGT-AAAAAAAAAAAA en attente. Le robot de prospection ne répond pas depuis le 28/12/2026 14:05 (heure de Paris) : sa réponse viendra à son prochain passage."
      )
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("minute");
    expect(exportButton().disabled).toBe(true);
    const reason = screen.getByText(
      "L'export attend la réponse du robot sur la liste d'exclusion."
    );
    expect(exportButton().getAttribute("aria-describedby")).toBe(reason.id);
    fireEvent.click(screen.getByRole("button", { name: "Actualiser" }));
    expect(view.refetch).toHaveBeenCalledTimes(1);
  });
});

describe("robot en service", () => {
  it("garde la recherche en cours et l'export après la réponse", async () => {
    view.found = {
      email: "personne@clinique.test",
      contacts: [],
      pendingFiles: [],
      lookupReference: "RGT-AAAAAAAAAAAA",
      exclusionLookup: "requested",
      robot: { presence: "alive", since: null },
    };
    view.lookup = {
      data: {
        state: "traité",
        suppressions: [],
        unreadable: false,
        robot: null,
      },
    };
    mount();
    await search();

    expect(
      screen.getByText(
        "Liste d'exclusion : 0 inscription(s) de cette adresse trouvée(s)."
      )
    ).toBeTruthy();
    expect(exportButton().disabled).toBe(false);
    fireEvent.click(exportButton());
    await waitFor(() =>
      expect(view.exported).toEqual([
        {
          email: "personne@clinique.test",
          lookupReference: "RGT-AAAAAAAAAAAA",
        },
      ])
    );
  });
});

describe("relecture automatique de la réponse", () => {
  const pending = (presence: string): Lookup => ({
    state: "en_cours",
    suppressions: [],
    unreadable: false,
    robot: { presence, since: null },
  });

  it("toutes les 15 secondes tant que le robot est en service, 10 minutes au plus", () => {
    expect(lookupRefreshInterval(undefined, 0)).toBe(15_000);
    expect(lookupRefreshInterval(pending("alive") as never, 1)).toBe(15_000);
    expect(
      lookupRefreshInterval(pending("alive") as never, LOOKUP_REFRESH_MAX)
    ).toBe(false);
    expect(LOOKUP_REFRESH_MAX * 15_000).toBe(10 * 60_000);
  });

  it("jamais pour une réponse arrivée, ni pour un robot silencieux ou jamais vu", () => {
    expect(
      lookupRefreshInterval(
        { ...pending("alive"), state: "traité", robot: null } as never,
        1
      )
    ).toBe(false);
    expect(lookupRefreshInterval(pending("silent") as never, 1)).toBe(false);
    expect(lookupRefreshInterval(pending("never_seen") as never, 1)).toBe(
      false
    );
  });
});

describe("effacement : ce que dit la confirmation selon l'état du robot", () => {
  const erase = async () => {
    fireEvent.click(
      screen.getByLabelText(
        "Je confirme l'effacement des données de prospection de cette adresse"
      )
    );
    fireEvent.click(screen.getByRole("button", { name: "Effacer" }));
  };

  it("robot jamais vu : le robot effacera, à son premier passage après sa mise en service", async () => {
    view.found = {
      email: "personne@clinique.test",
      contacts: [],
      pendingFiles: [],
      lookupReference: null,
      exclusionLookup: "robot_never_seen",
      robot: { presence: "never_seen", since: null },
    };
    mount();
    await search();
    await erase();

    await waitFor(() =>
      expect(view.toasts).toEqual([
        [
          "success",
          "Effacement demandé : le robot effacera les données à son premier passage, après sa mise en service, et gardera l'empreinte de l'adresse dans la liste d'exclusion.",
        ],
      ])
    );
  });

  it("robot en service : le robot efface", async () => {
    view.found = {
      email: "personne@clinique.test",
      contacts: [],
      pendingFiles: [],
      lookupReference: "RGT-AAAAAAAAAAAA",
      exclusionLookup: "requested",
      robot: { presence: "alive", since: null },
    };
    view.lookup = {
      data: {
        state: "traité",
        suppressions: [],
        unreadable: false,
        robot: null,
      },
    };
    mount();
    await search();
    await erase();

    await waitFor(() =>
      expect(view.toasts).toEqual([
        [
          "success",
          "Effacement demandé : le robot efface les données et garde l'empreinte de l'adresse dans la liste d'exclusion.",
        ],
      ])
    );
  });
});
