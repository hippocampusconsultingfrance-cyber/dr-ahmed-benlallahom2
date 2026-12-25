// @vitest-environment happy-dom
import { createElement, useEffect } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// REC-6 — le coffre de l’espace candidat monté par React dans un DOM : pendant
// un envoi, « Envoyer » ne repart pas avec le même jeton anti-robot, que
// Cloudflare n’accepte qu’une fois ; après un refus, le défi est relancé et le
// prochain envoi part avec un jeton neuf ; le refus anti-robot du serveur est
// dit dans la langue de la page.

const view = vi.hoisted(() => ({
  language: "fr" as "fr" | "en" | "de" | "zh",
  challenges: 0,
}));

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: view.language }),
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/candidate/portal", () => undefined],
  Link: ({ href, children }: { href: string; children: unknown }) =>
    createElement("a", { href }, children as never),
}));
vi.mock("@/lib/trpc", () => {
  const query = (data: unknown) => () => ({
    data,
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: vi.fn(),
  });
  const mutation = () => ({ mutate: vi.fn(), isPending: false });
  return {
    trpc: {
      useUtils: () => ({
        candidatePortal: {
          invalidate: vi.fn(),
          me: { setData: vi.fn(), invalidate: vi.fn() },
          documents: { invalidate: vi.fn(async () => undefined) },
          sessions: { invalidate: vi.fn() },
        },
      }),
      candidatePortal: {
        me: { useQuery: query({ id: 7, firstName: "Vera" }) },
        documents: { useQuery: query([]) },
        sessions: { useQuery: query([]) },
        logout: { useMutation: mutation },
        revokeSession: { useMutation: mutation },
        revokeAllSessions: { useMutation: mutation },
      },
    },
  };
});
// Each challenge solved gives its own token, as Cloudflare's widget does once mounted.
vi.mock("@/components/TurnstileWidget", () => ({
  TurnstileWidget: ({
    onToken,
  }: {
    onToken: (token: string | null) => void;
  }) => {
    useEffect(() => {
      view.challenges += 1;
      onToken(`turnstile-token-number-${view.challenges}`);
    }, [onToken]);
    return null;
  },
}));

const { default: CandidatePortalPage, candidatePortalCopy } = await import(
  "./CandidatePortalPage"
);
const languages = ["fr", "en", "de", "zh"] as const;

type Deferred = {
  body: FormData;
  resolve: (response: Response) => void;
};
let requests: Deferred[];

function mount(language: (typeof languages)[number]) {
  view.language = language;
  const utils = render(createElement(CandidatePortalPage));
  const copy = candidatePortalCopy[language];
  // The type is chosen through the native <select> Radix keeps in the form.
  const nativeSelect = utils.container.querySelector("select")!;
  fireEvent.change(nativeSelect, { target: { value: "diploma" } });
  fireEvent.change(utils.container.querySelector("#candidate-document-file")!, {
    target: {
      files: [
        new File(["%PDF-1.7 diploma"], "diplome.pdf", {
          type: "application/pdf",
        }),
      ],
    },
  });
  const send = () =>
    screen.getByRole("button", { name: copy.upload }) as HTMLButtonElement;
  const message = () =>
    utils.container.querySelector("#candidate-document-upload-message")!
      .textContent;
  return { copy, send, message };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  view.challenges = 0;
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>(resolve =>
          requests.push({ body: init.body as FormData, resolve })
        )
    )
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("REC-6 — envoi d’un document au coffre", () => {
  it("désactive « Envoyer » pendant l’envoi : un second clic ne renvoie pas le même jeton", async () => {
    const { copy, send, message } = mount("fr");
    expect(send().disabled).toBe(false);

    fireEvent.click(send());
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.get("turnstileToken")).toBe(
      "turnstile-token-number-1"
    );
    expect(requests[0]!.body.get("category")).toBe("diploma");
    expect(message()).toBe(copy.uploading);
    expect(send().disabled).toBe(true);

    // A second click, and a submit by Enter, while the first upload runs.
    fireEvent.click(send());
    fireEvent.submit(send().form!);
    expect(requests).toHaveLength(1);

    await act(async () => requests[0]!.resolve(json(201, { success: true })));
    expect(message()).toBe(copy.uploadSuccess);
    // The token is spent: a new challenge gives the next upload its own.
    expect(view.challenges).toBe(2);
    expect(send().disabled).toBe(false);
  });

  it.each(languages)(
    "dit le refus anti-robot dans la langue de la page et relance le défi, pour un envoi avec un jeton neuf (%s)",
    async language => {
      const { copy, send, message } = mount(language);

      fireEvent.click(send());
      await act(async () =>
        requests[0]!.resolve(
          json(400, {
            error:
              "La vérification de sécurité doit être renouvelée avant l’envoi.",
            code: "candidate_document_security_check_required",
          })
        )
      );

      expect(message()).toBe(copy.securityCheckRefused);
      expect(copy.securityCheckRefused).not.toBe(copy.uploadError);
      expect(view.challenges).toBe(2);
      expect(send().disabled).toBe(false);

      fireEvent.click(send());
      expect(requests).toHaveLength(2);
      expect(requests[1]!.body.get("turnstileToken")).toBe(
        "turnstile-token-number-2"
      );
    }
  );

  // A new challenge would not lift the hour's limit, nor a check Cloudflare
  // could not judge: the page says when to try again instead.
  it.each(
    languages.flatMap(language => [
      {
        language,
        status: 429,
        body: {
          error: "Trop d’envois en peu de temps. Réessayez dans une heure.",
          code: "candidate_document_rate_limited",
        },
        copyKey: "uploadRateLimited" as const,
      },
      {
        language,
        status: 503,
        body: {
          error:
            "La vérification de sécurité est momentanément indisponible. Votre document n’a pas été envoyé : réessayez dans quelques minutes.",
          code: "candidate_document_security_check_unavailable",
        },
        copyKey: "securityCheckUnavailable" as const,
      },
    ])
  )(
    "dit la limite d’envois ou la vérification indisponible sans demander de renouveler l’anti-robot ($language, $body.code)",
    async ({ language, status, body, copyKey }) => {
      const { copy, send, message } = mount(language);

      fireEvent.click(send());
      await act(async () => requests[0]!.resolve(json(status, body)));

      expect(message()).toBe(copy[copyKey]);
      expect(copy[copyKey]).not.toBe(copy.securityCheckRefused);
      expect(copy[copyKey]).not.toBe(copy.uploadError);
      expect(send().disabled).toBe(false);
    }
  );
});
