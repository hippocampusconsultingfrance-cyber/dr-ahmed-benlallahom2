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

const view = vi.hoisted(() => ({
  backupRows: 0,
  downloads: [] as string[],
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
                useMutation({ mutationFn: async () => ({}), ...options }),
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
vi.mock("./prospectionCopy", async importOriginal => ({
  ...(await importOriginal<typeof import("./prospectionCopy")>()),
  downloadText: (filename: string) => view.downloads.push(filename),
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
  view.downloads = [];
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
