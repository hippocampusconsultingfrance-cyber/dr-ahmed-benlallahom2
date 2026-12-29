// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KEEP_STOP_UNTIL_IN_SERVICE_NOTICE,
  ROBOT_NOT_IN_SERVICE_NOTICE,
} from "@shared/prospection/labels";

// « À traiter — prospection » monté par React dans un DOM, avec un faux
// tRPC : l'état du robot est celui du bilan quotidien
// (shared/prospection/robotPresence.ts). Robot jamais vu (la production
// aujourd'hui) : une seule ligne neutre, ni l'arrêt posé à l'installation
// ni une opposition qui attend son premier démarrage ne sont rouges, et
// l'arrêt est suivi de la consigne de ne pas le lever avant le déploiement. Robot
// vu : les urgences de toujours (robot silencieux, arrêt, opposition en
// attente depuis plus d'une heure).

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Attention = Record<string, unknown>;
const view = vi.hoisted(() => ({
  data: null as unknown,
  error: null as { message: string } | null,
  isLoading: false,
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    admin: {
      prospection: {
        attention: {
          useQuery: () => ({
            data: view.data,
            error: view.error,
            isLoading: view.isLoading,
          }),
        },
      },
    },
  },
}));

const { default: ProspectionAttentionPanel } =
  await import("./ProspectionAttentionPanel");

/** L'état que 0007 installe : arrêt posé, robot jamais vu, rien d'autre. */
function attention(overrides: Attention = {}): Attention {
  return {
    installed: true,
    stop: {
      active: true,
      reason: "Installation : arrêt initial, à lever par le propriétaire",
      since: ago(24 * 60 * MINUTE),
    },
    alerts: [],
    drafts: { count: 0, oldestAt: null },
    quarantinedJobs: 0,
    inbox: { pending: 0, oldestAt: null },
    siteOppositionsPending: 0,
    knownClientActive: 0,
    contactsNearDeadline: 0,
    spend: { monthPercent: 0, dayPercent: 0, atLeastSoftCap: false },
    reconciliation: null,
    heartbeatAt: null,
    dailyAt: null,
    ...overrides,
  };
}

function mount(data: Attention) {
  view.data = data;
  render(createElement(ProspectionAttentionPanel));
  return screen.getAllByRole("link");
}

const urgent = (link: HTMLElement) => link.className.includes("text-red-400");
const linkWith = (links: HTMLElement[], text: string) => {
  const found = links.find(link => link.textContent?.includes(text));
  if (!found) throw new Error(`aucune ligne « ${text} »`);
  return found;
};

afterEach(() => {
  cleanup();
  view.error = null;
  view.isLoading = false;
});

describe("la production aujourd'hui : installé, arrêt posé, plafonds à 0, robot jamais vu, une opposition transmise qui attend (D3-07)", () => {
  const production = () =>
    attention({ inbox: { pending: 1, oldestAt: ago(3 * 60 * MINUTE) } });

  it("quatre lignes neutres, dans l'ordre : l'arrêt d'installation, la consigne de ne pas le lever avant le déploiement, le robot pas encore en service, l'opposition qui attend son premier démarrage", () => {
    const links = mount(production());

    expect(links.map(link => link.textContent)).toEqual([
      expect.stringMatching(
        /^Arrêt général depuis le .* : Installation : arrêt initial, à lever par le propriétaire$/
      ),
      "Ne levez pas l'arrêt général tant que le robot n'est pas déployé et affiché « En service » : il doit démarrer arrêté.",
      ROBOT_NOT_IN_SERVICE_NOTICE,
      expect.stringMatching(
        /^1 opposition\(s\) transmise\(s\) en attente du premier démarrage du robot \(non déployé\) depuis le /
      ),
    ]);
    expect(links.filter(urgent)).toEqual([]);
    // Plafonds à 0 et rien de dépensé : pas de ligne « Dépense IA ».
    expect(screen.queryByText(/Dépense IA/)).toBeNull();
    expect(screen.queryByText(/Robot silencieux/)).toBeNull();
  });

  it("la ligne du robot dit ce qui l'attend (les oppositions), ce qui est refusé (les fichiers) et ce qui se fait dès maintenant (les droits)", () => {
    const links = mount(production());

    expect(links[2]?.textContent).toBe(
      "Robot pas encore en service (jamais vu sur cette base) : rien ne part ; les oppositions transmises attendent, scellées, son premier passage ; les fichiers d'établissements, de contacts et d'oppositions sont refusés d'ici là ; les demandes de droits des personnes se traitent dès maintenant."
    );
    // Ni la recherche de droits ni les fichiers n'attendent le robot (l'export se fait aussitôt, les fichiers sont refusés).
    expect(links[2]?.textContent).not.toMatch(
      /recherches de droits|fichiers importés attendent/
    );
  });

  it("la même base, robot en service : l'arrêt et l'opposition en attente depuis plus d'une heure deviennent rouges", () => {
    const links = mount({
      ...production(),
      heartbeatAt: ago(MINUTE),
      dailyAt: ago(60 * MINUTE),
    });

    expect(links.map(link => [link.textContent, urgent(link)])).toEqual([
      [expect.stringMatching(/^Arrêt général depuis le /), true],
      [
        expect.stringMatching(
          /^1 opposition\(s\) transmise\(s\) au robot en attente depuis le /
        ),
        true,
      ],
    ]);
    expect(screen.queryByText(ROBOT_NOT_IN_SERVICE_NOTICE)).toBeNull();
  });

  it("une opposition transmise il y a moins d'une heure n'est pas encore une ligne", () => {
    const links = mount(
      attention({ inbox: { pending: 1, oldestAt: ago(10 * MINUTE) } })
    );

    expect(links.map(link => link.textContent)).toEqual([
      expect.stringMatching(/^Arrêt général depuis le /),
      KEEP_STOP_UNTIL_IN_SERVICE_NOTICE,
      ROBOT_NOT_IN_SERVICE_NOTICE,
    ]);
  });
});

describe("état pas encore lu, ou illisible (D3-05)", () => {
  it("en cours de lecture : rien, ni « Rien à traiter » ni compte", () => {
    view.isLoading = true;
    view.data = undefined;
    const { container } = render(createElement(ProspectionAttentionPanel));

    expect(container.textContent).toBe("");
  });

  it("en échec : son erreur seule, en alerte", () => {
    view.data = undefined;
    view.error = { message: "Base injoignable." };
    render(createElement(ProspectionAttentionPanel));

    expect(screen.getByRole("alert").textContent).toBe(
      "État de la prospection illisible : Base injoignable."
    );
    expect(
      screen.queryByText("Rien à traiter pour la prospection.")
    ).toBeNull();
    expect(screen.queryAllByRole("link")).toEqual([]);
  });
});

describe("robot jamais vu : une information, aucune urgence", () => {
  it("dit le robot pas encore en service, sans « Robot silencieux », et l'arrêt d'installation n'est pas rouge", () => {
    const links = mount(attention());

    expect(links.map(link => link.textContent)).toEqual([
      expect.stringMatching(
        /^Arrêt général depuis le .* : Installation : arrêt initial, à lever par le propriétaire$/
      ),
      KEEP_STOP_UNTIL_IN_SERVICE_NOTICE,
      ROBOT_NOT_IN_SERVICE_NOTICE,
    ]);
    expect(screen.queryByText(/Robot silencieux/)).toBeNull();
    expect(links.filter(urgent)).toEqual([]);
  });

  it("une opposition transmise depuis 8 jours attend le premier démarrage du robot, sans rouge", () => {
    const links = mount(
      attention({
        inbox: { pending: 2, oldestAt: ago(8 * 24 * 60 * MINUTE) },
        siteOppositionsPending: 1,
      })
    );

    const inbox = linkWith(
      links,
      "2 opposition(s) transmise(s) en attente du premier démarrage du robot (non déployé) depuis le "
    );
    expect(urgent(inbox)).toBe(false);
    expect(links.filter(urgent)).toEqual([]);
  });

  it("arrêt déjà levé, robot jamais vu : plus de consigne sur l'arrêt, le robot pas encore en service reste dit", () => {
    const links = mount(
      attention({ stop: { active: false, reason: null, since: null } })
    );

    expect(links.map(link => link.textContent)).toEqual([
      ROBOT_NOT_IN_SERVICE_NOTICE,
    ]);
    expect(screen.queryByText(KEEP_STOP_UNTIL_IN_SERVICE_NOTICE)).toBeNull();
  });

  it("une vraie alerte urgente reste rouge, même robot jamais vu", () => {
    const links = mount(
      attention({
        alerts: [
          {
            reference: "ALR-ESSAI01",
            kind: "general_stop",
            severity: "urgent",
            entityRef: null,
            label: "Arrêt général déclenché",
          },
        ],
      })
    );

    expect(urgent(linkWith(links, "Arrêt général déclenché"))).toBe(true);
  });
});

describe("robot déjà vu : les urgences de toujours", () => {
  it("battement en retard : « Robot silencieux » rouge, l'arrêt et l'opposition en attente depuis plus d'une heure aussi", () => {
    const links = mount(
      attention({
        heartbeatAt: ago(20 * MINUTE),
        dailyAt: ago(60 * MINUTE),
        inbox: { pending: 1, oldestAt: ago(90 * MINUTE) },
      })
    );

    expect(
      urgent(linkWith(links, "Robot silencieux : dernier signe de vie le "))
    ).toBe(true);
    expect(urgent(linkWith(links, "Arrêt général depuis le "))).toBe(true);
    expect(
      urgent(
        linkWith(links, "1 opposition(s) transmise(s) au robot en attente")
      )
    ).toBe(true);
    expect(screen.queryByText(ROBOT_NOT_IN_SERVICE_NOTICE)).toBeNull();
  });

  it("passe quotidienne en retard, ou absente sous une passe faite : « Robot silencieux » rouge, comme dans le bilan", () => {
    let links = mount(
      attention({
        stop: { active: false, reason: null, since: null },
        heartbeatAt: ago(MINUTE),
        dailyAt: ago(27 * 60 * MINUTE),
      })
    );
    expect(
      urgent(
        linkWith(links, "Robot silencieux : dernière passe quotidienne le ")
      )
    ).toBe(true);
    cleanup();

    links = mount(
      attention({
        stop: { active: false, reason: null, since: null },
        heartbeatAt: null,
        dailyAt: ago(3 * 60 * MINUTE),
      })
    );
    expect(
      urgent(
        linkWith(
          links,
          "Robot silencieux : aucun battement, dernière passe quotidienne le "
        )
      )
    ).toBe(true);
  });

  it("robot en service, arrêt levé, rien en attente : « Rien à traiter »", () => {
    view.data = attention({
      stop: { active: false, reason: null, since: null },
      heartbeatAt: ago(MINUTE),
      dailyAt: ago(60 * MINUTE),
    });
    render(createElement(ProspectionAttentionPanel));

    expect(
      screen.getByText("Rien à traiter pour la prospection.")
    ).toBeTruthy();
    expect(screen.queryAllByRole("link")).toEqual([]);
  });
});
