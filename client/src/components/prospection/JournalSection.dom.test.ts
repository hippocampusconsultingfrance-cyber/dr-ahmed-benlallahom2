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

// Journal et sauvegarde de l'onglet Prospection, montés par React dans un
// DOM avec un faux tRPC : la sauvegarde des exclusions dit combien elle en
// contient (aucune, tant que le robot n'a rien inscrit) et que les
// oppositions qu'il n'a pas encore reprises n'y sont pas ; la tête du
// journal dit si le robot l'a relevée ou si c'est la tête actuelle.

type JournalFile = {
  filename: string;
  content: string;
  rows: number;
  brokenAt: number | null;
  nextFromSeq: number | null;
};

const view = vi.hoisted(() => ({
  backupRows: 0,
  /** Les parties du journal que le serveur rend, dans l'ordre des demandes. */
  journalParts: [] as JournalFile[],
  journalInputs: [] as unknown[],
  downloads: [] as string[],
  downloadRefused: false,
  toasts: [] as Array<[string, string]>,
}));

vi.mock("@/lib/trpc", async () => {
  const { useMutation } = await import("@tanstack/react-query");
  return {
    trpc: {
      admin: {
        prospection: {
          journal: {
            export: {
              useMutation: (options: object) =>
                useMutation({
                  mutationFn: async (input: unknown) => {
                    view.journalInputs.push(input);
                    return view.journalParts.shift();
                  },
                  ...options,
                }),
            },
          },
          exclusions: {
            export: {
              useMutation: (options: object) =>
                useMutation({
                  mutationFn: async () => ({
                    filename: "sauvegarde-exclusions-2026-12-29.csv",
                    content: "référence\r\n",
                    rows: view.backupRows,
                  }),
                  ...options,
                }),
            },
          },
        },
      },
    },
  };
});
// Le téléchargement commun du site (adresse gardée 40 s) ; refusé quand le test le demande.
vi.mock("../fileDownload", () => ({
  downloadTextFile: (file: { filename: string }) => {
    if (view.downloadRefused) throw new Error("blob refusé");
    view.downloads.push(file.filename);
  },
}));
vi.mock("sonner", () => ({
  toast: Object.fromEntries(
    ["success", "warning", "error", "info"].map(tone => [
      tone,
      (message: string) => view.toasts.push([tone, message]),
    ])
  ),
}));

const { default: JournalSection } = await import("./JournalSection");
const { EXPORT_NOT_SAVED_MESSAGE } = await import("./prospectionCopy");

type Head = { head: string; source: "daily_pass" | "live" } | null;

function mount(chainHead: Head = null) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(JournalSection, { chainHead })
    )
  );
}

beforeEach(() => {
  view.backupRows = 0;
  view.journalParts = [];
  view.journalInputs = [];
  view.downloads = [];
  view.downloadRefused = false;
  view.toasts = [];
});
afterEach(() => {
  cleanup();
});

describe("sauvegarde de la liste d'exclusion", () => {
  it.each([
    [0, "aucune exclusion"],
    [1, "1 exclusion"],
    [3, "3 exclusions"],
  ])(
    "dit le nombre d'exclusions sauvegardées rendu par le serveur (%i)",
    async (rows, count) => {
      view.backupRows = rows;
      mount();

      fireEvent.click(
        screen.getByRole("button", {
          name: "Sauvegarder la liste d'exclusion (CSV)",
        })
      );
      await waitFor(() =>
        expect(view.toasts).toEqual([
          [
            "success",
            `Sauvegarde des exclusions exportée (${count}) : rangez-la hors du site, avec les autres sauvegardes. Les oppositions que le robot n'a pas encore inscrites n'y figurent pas.`,
          ],
        ])
      );
      expect(view.downloads).toEqual(["sauvegarde-exclusions-2026-12-29.csv"]);
    }
  );
});

describe("un export n'est annoncé qu'une fois son fichier remis au navigateur (D3-04)", () => {
  const part = (overrides: Partial<JournalFile> = {}): JournalFile => ({
    filename: "journal-prospection.csv",
    content: "rang;date\r\n",
    rows: 5_000,
    brokenAt: null,
    nextFromSeq: 5_000,
    ...overrides,
  });
  const exportJournal = () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Exporter le journal (CSV)" })
    );

  it("sauvegarde des exclusions refusée par le navigateur : pas de succès, l'export est à relancer", async () => {
    view.downloadRefused = true;
    mount();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Sauvegarder la liste d'exclusion (CSV)",
      })
    );
    await waitFor(() =>
      expect(view.toasts).toEqual([["error", EXPORT_NOT_SAVED_MESSAGE]])
    );
    expect(view.downloads).toEqual([]);
  });

  it("journal par parties : la suite n'est proposée qu'après une partie remise ; une partie refusée se redemande", async () => {
    view.journalParts = [part(), part({ filename: "journal-apres-5000.csv" })];
    mount();

    exportJournal();
    await waitFor(() =>
      expect(view.toasts).toEqual([
        [
          "success",
          "Partie du journal exportée (5000 lignes), chaîne intacte : exportez la suite.",
        ],
      ])
    );
    expect(view.downloads).toEqual(["journal-prospection.csv"]);
    const next = screen.getByRole("button", {
      name: "Exporter la suite (après le rang 5000)",
    });

    // La deuxième partie n'arrive pas au navigateur : rien d'annoncé, la même suite reste proposée.
    view.downloadRefused = true;
    view.journalParts = [part({ nextFromSeq: 10_000 })];
    fireEvent.click(next);
    await waitFor(() => expect(view.toasts).toHaveLength(2));
    expect(view.toasts[1]).toEqual(["error", EXPORT_NOT_SAVED_MESSAGE]);
    expect(view.journalInputs).toEqual([{}, { fromSeq: 5_000 }]);
    expect(
      screen.getByRole("button", {
        name: "Exporter la suite (après le rang 5000)",
      })
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: "Exporter la suite (après le rang 10000)",
      })
    ).toBeNull();
  });

  it("une chaîne rompue est signalée même quand le fichier n'a pas été remis", async () => {
    view.downloadRefused = true;
    view.journalParts = [part({ brokenAt: 42, nextFromSeq: null })];
    mount();

    exportJournal();
    await waitFor(() =>
      expect(view.toasts).toEqual([
        ["error", EXPORT_NOT_SAVED_MESSAGE],
        [
          "error",
          "Chaîne du journal rompue au rang 42. Déclenchez l'arrêt général et voyez la procédure d'exploitation.",
        ],
      ])
    );
  });
});

describe("tête du journal", () => {
  it("relevée par le robot, tête actuelle faute de relevé, ou journal vide", () => {
    mount({ head: "0123456789abcdef", source: "daily_pass" });
    expect(screen.getByText(/^Tête de chaîne/).textContent).toBe(
      "Tête de chaîne relevée par le robot : 0123456789abcdef"
    );
    cleanup();

    mount({ head: "fedcba9876543210", source: "live" });
    expect(screen.getByText(/^Tête de chaîne/).textContent).toBe(
      "Tête de chaîne actuelle (le robot ne l'a pas encore relevée) : fedcba9876543210"
    );
    cleanup();

    mount(null);
    expect(screen.getByText(/^Tête de chaîne/).textContent).toBe(
      "Tête de chaîne : —"
    );
  });
});
