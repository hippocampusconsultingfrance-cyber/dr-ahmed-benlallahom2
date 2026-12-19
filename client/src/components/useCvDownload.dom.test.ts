// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SEC-3 — bouton « CV » de l’admin, monté par React avec un faux tRPC : l’onglet
// est ouvert par le clic lui-même, avant la réponse du serveur, puis envoyé
// vers le lien signé qu’il rend. Ouvert seulement après cet aller-retour, hors
// du geste de l’administrateur, le bloqueur de fenêtres de Safari pouvait
// l’arrêter sans rien dire.

type Answer = {
  resolve: (value: { url: string; fileName: string }) => void;
  reject: (error: Error) => void;
};
const view = vi.hoisted(() => ({
  answers: [] as Answer[],
  inputs: [] as unknown[],
  toasts: [] as string[],
}));

vi.mock("@/lib/trpc", async () => {
  const { useMutation } = await import("@tanstack/react-query");
  return {
    trpc: {
      admin: {
        recruitment: {
          getDownloadUrl: {
            useMutation: (options: object) =>
              useMutation({
                mutationFn: (input: unknown) => {
                  view.inputs.push(input);
                  return new Promise<{ url: string; fileName: string }>(
                    (resolve, reject) => view.answers.push({ resolve, reject })
                  );
                },
                ...options,
              }),
          },
        },
      },
    },
  };
});
vi.mock("sonner", () => ({
  toast: { error: (message: string) => view.toasts.push(message) },
}));

const { useCvDownload } = await import("./useCvDownload");

const SIGNED_URL =
  "https://store.private.blob.vercel-storage.com/recruitment/cv.pdf?token=signed";

function mountHook() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return renderHook(() => useCvDownload(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  });
}

function fakeTab() {
  return {
    opener: window as unknown,
    closed: false,
    location: { replace: vi.fn() },
    close: vi.fn(),
  };
}

beforeEach(() => {
  view.answers = [];
  view.inputs = [];
  view.toasts = [];
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SEC-3 — CV ouvert depuis l’admin", () => {
  it("ouvre l’onglet pendant le clic, sans lien vers le tableau de bord, puis l’envoie vers le lien signé", async () => {
    const tab = fakeTab();
    const open = vi
      .spyOn(window, "open")
      .mockReturnValue(tab as unknown as Window);
    const { result } = mountHook();

    act(() => result.current.mutate({ id: 42 }));

    // Opened at once, in the click: the server has not answered yet.
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(view.inputs).toEqual([{ id: 42 }]));

    await act(async () =>
      view.answers[0]!.resolve({ url: SIGNED_URL, fileName: "cv.pdf" })
    );
    expect(tab.location.replace).toHaveBeenCalledWith(SIGNED_URL);
    expect(open).toHaveBeenCalledTimes(1);
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("ferme l’onglet et dit pourquoi quand le serveur refuse", async () => {
    const tab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const { result } = mountHook();

    act(() => result.current.mutate({ id: 42 }));
    await vi.waitFor(() => expect(view.answers).toHaveLength(1));
    await act(async () =>
      view.answers[0]!.reject(
        new Error("Le CV de cette candidature n’est pas disponible.")
      )
    );

    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(view.toasts).toEqual([
      "Le CV de cette candidature n’est pas disponible.",
    ]);
  });

  it("n’ouvre rien derrière l’administrateur s’il a fermé l’onglet entre-temps", async () => {
    const tab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click");
    const { result } = mountHook();

    act(() => result.current.mutate({ id: 42 }));
    tab.closed = true;
    await vi.waitFor(() => expect(view.answers).toHaveLength(1));
    await act(async () =>
      view.answers[0]!.resolve({ url: SIGNED_URL, fileName: "cv.pdf" })
    );

    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it("garde le lien d’avant quand aucun onglet n’a pu s’ouvrir pendant le clic", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const links: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      links.push(this);
    });
    const { result } = mountHook();

    act(() => result.current.mutate({ id: 42 }));
    await vi.waitFor(() => expect(view.answers).toHaveLength(1));
    await act(async () =>
      view.answers[0]!.resolve({ url: SIGNED_URL, fileName: "cv.pdf" })
    );

    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe(SIGNED_URL);
    expect(links[0]!.target).toBe("_blank");
    expect(links[0]!.rel).toBe("noopener noreferrer");
  });
});
