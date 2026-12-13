import { type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  elementsOf,
  renderStateful,
  resetStatefulHooks,
} from "@/testing/statefulRender";

// Question santé refusée par le serveur pour les caractères d’un champ
// (INTL-05) : la page dit de retaper ce texte, dans sa langue, au lieu de
// « vérifiez les champs et la vérification de sécurité », et n’entoure pas
// l’anti-robot, qui n’y est pour rien. De même pour le quatrième envoi en
// 24 h depuis une connexion avec une adresse (PUB-1) ; une question trop
// courte dit le minimum et sa longueur, avec un compteur sous le champ (RUN-4).

vi.mock("react", async importOriginal =>
  (await import("@/testing/statefulRender")).withStatefulHooks(
    await importOriginal()
  )
);

type MutationOptions = {
  onError: (error: {
    data?: { code?: string; reason?: string } | null;
  }) => void;
  onSettled: () => void;
};
const state = vi.hoisted(() => ({
  language: "fr" as "fr" | "en" | "de" | "zh",
  mutate: vi.fn(),
  options: null as MutationOptions | null,
}));
vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({
    language: state.language,
    content: { hero: { bookConsultation: "Réserver" } },
  }),
}));
vi.mock("@/components/Navigation", () => ({ default: () => null }));
vi.mock("@/components/Footer", () => ({ default: () => null }));
vi.mock("@/components/SEOHead", () => ({ SEOHead: () => null }));
vi.mock("@/components/TurnstileWidget", () => ({
  TurnstileWidget: function TurnstileWidget() {
    return null;
  },
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    medicalQuestions: {
      published: { useQuery: () => ({ isLoading: false, data: [] }) },
      submit: {
        useMutation: (options: MutationOptions) => {
          state.options = options;
          return { isPending: false, mutate: state.mutate };
        },
      },
    },
  },
}));

const { default: MedicalQuestionsPage } = await import(
  "./MedicalQuestionsPage"
);
const { TurnstileWidget } = await import("@/components/TurnstileWidget");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the props of any element of the tree, read and called as each test needs
type Element = { type: unknown; props: Record<string, any> };
const elements = () =>
  elementsOf(
    renderStateful(MedicalQuestionsPage as () => ReactElement)
  ) as Element[];
const byId = (id: string) =>
  elements().find(element => element.props.id === id)!;
const consents = () =>
  elements().filter(
    element =>
      typeof element.type === "function" &&
      (element.type as { name: string }).name === "Consent"
  );
const alertText = () =>
  elements().find(element => element.props.role === "alert")?.props.children ??
  null;
const challengeFramed = () =>
  elements().some(
    element =>
      typeof element.props.className === "string" &&
      element.props.className.includes("border-destructive/50")
  );

/** Fills and sends the question as a patient would, the security check solved. */
function sendQuestion(
  email = "jeanne@test.local",
  question = "Puis-je garder mes lunettes jusqu’au bloc opératoire ?"
) {
  byId("medical-question-firstName").props.onChange("Jeanne");
  byId("medical-question-lastName").props.onChange("Martin");
  byId("medical-question-email").props.onChange(email);
  byId("medical-question-phone").props.onChange("+33 6 12 34 56 78");
  byId("medical-question-text").props.onChange({
    target: { value: question },
  });
  consents()[0]!.props.onChange(true);
  consents()[2]!.props.onChange(true);
  elements()
    .find(element => element.type === TurnstileWidget)!
    .props.onToken("single-use-token");
  elements()
    .find(element => element.type === "form")!
    .props.onSubmit({ preventDefault: vi.fn() });
}

beforeEach(() => {
  state.mutate.mockClear();
  state.options = null;
  vi.stubGlobal("window", { requestAnimationFrame: vi.fn() });
  vi.stubGlobal("document", { getElementById: () => ({ focus: vi.fn() }) });
});
afterEach(() => {
  resetStatefulHooks();
  vi.unstubAllGlobals();
});

describe("question santé refusée pour les caractères d’un champ (INTL-05)", () => {
  it.each([
    [
      "fr",
      "Un champ contient un saut de ligne ou un caractère invisible qui n’y est pas accepté, souvent laissé par un copier-coller : retapez ce texte au clavier, puis renvoyez le formulaire.",
    ],
    [
      "en",
      "A field contains a line break or an invisible character that is not accepted there, often left by copying and pasting: type that text again on the keyboard, then send the form again.",
    ],
    [
      "de",
      "Ein Feld enthält einen Zeilenumbruch oder ein unsichtbares Zeichen, das dort nicht zulässig ist, oft ein Rest vom Kopieren und Einfügen: Geben Sie diesen Text erneut über die Tastatur ein und senden Sie das Formular dann erneut.",
    ],
    [
      "zh",
      "某个字段包含此处不允许的换行符或不可见字符，通常由复制粘贴带入：请用键盘重新输入该内容，然后重新提交表单。",
    ],
  ] as const)(
    "dit de retaper le texte, sans entourer l’anti-robot (%s)",
    (language, expected) => {
      state.language = language;
      sendQuestion();
      expect(state.mutate).toHaveBeenCalledTimes(1);

      state.options!.onError({
        data: { code: "BAD_REQUEST", reason: "invalid_characters" },
      });
      expect(alertText()).toBe(expected);
      expect(challengeFramed()).toBe(false);
    }
  );

  it("garde, pour un autre refus de saisie, l’anti-robot à renouveler", () => {
    state.language = "fr";
    sendQuestion();
    state.options!.onError({ data: { code: "BAD_REQUEST" } });
    expect(alertText()).toBe(
      "Vérifiez les champs requis et la vérification de sécurité, puis réessayez."
    );
    expect(challengeFramed()).toBe(true);
  });
});

describe("question santé : adresse email refusée et double envoi (PUB-2, RUN-2)", () => {
  it.each([
    "jean@gmail.c",
    "jean..dupont@gmail.com",
    "jean@gmailcom",
    "jean.dupont@gmail",
  ])(
    "refuse avant l’envoi, sous le champ, l’adresse « %s » que le serveur refuserait",
    email => {
      state.language = "fr";
      sendQuestion(email);
      expect(state.mutate).not.toHaveBeenCalled();
      expect(byId("medical-question-email").props.invalid).toBe(true);
      expect(alertText()).toBe("À compléter ou corriger : Email.");
    }
  );

  it.each([
    [
      "fr",
      "jeanne\u200E@test.local",
      "Un champ contient un saut de ligne ou un caractère invisible qui n’y est pas accepté, souvent laissé par un copier-coller : retapez ce texte au clavier, puis renvoyez le formulaire.",
    ],
    [
      "zh",
      "jeanne\u200B@test.local",
      "某个字段包含此处不允许的换行符或不可见字符，通常由复制粘贴带入：请用键盘重新输入该内容，然后重新提交表单。",
    ],
  ] as const)(
    "dit de retaper au clavier, avant l’envoi, une adresse collée avec un caractère invisible, qui paraît complète (%s)",
    (language, email, expected) => {
      state.language = language;
      sendQuestion(email);
      expect(state.mutate).not.toHaveBeenCalled();
      expect(byId("medical-question-email").props.invalid).toBe(true);
      expect(alertText()).toBe(expected);
    }
  );

  it("désigne le champ email, et non l’anti-robot, quand le serveur refuse l’adresse", () => {
    state.language = "en";
    sendQuestion();
    expect(state.mutate).toHaveBeenCalledTimes(1);

    state.options!.onError({
      data: { code: "BAD_REQUEST", reason: "invalid_email" },
    });
    expect(byId("medical-question-email").props.invalid).toBe(true);
    expect(alertText()).toBe("Please complete or correct: Email.");
    expect(challengeFramed()).toBe(false);
  });

  it("n’envoie qu’une question sur un double clic, puis en accepte une autre une fois la première partie (RUN-2)", () => {
    state.language = "fr";
    sendQuestion();
    // The second click reaches the form rendered before the first: isPending is not set yet.
    const form = elements().find(element => element.type === "form")!;
    form.props.onSubmit({ preventDefault: vi.fn() });
    expect(state.mutate).toHaveBeenCalledTimes(1);

    state.options!.onSettled();
    elements()
      .find(element => element.type === TurnstileWidget)!
      .props.onToken("second-token");
    elements()
      .find(element => element.type === "form")!
      .props.onSubmit({ preventDefault: vi.fn() });
    expect(state.mutate).toHaveBeenCalledTimes(2);
    expect(state.mutate.mock.calls[1]![0]).toMatchObject({
      turnstileToken: "second-token",
    });
  });
});

describe("question santé : trois envois en 24 h depuis une connexion avec une adresse (PUB-1)", () => {
  it.each([
    [
      "fr",
      "Trop d’envois avec cette adresse email depuis cette connexion. Réessayez dans 24 heures.",
    ],
    [
      "en",
      "Too many submissions with this email address from this connection. Please try again in 24 hours.",
    ],
    [
      "de",
      "Zu viele Anfragen mit dieser E-Mail-Adresse über diese Verbindung. Bitte versuchen Sie es in 24 Stunden erneut.",
    ],
    ["zh", "此网络连接使用该电子邮件地址的提交次数过多。请 24 小时后再试。"],
  ] as const)(
    "dit d’attendre 24 heures, sans entourer l’anti-robot (%s)",
    (language, expected) => {
      state.language = language;
      sendQuestion();
      state.options!.onError({
        data: { code: "TOO_MANY_REQUESTS", reason: "daily_limit" },
      });
      expect(alertText()).toBe(expected);
      expect(challengeFramed()).toBe(false);
    }
  );

  it("garde, pour le plafond par connexion, son délai d’une heure", () => {
    state.language = "fr";
    sendQuestion();
    state.options!.onError({ data: { code: "TOO_MANY_REQUESTS" } });
    expect(alertText()).toBe(
      "Trop d’envois depuis cette connexion. Réessayez dans une heure."
    );
    expect(challengeFramed()).toBe(false);
  });
});

describe("question santé trop courte (RUN-4)", () => {
  // 26 characters, a complete question: "I am having knee surgery next week, should I stop aspirin before general anaesthesia?"
  // Short of the 30 asked in French, English and German; in Chinese, 8 characters fall short of its 10.
  const questions = {
    fr: "我下周要做膝关节手术，全身麻醉前需要停用阿司匹林吗？",
    en: "我下周要做膝关节手术，全身麻醉前需要停用阿司匹林吗？",
    de: "我下周要做膝关节手术，全身麻醉前需要停用阿司匹林吗？",
    zh: "阿司匹林要停吗？",
  };

  it.each([
    [
      "fr",
      "Votre question doit comporter au moins 30 caractères (26 actuellement).",
      "26 / 3\u202f000 caractères · au moins 30",
    ],
    [
      "en",
      "Your question must be at least 30 characters long (26 so far).",
      "26 / 3,000 characters · at least 30",
    ],
    [
      "de",
      "Ihre Frage muss mindestens 30 Zeichen lang sein (derzeit 26).",
      "26 / 3.000 Zeichen · mindestens 30",
    ],
    [
      "zh",
      "您的问题至少需要 10 个字符（当前 8 个）。",
      "8 / 3,000 个字符 · 至少 10 个",
    ],
  ] as const)(
    "refuse avant l’envoi en disant le minimum et la longueur, que compte le compteur sous le champ (%s)",
    (language, alert, count) => {
      state.language = language;
      const question = questions[language];
      sendQuestion("jeanne@test.local", question);
      expect(state.mutate).not.toHaveBeenCalled();
      const field = byId("medical-question-text");
      expect(field.props["aria-invalid"]).toBe(true);
      expect(alertText()).toBe(alert);
      expect(byId(field.props["aria-describedby"]).props.children).toBe(count);

      // Long enough, the question leaves.
      field.props.onChange({ target: { value: `${question}谢谢医生！` } });
      elements()
        .find(element => element.type === "form")!
        .props.onSubmit({ preventDefault: vi.fn() });
      expect(state.mutate).toHaveBeenCalledTimes(1);
      expect(state.mutate.mock.calls[0]![0]).toMatchObject({ language });
    }
  );
});
