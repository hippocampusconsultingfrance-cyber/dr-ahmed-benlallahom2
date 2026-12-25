import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// EXPL-01 (3) : « paiement reçu, créneau non confirmé » ne promet plus que
// l’équipe a été prévenue ni qu’un email est parti ; la page dit quoi faire.
// RES-2 : un paiement remboursé se lit « annulé et remboursé », pas « à régulariser ».

const view = vi.hoisted(() => ({
  language: "fr" as "fr" | "en" | "de" | "zh",
  state: "attention" as "attention" | "refunded" | "refunded_after_appointment",
}));

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: view.language }),
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/booking/confirmation", () => undefined],
  Link: ({
    href,
    children,
    className,
  }: {
    href: string;
    children: unknown;
    className?: string;
  }) => createElement("a", { href, className }, children as never),
}));
vi.mock("@/components/Footer", () => ({ default: () => null }));
vi.mock("@/components/SEOHead", () => ({ SEOHead: () => null }));
vi.mock("@/components/LanguageMenu", () => ({ default: () => null }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    appointments: {
      cancelPending: { useMutation: () => ({ mutate: vi.fn() }) },
      publicStatus: {
        useQuery: () => ({ data: { state: view.state }, isError: false }),
      },
    },
  },
}));

const { default: BookingConfirmationPage, confirmationContent } = await import(
  "./BookingConfirmationPage"
);
const { siteConfig } = await import("@/data/site-config");

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderAttention(
  language: (typeof view)["language"],
  state: (typeof view)["state"] = "attention"
) {
  view.language = language;
  view.state = state;
  vi.stubGlobal("window", {
    location: {
      search:
        "?status=success&trackingId=APTATTN00001&session_id=cs_test_attention_1",
    },
    setTimeout,
    clearTimeout,
  });
  return renderToStaticMarkup(createElement(BookingConfirmationPage))
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}

describe("paiement reçu mais créneau non confirmé", () => {
  it.each(["fr", "en", "de", "zh"] as const)(
    "demande de nous contacter avec la référence, coordonnées à l’appui (%s)",
    language => {
      const html = renderAttention(language);
      const { attention } = confirmationContent[language];

      expect(html).toContain('data-state="attention"');
      expect(html).toContain(attention.title);
      expect(html).toContain(attention.nextSteps);
      expect(html).toContain("APTATTN00001");
      expect(html).toContain(`mailto:${siteConfig.email}`);
    }
  );

  it("ne prétend pas que l’équipe est déjà prévenue ni qu’un email a été envoyé", () => {
    expect(renderAttention("fr")).not.toMatch(
      /a été prévenue|email vous a également été envoyé/
    );
    expect(confirmationContent.fr.attention.nextSteps).toContain(
      "Contactez-nous avec votre référence de suivi"
    );
    expect(confirmationContent.fr.attention.nextSteps).toContain(
      "intégralement remboursé"
    );
    expect(renderAttention("en")).not.toMatch(
      /has been notified|has also been sent/
    );
    expect(confirmationContent.en.attention.nextSteps).toContain(
      "Contact us with your tracking reference"
    );
    expect(renderAttention("de")).not.toMatch(
      /wurde informiert|E-Mail erhalten/
    );
    expect(renderAttention("zh")).not.toMatch(/已收到通知|已向您发送/);
  });
});

describe("paiement remboursé (RES-2)", () => {
  it.each(["fr", "en", "de", "zh"] as const)(
    "dit la réservation annulée et remboursée, sans demander de régulariser ni de contacter le cabinet pour un remboursement (%s)",
    language => {
      const html = renderAttention(language, "refunded");
      const { refunded, attention } = confirmationContent[language];

      expect(html).toContain('data-state="refunded"');
      expect(html).toContain(refunded.title);
      expect(html).toContain(refunded.description);
      expect(html).toContain(refunded.nextSteps);
      expect(html).toContain("APTATTN00001");
      expect(html).not.toContain(attention.title);
      expect(html).not.toContain(attention.nextSteps);
    }
  );

  it("annonce « annulée et remboursée » dans les quatre langues", () => {
    expect(confirmationContent.fr.refunded.title).toBe(
      "Réservation annulée et remboursée"
    );
    expect(confirmationContent.en.refunded.title).toBe(
      "Booking cancelled and refunded"
    );
    expect(confirmationContent.de.refunded.title).toBe(
      "Buchung storniert und erstattet"
    );
    expect(confirmationContent.zh.refunded.title).toBe("预约已取消并退款");
  });

  // Remboursé après le rendez-vous (geste commercial, statut terminé ou absent
  // conservé) : la page ne dit pas la réservation annulée.
  it.each(["fr", "en", "de", "zh"] as const)(
    "dit le paiement remboursé sans parler d’annulation quand le rendez-vous a été conservé (%s)",
    language => {
      const html = renderAttention(language, "refunded_after_appointment");
      const { refundedAfterAppointment, refunded, attention } =
        confirmationContent[language];

      expect(html).toContain('data-state="refunded_after_appointment"');
      expect(html).toContain(refundedAfterAppointment.title);
      expect(html).toContain(refundedAfterAppointment.description);
      expect(html).toContain(refundedAfterAppointment.nextSteps);
      expect(html).toContain("APTATTN00001");
      expect(html).not.toContain(refunded.title);
      expect(html).not.toContain(attention.title);
      expect(Object.values(refundedAfterAppointment).join(" ")).not.toMatch(
        /annul|cancel|storn|取消/i
      );
    }
  );
});
