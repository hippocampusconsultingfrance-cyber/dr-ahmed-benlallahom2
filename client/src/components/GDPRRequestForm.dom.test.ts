// @vitest-environment happy-dom
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Demande RGPD montée par React dans un DOM, avec le vrai widget Turnstile et
// un faux Cloudflare : après une erreur du serveur, un nouveau défi remplace
// celui dont le jeton a servi et la demande saisie repart sans recharger la
// page (PUB-3) ; un double clic n’envoie qu’une demande (RUN-2) ; une adresse
// que le serveur refuserait est signalée sous le champ avant l’envoi, et la
// description montre la limite du serveur (PUB-2, RUN-3).

type Challenge = {
  callback: (token: string) => void;
  "expired-callback": () => void;
};
type Language = "fr" | "en" | "de" | "zh";
const view = vi.hoisted(() => ({
  language: "fr" as "fr" | "en" | "de" | "zh",
  submit: vi.fn(),
  toasts: [] as string[],
}));

vi.mock("@/contexts/LanguageContext", async () => {
  const contents = {
    fr: (await import("@/data/content-fr")).contentFr,
    en: (await import("@/data/content-en")).contentEn,
    de: (await import("@/data/content-de")).contentDe,
    zh: (await import("@/data/content-zh")).contentZh,
  };
  return {
    useLanguage: () => ({
      language: view.language,
      content: contents[view.language],
    }),
  };
});
vi.mock("@/lib/trpc", async () => {
  const { useMutation } = await import("@tanstack/react-query");
  return {
    trpc: {
      gdpr: {
        submit: {
          useMutation: (options: object) =>
            useMutation({
              mutationFn: (input: unknown) => view.submit(input),
              ...options,
            }),
        },
        confirmEmail: { useMutation: () => ({}) },
      },
    },
  };
});
vi.mock("sonner", () => ({
  toast: {
    success: (message: string) => view.toasts.push(message),
    error: (message: string) => view.toasts.push(message),
  },
}));

const {
  default: GDPRRequestForm,
  gdprFieldIds,
  gdprRequestCopy,
} = await import("./GDPRRequestForm");
const contents = {
  fr: (await import("@/data/content-fr")).contentFr,
  en: (await import("@/data/content-en")).contentEn,
  de: (await import("@/data/content-de")).contentDe,
  zh: (await import("@/data/content-zh")).contentZh,
};

let challenges: Challenge[];

function mount() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(GDPRRequestForm)
    )
  );
}
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const sendButton = () =>
  screen.getByRole("button", {
    name: contents[view.language].gdpr.form.send,
  });
const DESCRIPTION = "Je souhaite accéder aux données me concernant.";

/** The request filled as a person would, with the given address, the anti-bot check solved with `token`. */
async function fillRequest(email: string, token = "first-token") {
  mount();
  await waitFor(() => expect(challenges).toHaveLength(1));
  fireEvent.change(field(gdprFieldIds.name), {
    target: { value: "Jeanne Martin" },
  });
  fireEvent.change(field(gdprFieldIds.email), { target: { value: email } });
  fireEvent.change(field(gdprFieldIds.description), {
    target: { value: DESCRIPTION },
  });
  challenges[0]!.callback(token);
  await waitFor(() => expect(sendButton()).toHaveProperty("disabled", false));
}

beforeEach(() => {
  challenges = [];
  view.language = "fr";
  view.submit = vi.fn(async () => ({
    success: true,
    trackingId: "G1234567890AB",
  }));
  view.toasts = [];
  vi.stubEnv("VITE_TURNSTILE_SITE_KEY", "test-site-key");
  // Cloudflare's script is already on the page: the widget renders its challenge through this API.
  const script = document.createElement("script");
  script.id = "cloudflare-turnstile-script";
  document.head.appendChild(script);
  window.turnstile = {
    render: (_element, options) => {
      challenges.push(options);
      return `widget-${challenges.length}`;
    },
    remove: vi.fn(),
    reset: vi.fn(),
  };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
  delete window.turnstile;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("demande RGPD et vérification anti-robot (navigateur simulé)", () => {
  it("après une erreur du serveur, rend un nouveau défi et renvoie la demande saisie avec son nouveau jeton, sans recharger la page (PUB-3)", async () => {
    const copy = gdprRequestCopy.fr;
    // The server checks the token first, then fails further on (a database error): that token is used up.
    view.submit = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Texte français écrit par le serveur."), {
          data: { code: "INTERNAL_SERVER_ERROR" },
        })
      )
      .mockResolvedValueOnce({ success: true, trackingId: "G1234567890AB" });
    await fillRequest("jeanne@example.test");
    fireEvent.click(sendButton());

    expect((await screen.findByRole("alert")).textContent).toBe(copy.error);
    expect(view.toasts).toEqual([copy.error]);
    await waitFor(() => expect(challenges).toHaveLength(2));
    expect(window.turnstile!.remove).toHaveBeenCalledWith("widget-1");
    // Nothing leaves with the used token: sending waits for the new challenge.
    expect(sendButton()).toHaveProperty("disabled", true);
    fireEvent.submit(field(gdprFieldIds.name).form!);
    expect(view.submit).toHaveBeenCalledTimes(1);
    // What was typed is still there.
    expect(field(gdprFieldIds.email).value).toBe("jeanne@example.test");
    expect(field(gdprFieldIds.description).value).toBe(DESCRIPTION);

    challenges[1]!.callback("second-token");
    await waitFor(() => expect(sendButton()).toHaveProperty("disabled", false));
    fireEvent.click(sendButton());

    expect(await screen.findByText(copy.received)).toBeTruthy();
    expect(view.submit.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ turnstileToken: "first-token" }),
      expect.objectContaining({
        name: "Jeanne Martin",
        email: "jeanne@example.test",
        requestType: "access",
        description: DESCRIPTION,
        turnstileToken: "second-token",
        language: "fr",
      }),
    ]);
  });

  it("n’envoie qu’une demande sur un double clic, puis en accepte une autre une fois la première partie (RUN-2)", async () => {
    let answer: (value: unknown) => void = () => undefined;
    view.submit = vi.fn(
      () =>
        new Promise(resolve => {
          answer = resolve;
        })
    );
    await fillRequest("jeanne@example.test");

    // Two clicks on the button before React renders it disabled.
    const button = sendButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(view.submit).toHaveBeenCalled());
    await act(async () => answer({ success: true, trackingId: "G1" }));

    expect(await screen.findByText(gdprRequestCopy.fr.received)).toBeTruthy();
    expect(view.submit).toHaveBeenCalledTimes(1);
    expect(view.toasts).toEqual([gdprRequestCopy.fr.submitted]);

    // The first one answered, another request leaves with the new challenge's token.
    fireEvent.click(
      screen.getByRole("button", { name: gdprRequestCopy.fr.another })
    );
    await waitFor(() => expect(challenges).toHaveLength(2));
    fireEvent.change(field(gdprFieldIds.name), {
      target: { value: "Jeanne Martin" },
    });
    fireEvent.change(field(gdprFieldIds.email), {
      target: { value: "jeanne@example.test" },
    });
    challenges[1]!.callback("second-token");
    await waitFor(() => expect(sendButton()).toHaveProperty("disabled", false));
    fireEvent.click(sendButton());
    await waitFor(() => expect(view.submit).toHaveBeenCalledTimes(2));
    expect(view.submit.mock.calls[1]![0]).toMatchObject({
      turnstileToken: "second-token",
    });
  });
});

describe("demande RGPD : adresse email et longueur de la description (PUB-2, RUN-3)", () => {
  it.each(["fr", "en", "de", "zh"] as const)(
    "signale sous le champ, avant l’envoi, une adresse sans domaine complet que le navigateur laisse passer (%s)",
    async (language: Language) => {
      view.language = language;
      const copy = gdprRequestCopy[language];
      await fillRequest("jean.dupont@gmail");
      // The browser's own check lets it through: only the page can stop it.
      expect(field(gdprFieldIds.email).checkValidity()).toBe(true);
      fireEvent.click(sendButton());

      const error = await screen.findByText(copy.invalidEmail);
      expect(error.getAttribute("role")).toBe("alert");
      expect(field(gdprFieldIds.email).getAttribute("aria-invalid")).toBe(
        "true"
      );
      expect(field(gdprFieldIds.email).getAttribute("aria-describedby")).toBe(
        error.id
      );
      expect(document.activeElement).toBe(field(gdprFieldIds.email));
      expect(view.submit).not.toHaveBeenCalled();

      // Corrected, the request leaves with the token the refusal did not use.
      fireEvent.change(field(gdprFieldIds.email), {
        target: { value: "jean.dupont@gmail.com" },
      });
      expect(screen.queryByText(copy.invalidEmail)).toBeNull();
      fireEvent.click(sendButton());
      expect(await screen.findByText(copy.received)).toBeTruthy();
      expect(view.submit).toHaveBeenCalledWith(
        expect.objectContaining({
          email: "jean.dupont@gmail.com",
          turnstileToken: "first-token",
        })
      );
    }
  );

  it("dit, en français, quelle adresse saisir", () => {
    expect(gdprRequestCopy.fr.invalidEmail).toBe(
      "Saisissez une adresse email complète, par exemple nom@exemple.fr."
    );
    expect(gdprRequestCopy.en.invalidEmail).toBe(
      "Enter a complete email address, for example name@example.com."
    );
  });

  it("signale aussi le champ quand le serveur refuse l’adresse, avec le motif traduit", async () => {
    view.submit = vi.fn(async () => {
      throw Object.assign(new Error("Texte français écrit par le serveur."), {
        data: { code: "BAD_REQUEST", reason: "invalid_email" },
      });
    });
    await fillRequest("jeanne@example.test");
    fireEvent.click(sendButton());

    expect(
      await screen.findByText(gdprRequestCopy.fr.invalidEmail)
    ).toBeTruthy();
    expect(field(gdprFieldIds.email).getAttribute("aria-invalid")).toBe("true");
    expect(view.toasts).toEqual([gdprRequestCopy.fr.refusals.invalid_email]);
  });

  it.each([
    ["fr", "0 / 5 000 caractères", "4 999 / 5 000 caractères"],
    ["zh", "0 / 5,000 个字符", "4,999 / 5,000 个字符"],
  ] as const)(
    "limite la description aux 5 000 caractères que le serveur accepte, avec un compteur lié au champ (%s)",
    (language, empty, almostFull) => {
      view.language = language;
      mount();
      const description = field(
        gdprFieldIds.description
      ) as unknown as HTMLTextAreaElement;
      const count = () =>
        document.getElementById(description.getAttribute("aria-describedby")!);
      expect(description.maxLength).toBe(5000);
      expect(count()?.textContent).toBe(empty);

      fireEvent.change(description, { target: { value: "a".repeat(4999) } });
      expect(count()?.textContent).toBe(almostFull);
    }
  );

  it("arrête le nom et le téléphone aux 255 et 50 caractères que le serveur accepte, qu’il refuserait au-delà", () => {
    mount();
    expect(field(gdprFieldIds.name).maxLength).toBe(255);
    expect(field(gdprFieldIds.phone).maxLength).toBe(50);
  });
});
