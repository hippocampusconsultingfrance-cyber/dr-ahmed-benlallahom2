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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  importRefusalLabel,
  importsRobotAbsentNotice,
} from "@shared/prospection/labels";

// « Sources et imports » : les conditions enregistrées et le libellé public
// de chaque source sont lisibles, et « Conditions vérifiées » n'est à portée
// qu'à côté d'elles (D3-06) ; le formulaire dit, avant l'envoi, qu'un
// fichier de données serait refusé tant que le robot n'est pas en service
// (D5-01) ; un fichier qui n'est pas en UTF-8 est refusé dans le navigateur
// (D5-02) ; un dépôt encore « déposé » s'annule, après confirmation.

type Robot = { presence: string; since: string | null };
const view = vi.hoisted(() => ({
  robot: { presence: "alive", since: null } as Robot,
  files: [] as unknown[],
  sources: [] as unknown[],
  reviewed: [] as unknown[],
  uploaded: [] as unknown[],
  cancelled: [] as unknown[],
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
  const query = (data: () => unknown) => ({
    useQuery: () => ({
      data: data(),
      error: null,
      isFetching: false,
      refetch: vi.fn(),
    }),
  });
  return {
    trpc: {
      useUtils: () => ({
        admin: {
          prospection: {
            sources: { list: { invalidate: vi.fn() } },
            imports: { list: { invalidate: vi.fn() } },
          },
        },
      }),
      admin: {
        prospection: {
          sources: {
            list: query(() => view.sources),
            add: mutation(() => ({ reference: "SRC-BBBBBBBBBBBB" })),
            verifyTerms: mutation(input => {
              view.reviewed.push(input);
              return { ok: true };
            }),
          },
          imports: {
            list: query(() => ({ files: view.files, robot: view.robot })),
            upload: mutation(input => {
              view.uploaded.push(input);
              return { reference: "IMP-AAAAAAAAAAAA" };
            }),
            cancel: mutation(input => {
              view.cancelled.push(input);
              return { cancelled: true };
            }),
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

const { default: SourcesImportsSection } =
  await import("./SourcesImportsSection");

function mount() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(SourcesImportsSection, { isOwner: true })
    )
  );
}

const SOURCE = {
  id: 1,
  reference: "SRC-AAAAAAAAAAAA",
  name: "Annuaire des établissements",
  kind: "official_list",
  publicLabel: "Annuaire public des établissements de santé",
  licenseTerms: "Licence ouverte 2.0 : réutilisation libre, citer la source.",
  termsOk: false,
  termsReviewedAt: null,
};

const sendButton = () =>
  screen.getByRole("button", {
    name: "Envoyer le fichier",
  }) as HTMLButtonElement;
const kindSelect = () => screen.getByLabelText("Contenu") as HTMLSelectElement;

/** Envoyer le formulaire (le DOM de test ne voit pas le fichier posé à la main comme rempli). */
const submit = () => fireEvent.submit(sendButton().closest("form")!);

function chooseFile(bytes: Uint8Array<ArrayBuffer>) {
  const input = screen.getByLabelText("Fichier") as HTMLInputElement;
  const file = new File([bytes], "liste.csv", { type: "text/csv" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  fireEvent.change(input);
}

beforeEach(() => {
  view.robot = { presence: "alive", since: null };
  view.files = [];
  view.sources = [SOURCE];
  view.reviewed = [];
  view.uploaded = [];
  view.cancelled = [];
  view.toasts = [];
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("sources", () => {
  it("montre le libellé public et les conditions enregistrées ; « Conditions vérifiées » est à côté d'elles", async () => {
    mount();
    expect(
      screen.getByText(
        "Libellé montré aux personnes (provenance) : Annuaire public des établissements de santé"
      )
    ).toBeTruthy();
    const terms = screen.getByText(SOURCE.licenseTerms);
    const details = terms.closest("details")!;
    expect(within(details).getByText("Conditions enregistrées")).toBeTruthy();
    const verify = within(details).getByRole("button", {
      name: "Conditions vérifiées",
    });
    fireEvent.click(verify);
    await waitFor(() =>
      expect(view.reviewed).toEqual([
        { reference: "SRC-AAAAAAAAAAAA", termsOk: true },
      ])
    );
  });
});

describe("import pendant que le robot n'est pas en service", () => {
  it("le dit avant l'envoi et garde l'envoi inactif pour un fichier de données ; la sauvegarde des exclusions reste possible", () => {
    view.robot = { presence: "never_seen", since: null };
    mount();
    const notice = importsRobotAbsentNotice("never_seen", null);
    expect(screen.getByText(notice)).toBeTruthy();
    expect(notice).toContain("resteraient en clair dans la base");
    fireEvent.change(screen.getByLabelText("Source"), {
      target: { value: SOURCE.reference },
    });
    chooseFile(new TextEncoder().encode("source;nom;type;pays\n"));
    expect(sendButton().disabled).toBe(true);

    fireEvent.change(kindSelect(), { target: { value: "exclusion_backup" } });
    expect(screen.queryByText(notice)).toBeNull();
    chooseFile(new TextEncoder().encode("portée;empreinte;motif;origine\n"));
    expect(sendButton().disabled).toBe(false);
  });

  it("dit depuis quand un robot silencieux ne répond pas", () => {
    view.robot = { presence: "silent", since: "2026-12-28T13:05:00.000Z" };
    mount();
    expect(
      screen.getByText(
        importsRobotAbsentNotice("silent", "2026-12-28T13:05:00.000Z")
      ).textContent
    ).toContain(
      "Le robot de prospection ne répond pas depuis le 28/12/2026 14:05 (heure de Paris)."
    );
  });
});

describe("encodage du fichier", () => {
  it("refuse dans le navigateur un fichier qui n'est pas en UTF-8, sans l'envoyer", async () => {
    mount();
    fireEvent.change(kindSelect(), { target: { value: "exclusion_backup" } });
    // « portée » en Windows-1252 : l'octet 0xE9 seul n'est pas de l'UTF-8.
    chooseFile(
      Uint8Array.from([
        ...new TextEncoder().encode("port"),
        0xe9,
        ...new TextEncoder().encode("e;empreinte;motif;origine\n"),
      ])
    );
    submit();
    expect((await screen.findByRole("alert")).textContent).toBe(
      importRefusalLabel("csv_not_utf8")
    );
    expect(view.uploaded).toEqual([]);
  });

  it("envoie un fichier UTF-8 accentué, sa marque d'ordre des octets retirée", async () => {
    mount();
    fireEvent.change(kindSelect(), { target: { value: "exclusion_backup" } });
    chooseFile(
      new TextEncoder().encode("\uFEFFportée;empreinte;motif;origine\n")
    );
    submit();
    await waitFor(() =>
      expect(view.uploaded).toEqual([
        {
          kind: "exclusion_backup",
          sourceReference: null,
          csvText: "portée;empreinte;motif;origine\n",
          override: undefined,
        },
      ])
    );
  });
});

describe("annuler un dépôt", () => {
  const FILE = {
    reference: "IMP-AAAAAAAAAAAA",
    kind: "contacts",
    status: "uploaded",
    rowCount: null,
    acceptedCount: null,
    refusedCount: null,
    refusalSummary: {},
    uploadedAt: "2026-12-28T10:00:00.000Z",
    processedAt: null,
    source: "Annuaire public",
  };

  it("annule un fichier encore déposé après confirmation, et rien sans elle", async () => {
    view.files = [FILE];
    mount();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Annuler le dépôt" }));
    expect(confirm).toHaveBeenCalledWith(
      "Annuler le dépôt IMP-AAAAAAAAAAAA ? Le texte du fichier sera effacé de la base et rien ne sera importé."
    );
    expect(view.cancelled).toEqual([]);
    confirm.mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Annuler le dépôt" }));
    await waitFor(() =>
      expect(view.cancelled).toEqual([{ reference: "IMP-AAAAAAAAAAAA" }])
    );
    await waitFor(() =>
      expect(view.toasts).toEqual([
        [
          "success",
          "Dépôt IMP-AAAAAAAAAAAA annulé : le texte du fichier est effacé, rien n'a été importé.",
        ],
      ])
    );
  });

  it("montre un dépôt annulé comme tel, sans bouton ; un fichier traité n'a pas de bouton", () => {
    view.files = [
      {
        ...FILE,
        status: "refused",
        rowCount: 0,
        acceptedCount: 0,
        refusedCount: 0,
        refusalSummary: { import_cancelled: 1 },
        processedAt: "2026-12-28T11:00:00.000Z",
      },
      {
        ...FILE,
        reference: "IMP-BBBBBBBBBBBB",
        status: "done",
        processedAt: "2026-12-28T11:00:00.000Z",
      },
    ];
    mount();
    expect(
      screen.getByText(
        "Dépôt annulé le 28/12/2026 12:00 (heure de Paris) : texte du fichier effacé, rien n'a été importé."
      )
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Annuler le dépôt" })
    ).toBeNull();
  });
});
