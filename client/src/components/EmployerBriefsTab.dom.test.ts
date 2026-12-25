// @vitest-environment happy-dom
import { createElement } from "react";
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// DATA-01 — écran d’une mission monté par React dans un DOM, ses lectures et
// l’association passant par React Query comme dans l’application : une
// mission supprimée pendant que l’écran est ouvert quitte l’écran (état vide,
// plus de bouton « Shortlister » refusé à chaque clic), même quand React Query
// garde les candidats lus avant le 404 ; supprimée ailleurs et vue à la
// relecture de ses candidats (retour sur l’onglet), elle quitte l’écran tout
// de suite, sans nouvel essai, avec un message, et la liste est relue sans
// elle ; une candidature effacée fait relire les candidats de la mission ;
// une écriture refusée par une contrainte de la base est dite dans la langue
// de l’administration ; une liste de missions qui n’a pas pu être lue le dit,
// avec « Réessayer » (ADM-10).

type Brief = {
  id: number;
  briefId: string;
  organizationName: string;
  contactName: string;
  email: string;
  phone: string | null;
  specialtyNeeded: string;
  country: string;
  targetEnvironment: string;
  requiredCertifications: string | null;
  requiredLanguages: string | null;
  minimumYearsExperience: number | null;
  availabilityNeeded: string | null;
  jobDescription: string | null;
  status: string;
  timeline: string | null;
  notes: string | null;
  createdAt: string;
};
const server = vi.hoisted(() => ({
  language: "fr" as "fr" | "en" | "de" | "zh",
  briefs: [] as Brief[],
  briefsRefusal: null as null | Error,
  // Held while set: the list read again slowly, as on a slow connection.
  briefsGate: null as null | Promise<void>,
  briefsReads: 0,
  candidates: new Map<
    number,
    Array<{
      id: number;
      firstName: string;
      lastName: string;
      association?: { status: string };
    }>
  >(),
  associate: vi.fn(),
  updateStatus: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  consentedCount: 0,
  candidateReads: [] as number[],
  toasts: [] as Array<[string, string]>,
}));

/** A tRPC refusal as the client receives it: the message and the error's data. */
const refusal = (code: string, reason?: string) =>
  Object.assign(new Error(`Refus du serveur (${reason ?? code}).`), {
    data: { code, ...(reason ? { reason } : {}) },
  });

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: server.language }),
}));
vi.mock("sonner", () => ({
  toast: Object.fromEntries(
    ["success", "error"].map(kind => [
      kind,
      (message: string) => server.toasts.push([kind, message]),
    ])
  ),
}));
vi.mock("./Candidate360Dialog", () => ({
  default: function Candidate360Dialog() {
    return null;
  },
}));
vi.mock("@/lib/trpc", async () => {
  const { useMutation, useQuery, useQueryClient } = await import(
    "@tanstack/react-query"
  );
  const breakdown = {
    specialty: 35,
    mobility: 0,
    certifications: 0,
    languages: 0,
    experience: 0,
    availability: 0,
  };
  const readCandidates = async ({ briefId }: { briefId: number }) => {
    server.candidateReads.push(briefId);
    const brief = server.briefs.find(entry => entry.id === briefId);
    if (!brief) throw refusal("NOT_FOUND");
    const candidates = (server.candidates.get(briefId) ?? []).map(
      candidate => ({
        ...candidate,
        specialty: "Anesthésie-réanimation",
        availability: null,
        association: candidate.association ?? null,
        createdAt: "2026-10-20T10:00:00.000Z",
        match: {
          score: 35,
          reasons: [{ criterion: "specialty" }],
          breakdown,
          certifications: [],
          languages: [],
        },
      })
    );
    return {
      brief,
      candidates,
      shortlistedCount: server.consentedCount,
      consentedCount: server.consentedCount,
      ranking: { eligible: candidates.length, ranked: candidates.length },
      pagination: {
        page: 0,
        limit: 25,
        total: candidates.length,
        totalPages: 1,
      },
    };
  };
  const idle = () => ({ mutate: () => undefined, isPending: false });
  return {
    trpc: {
      useUtils: () => {
        const client = useQueryClient();
        return {
          admin: {
            clientBriefs: {
              list: {
                invalidate: () =>
                  client.invalidateQueries({ queryKey: ["clientBriefs.list"] }),
              },
              candidates: {
                invalidate: (input?: object) =>
                  client.invalidateQueries({
                    queryKey: input
                      ? ["clientBriefs.candidates", input]
                      : ["clientBriefs.candidates"],
                  }),
              },
            },
          },
        };
      },
      admin: {
        clientBriefs: {
          list: {
            useQuery: () =>
              useQuery({
                queryKey: ["clientBriefs.list"],
                queryFn: async () => {
                  server.briefsReads += 1;
                  if (server.briefsGate) await server.briefsGate;
                  if (server.briefsRefusal) throw server.briefsRefusal;
                  return server.briefs.map(brief => ({ ...brief }));
                },
              }),
          },
          candidates: {
            useQuery: (
              input: { briefId: number },
              options: { enabled: boolean }
            ) =>
              useQuery({
                queryKey: ["clientBriefs.candidates", input],
                queryFn: () => readCandidates(input),
                ...options,
              }),
          },
          updateStatus: {
            useMutation: (options: object) =>
              useMutation({
                mutationFn: (input: { id: number; status: string }) =>
                  server.updateStatus(input),
                ...options,
              }),
          },
          associateCandidate: {
            useMutation: (options: object) =>
              useMutation({
                mutationFn: (input: {
                  briefId: number;
                  applicationId: number;
                }) => server.associate(input),
                ...options,
              }),
          },
          setCandidateConsent: { useMutation: idle },
          create: {
            useMutation: (options: object) =>
              useMutation({
                mutationFn: (input: object) => server.create(input),
                ...options,
              }),
          },
          update: {
            useMutation: (options: object) =>
              useMutation({
                mutationFn: (input: object) => server.update(input),
                ...options,
              }),
          },
        },
        recruitment: {
          exportCsv: { useMutation: idle },
          getDownloadUrl: { useMutation: idle },
        },
      },
    },
  };
});

const { default: EmployerBriefsTab } = await import("./EmployerBriefsTab");

const brief = (id: number, organizationName: string): Brief => ({
  id,
  briefId: `BRIEF-${id}`,
  organizationName,
  contactName: "RH",
  email: "rh@test.local",
  phone: null,
  specialtyNeeded: "Anesthésie-réanimation",
  country: "Émirats arabes unis",
  targetEnvironment: "Hôpital",
  requiredCertifications: null,
  requiredLanguages: null,
  minimumYearsExperience: null,
  availabilityNeeded: null,
  jobDescription: null,
  status: "reviewing",
  timeline: null,
  notes: null,
  createdAt: "2026-10-01T10:00:00.000Z",
});
const EMPTY_STATE = "Shortlist assistée";
const MISSION_GONE =
  "Cette mission n’existe plus : elle a été supprimée entre-temps.";

function mount(
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
  props: { reference?: string } = {}
) {
  render(
    createElement(
      QueryClientProvider,
      { client },
      createElement<{ reference?: string }>(EmployerBriefsTab, props)
    )
  );
  return client;
}
/** Opens a mission from the list on the left, as the admin does. */
async function openMission(organizationName: string) {
  const card = (await screen.findByText(organizationName)).closest("article")!;
  fireEvent.click(
    within(card).getByRole("button", { name: "Voir les profils" })
  );
}
const shortlistButtons = () =>
  screen.queryAllByRole("button", { name: "Shortlister" });

beforeEach(() => {
  server.language = "fr";
  server.briefs = [brief(1, "Clinique du Nord"), brief(7, "Hôpital du Golfe")];
  server.briefsRefusal = null;
  server.briefsGate = null;
  server.briefsReads = 0;
  server.candidates = new Map([
    [1, [{ id: 13, firstName: "Jean", lastName: "Martin" }]],
    [
      7,
      [
        { id: 11, firstName: "Amal", lastName: "Haddad" },
        { id: 12, firstName: "Lina", lastName: "Saleh" },
      ],
    ],
  ]);
  server.associate = vi.fn(async () => ({ success: true }));
  server.updateStatus = vi.fn(async () => ({ success: true }));
  server.create = vi.fn();
  server.update = vi.fn();
  server.consentedCount = 0;
  server.candidateReads = [];
  server.toasts = [];
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
});

describe("mission ou candidature disparue pendant que l’écran est ouvert (navigateur simulé, DATA-01)", () => {
  it("ferme la mission supprimée et affiche l’état vide, sans ses candidats ni ses boutons « Shortlister »", async () => {
    mount();
    // A mission seen first: its candidates stay in React Query's cache.
    await openMission("Clinique du Nord");
    await screen.findByText("Jean Martin");
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    expect(shortlistButtons()).toHaveLength(2);
    expect(screen.queryByText(EMPTY_STATE)).toBeNull();

    // The mission is deleted elsewhere: the server refuses the association,
    // its candidates query now answers NOT_FOUND, the list no longer has it.
    server.briefs = server.briefs.filter(entry => entry.id !== 7);
    server.associate = vi.fn(async () => {
      throw refusal("NOT_FOUND", "association_brief_not_found");
    });
    fireEvent.click(shortlistButtons()[0]!);

    await waitFor(() =>
      expect(server.toasts).toEqual([["error", "Cette mission n’existe plus."]])
    );
    expect(server.associate).toHaveBeenCalledWith(
      expect.objectContaining({
        briefId: 7,
        applicationId: 11,
        status: "shortlisted",
      })
    );
    expect(await screen.findByText(EMPTY_STATE)).toBeTruthy();
    // Said in the panel too, as when its candidates answer NOT_FOUND.
    expect(screen.getByRole("status").textContent).toBe(MISSION_GONE);
    await waitFor(() =>
      expect(screen.queryByText("Hôpital du Golfe")).toBeNull()
    );
    expect(screen.queryByText("Amal Haddad")).toBeNull();
    // Nor those of the mission seen before.
    expect(screen.queryByText("Jean Martin")).toBeNull();
    expect(shortlistButtons()).toHaveLength(0);
    // Still there, the other mission opens as before, without the message.
    await openMission("Clinique du Nord");
    expect(await screen.findByText("Jean Martin")).toBeTruthy();
    expect(screen.queryByText(MISSION_GONE)).toBeNull();
    expect(shortlistButtons()).toHaveLength(1);
  });

  it("ferme la mission dont la relecture répond NOT_FOUND, sans nouvel essai, avec un message et la liste relue sans elle", async () => {
    // React Query's default: 3 new tries, here without their wait.
    const client = mount(
      new QueryClient({
        defaultOptions: {
          queries: { retryDelay: 0 },
          mutations: { retry: false },
        },
      })
    );
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    expect(
      screen.getByRole("region", { name: "Détails du brief BRIEF-7" })
    ).toBeTruthy();
    const readsBefore = server.candidateReads.length;

    // Deleted while the screen is open, seen at the next reading of its
    // candidates (React Query keeps the data read before the error).
    server.briefs = server.briefs.filter(entry => entry.id !== 7);
    await client.invalidateQueries({ queryKey: ["clientBriefs.candidates"] });

    expect(await screen.findByText(MISSION_GONE)).toBeTruthy();
    expect(screen.getByText(EMPTY_STATE)).toBeTruthy();
    expect(screen.queryByText("Amal Haddad")).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Détails du brief BRIEF-7" })
    ).toBeNull();
    expect(shortlistButtons()).toHaveLength(0);
    // The list is read again without it.
    await waitFor(() =>
      expect(screen.queryByText("Hôpital du Golfe")).toBeNull()
    );
    // One reading, never tried again.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(server.candidateReads.slice(readsBefore)).toEqual([7]);
    expect(server.associate).not.toHaveBeenCalled();
    expect(server.toasts).toEqual([]);

    // Another mission opens as before, without the message.
    await openMission("Clinique du Nord");
    expect(await screen.findByText("Jean Martin")).toBeTruthy();
    expect(screen.queryByText(MISSION_GONE)).toBeNull();
    expect(shortlistButtons()).toHaveLength(1);
  });

  it("ferme la mission supprimée pendant que l’admin était sur un autre onglet, à son retour", async () => {
    mount(
      new QueryClient({
        defaultOptions: {
          queries: { retryDelay: 0 },
          mutations: { retry: false },
        },
      })
    );
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");

    // Away on another tab while the mission is deleted, then back.
    act(() => focusManager.setFocused(false));
    server.briefs = server.briefs.filter(entry => entry.id !== 7);
    act(() => focusManager.setFocused(true));

    expect(await screen.findByText(MISSION_GONE)).toBeTruthy();
    expect(screen.getByText(EMPTY_STATE)).toBeTruthy();
    expect(screen.queryByText("Amal Haddad")).toBeNull();
    expect(shortlistButtons()).toHaveLength(0);
    await waitFor(() =>
      expect(screen.queryByText("Hôpital du Golfe")).toBeNull()
    );
    expect(screen.getByText("Clinique du Nord")).toBeTruthy();
  });

  it("relit les candidats de la mission après une candidature effacée, et garde la mission à l’écran", async () => {
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    const readsBefore = server.candidateReads.length;

    // Amal's application is erased meanwhile.
    server.candidates.set(7, [
      { id: 12, firstName: "Lina", lastName: "Saleh" },
    ]);
    server.associate = vi.fn(async () => {
      throw refusal("NOT_FOUND", "association_application_not_found");
    });
    fireEvent.click(shortlistButtons()[0]!);

    await waitFor(() =>
      expect(server.toasts).toEqual([
        [
          "error",
          "Cette candidature n’existe plus : elle a peut-être été effacée.",
        ],
      ])
    );
    await waitFor(() => expect(screen.queryByText("Amal Haddad")).toBeNull());
    expect(server.candidateReads.slice(readsBefore)).toEqual([7]);
    expect(screen.getByText("Lina Saleh")).toBeTruthy();
    expect(shortlistButtons()).toHaveLength(1);
    expect(screen.queryByText(EMPTY_STATE)).toBeNull();
  });

  it("laisse affichée la mission ouverte depuis, quand le refus concerne celle quittée pendant la requête", async () => {
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");

    let answer!: () => void;
    server.associate = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          answer = () =>
            reject(refusal("NOT_FOUND", "association_brief_not_found"));
        })
    );
    fireEvent.click(shortlistButtons()[0]!);
    await waitFor(() => expect(server.associate).toHaveBeenCalledTimes(1));
    // The admin opens the other mission before the answer comes back.
    await openMission("Clinique du Nord");
    await screen.findByText("Jean Martin");
    server.briefs = server.briefs.filter(entry => entry.id !== 7);
    answer();

    await waitFor(() =>
      expect(server.toasts).toEqual([["error", "Cette mission n’existe plus."]])
    );
    await waitFor(() =>
      expect(screen.queryByText("Hôpital du Golfe")).toBeNull()
    );
    expect(screen.getByText("Jean Martin")).toBeTruthy();
    expect(screen.queryByText(EMPTY_STATE)).toBeNull();
  });
});

describe("écriture refusée par une contrainte de la base, dans la langue de l’administration (DATA-01)", () => {
  // The screen's own words in each language: to open a mission, to shortlist, to mark its shortlist sent.
  const screens = {
    fr: {
      view: "Voir les profils",
      shortlist: "Shortlister",
      shortlistSent: "Shortlist envoyée",
      refusals: {
        duplicate_record:
          "Cet enregistrement existe déjà : rechargez la page pour voir son état actuel.",
        related_record_invalid:
          "Cette opération vise un élément qui n’existe plus, ou qui est encore utilisé ailleurs : rechargez la page, puis réessayez.",
        value_not_allowed:
          "Cette valeur n’est pas acceptée pour cet enregistrement : rien n’a été modifié. Rechargez la page, puis réessayez.",
      },
    },
    en: {
      view: "View profiles",
      shortlist: "Shortlist",
      shortlistSent: "Shortlist sent",
      refusals: {
        duplicate_record:
          "This record already exists: reload the page to see its current state.",
        related_record_invalid:
          "This operation concerns an item that no longer exists, or that is still used elsewhere: reload the page, then try again.",
        value_not_allowed:
          "This value is not accepted for this record: nothing was changed. Reload the page, then try again.",
      },
    },
    de: {
      view: "Profile anzeigen",
      shortlist: "Auf Shortlist setzen",
      shortlistSent: "Shortlist gesendet",
      refusals: {
        duplicate_record:
          "Dieser Eintrag existiert bereits: Laden Sie die Seite neu, um seinen aktuellen Stand zu sehen.",
        related_record_invalid:
          "Dieser Vorgang betrifft ein Element, das nicht mehr existiert oder noch anderweitig verwendet wird: Laden Sie die Seite neu und versuchen Sie es erneut.",
        value_not_allowed:
          "Dieser Wert ist für diesen Eintrag nicht zulässig: Es wurde nichts geändert. Laden Sie die Seite neu und versuchen Sie es erneut.",
      },
    },
    zh: {
      view: "查看候选人",
      shortlist: "加入名单",
      shortlistSent: "已发送候选名单",
      refusals: {
        duplicate_record: "该记录已存在：请刷新页面查看其当前状态。",
        related_record_invalid:
          "此操作涉及的项目已不存在，或仍在其他地方使用：请刷新页面后重试。",
        value_not_allowed: "此记录不接受该值：未作任何更改。请刷新页面后重试。",
      },
    },
  } as const;
  const reasons = [
    "duplicate_record",
    "related_record_invalid",
    "value_not_allowed",
  ] as const;

  it.each(Object.keys(screens) as Array<keyof typeof screens>)(
    "traduit les trois motifs pour la présélection d’un candidat et le statut d’une mission (%s)",
    async language => {
      server.language = language;
      const words = screens[language];
      mount();
      const card = (await screen.findByText("Hôpital du Golfe")).closest(
        "article"
      )!;
      fireEvent.click(within(card).getByRole("button", { name: words.view }));
      await screen.findByText("Amal Haddad");

      for (const reason of reasons) {
        server.toasts = [];
        server.associate = vi.fn(async () => {
          throw refusal(
            reason === "duplicate_record" ? "CONFLICT" : "BAD_REQUEST",
            reason
          );
        });
        fireEvent.click(
          screen.getAllByRole("button", { name: words.shortlist })[0]!
        );
        await waitFor(() =>
          expect(server.toasts).toEqual([["error", words.refusals[reason]]])
        );
        // The mission and its candidates stay on screen.
        expect(screen.getByText("Amal Haddad")).toBeTruthy();
      }

      server.toasts = [];
      server.updateStatus = vi.fn(async () => {
        throw refusal("BAD_REQUEST", "value_not_allowed");
      });
      fireEvent.click(
        within(card).getByRole("button", { name: words.shortlistSent })
      );
      await waitFor(() =>
        expect(server.toasts).toEqual([
          ["error", words.refusals.value_not_allowed],
        ])
      );
      expect(server.updateStatus).toHaveBeenCalledWith({
        id: 7,
        status: "shortlist_sent",
      });
    }
  );

  it("garde le message du serveur pour un refus sans motif connu", async () => {
    server.language = "en";
    mount();
    const card = (await screen.findByText("Hôpital du Golfe")).closest(
      "article"
    )!;
    fireEvent.click(
      within(card).getByRole("button", { name: "View profiles" })
    );
    await screen.findByText("Amal Haddad");

    server.associate = vi.fn(async () => {
      throw refusal("BAD_REQUEST", "something_else");
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Shortlist" })[0]!);
    await waitFor(() =>
      expect(server.toasts).toEqual([
        ["error", "Refus du serveur (something_else)."],
      ])
    );
  });
});

describe("mission ouverte depuis le lien d’une notification (ADM-09)", () => {
  it("sélectionne, une fois la liste lue, la mission que l’adresse nomme, et lit ses candidats", async () => {
    mount(undefined, { reference: "BRIEF-7" });
    expect(await screen.findByText("Amal Haddad")).toBeTruthy();
    expect(server.candidateReads).toEqual([7]);
    expect(
      screen.getByText("Hôpital du Golfe").closest("article")!.className
    ).toContain("border-primary");
    expect(
      screen.getByText("Clinique du Nord").closest("article")!.className
    ).not.toContain("border-primary");
    expect(screen.queryByText(EMPTY_STATE)).toBeNull();

    // Another mission chosen afterwards stays chosen.
    await openMission("Clinique du Nord");
    expect(await screen.findByText("Jean Martin")).toBeTruthy();
    expect(screen.queryByText("Amal Haddad")).toBeNull();
  });

  it("ouvre la liste sans sélection pour une référence qu’aucune mission n’a", async () => {
    mount(undefined, { reference: "BRIEF-404" });
    expect(await screen.findByText(EMPTY_STATE)).toBeTruthy();
    expect(server.candidateReads).toEqual([]);
  });
});

describe("liste des missions illisible (ADM-10)", () => {
  it("dit que les missions n’ont pas pu être lues, dans la langue de l’administration, et les relit avec « Réessayer »", async () => {
    server.language = "en";
    server.briefsRefusal = refusal("FORBIDDEN");
    mount();

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading").textContent).toBe(
      "Loading error"
    );
    expect(alert.textContent).toContain("Refus du serveur (FORBIDDEN).");

    server.briefsRefusal = null;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Clinique du Nord")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("mission ouverte dans chaque langue de l’administration (ADM-BRIEF-01/02, LEGAL-22)", () => {
  it.each([
    [
      "fr",
      "Voir les profils",
      "Détails du brief",
      "Retirer de la shortlist",
      "Avant de transmettre la shortlist à l’établissement, informez chaque candidat",
    ],
    [
      "en",
      "View profiles",
      "Brief details",
      "Remove from shortlist",
      "Before sending the shortlist to the institution, inform each candidate",
    ],
    [
      "de",
      "Profile anzeigen",
      "Brief-Details",
      "Von der Shortlist entfernen",
      "Informieren Sie vor dem Versand der Shortlist an die Einrichtung jeden Kandidaten",
    ],
    [
      "zh",
      "查看候选人",
      "需求详情",
      "从候选名单移除",
      "在将候选名单发送给机构之前，请告知每位候选人",
    ],
  ] as const)(
    "montre le détail de la mission, le rappel d’informer le candidat avant toute transmission et le retrait de la shortlist (%s)",
    async (language, viewProfiles, details, removeFromShortlist, reminder) => {
      server.language = language;
      server.candidates.set(7, [
        {
          id: 11,
          firstName: "Amal",
          lastName: "Haddad",
          association: { status: "shortlisted" },
        },
      ]);
      mount();
      const card = (await screen.findByText("Hôpital du Golfe")).closest(
        "article"
      )!;
      fireEvent.click(within(card).getByRole("button", { name: viewProfiles }));
      await screen.findByText("Amal Haddad");

      expect(
        screen.getByRole("region", { name: `${details} BRIEF-7` })
      ).toBeTruthy();
      expect(screen.getByText(text => text.startsWith(reminder))).toBeTruthy();
      fireEvent.click(
        screen.getByRole("button", { name: removeFromShortlist })
      );
      await waitFor(() =>
        expect(server.associate).toHaveBeenCalledWith(
          expect.objectContaining({
            briefId: 7,
            applicationId: 11,
            status: "declined",
          })
        )
      );
    }
  );
});

// D1, D2 — une mission saisie par l’administration (« Nouvelle mission ») ou
// modifiée (« Modifier ») passe par le formulaire de mission : ses quatre
// critères de correspondance compris, la liste et les candidats relus après.
describe("missions saisies et modifiées depuis l’onglet Missions (D1, D2)", () => {
  const MISSION_CHANGED = {
    fr: "Cette mission a été modifiée entre-temps, par exemple anonymisée après une demande d’effacement : rien n’a été enregistré. Rouvrez-la pour voir son état actuel, puis refaites vos modifications.",
    en: "This mission was changed in the meantime, for instance anonymised after an erasure request: nothing was saved. Open it again to see its current state, then make your changes again.",
    de: "Diese Mission wurde inzwischen geändert, zum Beispiel nach einem Löschantrag anonymisiert: Es wurde nichts gespeichert. Öffnen Sie sie erneut, um ihren aktuellen Stand zu sehen, und nehmen Sie Ihre Änderungen dann noch einmal vor.",
    zh: "该任务已在此期间被修改，例如在删除请求后被匿名化：未保存任何内容。请重新打开以查看其当前状态，然后重新进行修改。",
  } as const;
  const CHECK_FIELDS = {
    fr: "Un champ obligatoire est vide ou une valeur n’est pas acceptée : vérifiez les champs du formulaire.",
    en: "A required field is empty or a value is not accepted: check the fields of the form.",
    de: "Ein Pflichtfeld ist leer oder ein Wert wird nicht akzeptiert: Überprüfen Sie die Felder des Formulars.",
    zh: "某个必填字段为空或某个值不被接受：请检查表单字段。",
  } as const;
  const CONSENT_WARNING =
    "Des candidats ont donné leur accord pour cette mission telle qu’elle était décrite : si le pays ou la spécialité change, vérifiez que leur accord vaut toujours avant d’exporter la shortlist.";
  // A required field's label ends with its visible « * », hidden from screen
  // readers, which the field's required attribute tells.
  const fieldOf = (dialog: HTMLElement) => (label: string) =>
    within(dialog).getByLabelText(
      content => content === label || content === `${label} *`
    ) as HTMLInputElement | HTMLTextAreaElement;
  const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) =>
    fireEvent.change(field, { target: { value } });

  it("« Nouvelle mission » ouvre le formulaire ; l’enregistrer crée la mission avec les champs saisis, relit la liste et sélectionne la mission créée", async () => {
    server.create = vi.fn(async (input: Omit<Brief, "id" | "briefId">) => {
      server.briefs = [
        ...server.briefs,
        { ...brief(9, input.organizationName), ...input },
      ];
      server.candidates.set(9, []);
      return { id: 9, briefId: "BRIEF-9" };
    });
    mount();
    await screen.findByText("Clinique du Nord");

    fireEvent.click(screen.getByRole("button", { name: "Nouvelle mission" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Nouvelle mission",
    });
    const field = fieldOf(dialog);
    type(field("Établissement"), "Clinique partenaire");
    type(field("Contact"), "Rania Haddad");
    type(field("Email"), "rania@test.local");
    type(field("Environnement"), "Hôpital");
    type(field("Spécialité recherchée"), "Anesthésie-réanimation");
    type(field("Pays de la mission"), "Émirats arabes unis");
    type(field("Langues requises"), "Anglais, Arabe");
    type(field("Expérience minimale (an(s))"), "5");
    type(field("Disponibilité souhaitée"), "Immédiate");
    type(field("Description du poste"), "Anesthésiste au bloc.");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enregistrer" })
    );

    await waitFor(() =>
      expect(server.create).toHaveBeenCalledWith({
        organizationName: "Clinique partenaire",
        contactName: "Rania Haddad",
        email: "rania@test.local",
        phone: "",
        targetEnvironment: "Hôpital",
        specialtyNeeded: "Anesthésie-réanimation",
        country: "Émirats arabes unis",
        requiredCertifications: "",
        requiredLanguages: "Anglais, Arabe",
        minimumYearsExperience: 5,
        availabilityNeeded: "Immédiate",
        jobDescription: "Anesthésiste au bloc.",
        timeline: "",
        notes: "",
      })
    );
    expect(server.create).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.toasts).toEqual([["success", "Mission créée"]]);
    // The list is read again with it, and it is the mission shown.
    expect(
      await screen.findByRole("region", { name: "Détails du brief BRIEF-9" })
    ).toBeTruthy();
    expect(
      screen.getByText("Clinique partenaire").closest("article")!.className
    ).toContain("border-primary");
    expect(server.candidateReads).toContain(9);
  });

  it("« Modifier » ouvre le formulaire prérempli de la mission sélectionnée et enregistre ses changements sous son id, puis relit la liste et ses candidats", async () => {
    server.briefs = [
      brief(1, "Clinique du Nord"),
      {
        ...brief(7, "Hôpital du Golfe"),
        phone: "+971 4 000 0000",
        requiredCertifications: "Licence DHA",
        notes: "Bloc opératoire",
      },
    ];
    server.update = vi.fn(async () => ({ success: true, changed: true }));
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    const readsBefore = server.candidateReads.length;

    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    const field = fieldOf(dialog);
    expect(field("Établissement").value).toBe("Hôpital du Golfe");
    expect(field("Contact").value).toBe("RH");
    expect(field("Email").value).toBe("rh@test.local");
    expect(field("Téléphone").value).toBe("+971 4 000 0000");
    expect(field("Certifications / exigences").value).toBe("Licence DHA");
    expect(field("Notes de l’employeur").value).toBe("Bloc opératoire");
    expect(field("Expérience minimale (an(s))").value).toBe("");
    // No candidate agreed: no warning, whatever is changed.
    type(field("Pays de la mission"), "Qatar");
    expect(within(dialog).queryByText(CONSENT_WARNING)).toBeNull();
    type(field("Pays de la mission"), "Émirats arabes unis");
    type(field("Langues requises"), "Anglais");
    type(field("Expérience minimale (an(s))"), "5");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enregistrer" })
    );

    // Only the fields changed (not the country, typed back as it was), with
    // the mission as the form read it when it opened (D5: a contact erased
    // meanwhile is never written back).
    await waitFor(() =>
      expect(server.update).toHaveBeenCalledWith({
        id: 7,
        requiredLanguages: "Anglais",
        minimumYearsExperience: 5,
        expected: {
          organizationName: "Hôpital du Golfe",
          contactName: "RH",
          email: "rh@test.local",
          phone: "+971 4 000 0000",
          targetEnvironment: "Hôpital",
          specialtyNeeded: "Anesthésie-réanimation",
          country: "Émirats arabes unis",
          requiredCertifications: "Licence DHA",
          requiredLanguages: "",
          minimumYearsExperience: null,
          availabilityNeeded: "",
          jobDescription: "",
          timeline: "",
          notes: "Bloc opératoire",
        },
      })
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.toasts).toEqual([["success", "Mission mise à jour"]]);
    // Its candidates are ranked again against the criteria saved.
    await waitFor(() =>
      expect(server.candidateReads.slice(readsBefore)).toContain(7)
    );
    expect(
      screen.getByRole("region", { name: "Détails du brief BRIEF-7" })
    ).toBeTruthy();
  });

  it("avertit l’admin, dans le formulaire, quand le pays ou la spécialité d’une mission dont des candidats ont donné leur accord change", async () => {
    server.consentedCount = 1;
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");

    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    const field = fieldOf(dialog);
    expect(within(dialog).queryByText(CONSENT_WARNING)).toBeNull();
    type(field("Langues requises"), "Anglais");
    expect(within(dialog).queryByText(CONSENT_WARNING)).toBeNull();
    type(field("Pays de la mission"), "Qatar");
    expect(within(dialog).getByText(CONSENT_WARNING)).toBeTruthy();
    type(field("Pays de la mission"), "Émirats arabes unis");
    expect(within(dialog).queryByText(CONSENT_WARNING)).toBeNull();
    type(field("Spécialité recherchée"), "Cardiologie");
    expect(within(dialog).getByText(CONSENT_WARNING)).toBeTruthy();
  });

  it("ferme le formulaire et la mission supprimée entre-temps quand la modification est refusée (mission_not_found)", async () => {
    server.update = vi.fn(async () => {
      server.briefs = server.briefs.filter(entry => entry.id !== 7);
      throw refusal("NOT_FOUND", "mission_not_found");
    });
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");

    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enregistrer" })
    );

    await waitFor(() =>
      expect(server.toasts).toEqual([["error", MISSION_GONE]])
    );
    // Nothing changed: no field sent, only the mission as the form read it.
    expect(server.update).toHaveBeenCalledWith({
      id: 7,
      expected: expect.objectContaining({
        organizationName: "Hôpital du Golfe",
      }),
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText(EMPTY_STATE)).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText("Hôpital du Golfe")).toBeNull()
    );
  });

  it("ferme le formulaire d’une mission modifiée entre-temps (mission_changed), relit la liste et le rouvre tel qu’elle est maintenant (D5)", async () => {
    server.update = vi.fn(async () => {
      throw refusal("CONFLICT", "mission_changed");
    });
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");

    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    let dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    expect(fieldOf(dialog)("Contact").value).toBe("RH");
    // Its contact anonymised meanwhile, after an erasure request.
    server.briefs = server.briefs.map(entry =>
      entry.id === 7 ? { ...entry, contactName: "Anonymisé", email: "" } : entry
    );
    type(fieldOf(dialog)("Langues requises"), "Anglais");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enregistrer" })
    );

    await waitFor(() =>
      expect(server.toasts).toEqual([["error", MISSION_CHANGED.fr]])
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Still selected, read again: reopened, the form shows it as it is now.
    await waitFor(() =>
      expect(
        within(
          screen.getByRole("region", { name: "Détails du brief BRIEF-7" })
        ).getByText("Anonymisé")
      ).toBeTruthy()
    );
    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    expect(fieldOf(dialog)("Contact").value).toBe("Anonymisé");
    expect(fieldOf(dialog)("Email").value).toBe("");
  });

  /** The list read again slowly from now on; returns what lets that read finish. */
  const holdBriefsReads = () => {
    let release!: () => void;
    server.briefsGate = new Promise<void>(resolve => {
      release = () => {
        server.briefsGate = null;
        resolve();
      };
    });
    return release;
  };
  /** Once the list is being read again, a moment for a form closed too early to leave the screen. */
  const whileBriefsRead = async (readsBefore: number) => {
    await waitFor(() =>
      expect(server.briefsReads).toBeGreaterThan(readsBefore)
    );
    await act(() => new Promise(resolve => setTimeout(resolve, 20)));
  };

  it("garde le formulaire ouvert jusqu’à la relecture de la liste : « Modifier », rouvert aussitôt après l’enregistrement, montre la mission enregistrée et laisse changer encore le même champ (D2)", async () => {
    server.update = vi.fn(
      async (input: { id: number; requiredLanguages?: string }) => {
        server.briefs = server.briefs.map(entry =>
          entry.id === input.id
            ? { ...entry, requiredLanguages: input.requiredLanguages ?? null }
            : entry
        );
        return { success: true, changed: true };
      }
    );
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    let dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    type(fieldOf(dialog)("Langues requises"), "Anglais");

    const release = holdBriefsReads();
    const readsBefore = server.briefsReads;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enregistrer" })
    );
    // Saved, the list not read again yet: the form stays open, its buttons
    // disabled, so that « Modifier » cannot reopen the mission as it was.
    await whileBriefsRead(readsBefore);
    expect(server.update).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("dialog", { name: "Modifier la mission" })
    ).toBeTruthy();
    expect(
      (
        within(dialog).getByRole("button", {
          name: "Enregistrer",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.toasts).toEqual([["success", "Mission mise à jour"]]);

    // Reopened at once: the mission as saved, and the same field changed
    // again is sent against the value saved, which the server accepts.
    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    expect(fieldOf(dialog)("Langues requises").value).toBe("Anglais");
    type(fieldOf(dialog)("Langues requises"), "Anglais, Arabe");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enregistrer" })
    );
    await waitFor(() => expect(server.update).toHaveBeenCalledTimes(2));
    expect(server.update).toHaveBeenLastCalledWith({
      id: 7,
      requiredLanguages: "Anglais, Arabe",
      expected: expect.objectContaining({ requiredLanguages: "Anglais" }),
    });
  });

  it("garde le formulaire ouvert jusqu’à la relecture de la liste après un refus mission_changed : rouvert aussitôt, il montre la mission telle qu’elle est maintenant (D5)", async () => {
    server.update = vi.fn(async () => {
      // Its contact anonymised meanwhile, after an erasure request.
      server.briefs = server.briefs.map(entry =>
        entry.id === 7
          ? { ...entry, contactName: "Anonymisé", email: "" }
          : entry
      );
      throw refusal("CONFLICT", "mission_changed");
    });
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    let dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    type(fieldOf(dialog)("Langues requises"), "Anglais");

    const release = holdBriefsReads();
    const readsBefore = server.briefsReads;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Enregistrer" })
    );
    await whileBriefsRead(readsBefore);
    expect(server.toasts).toEqual([["error", MISSION_CHANGED.fr]]);
    expect(
      screen.getByRole("dialog", { name: "Modifier la mission" })
    ).toBeTruthy();
    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    expect(fieldOf(dialog)("Contact").value).toBe("Anonymisé");
    expect(fieldOf(dialog)("Email").value).toBe("");
  });

  const REQUIRED_LEGEND = {
    fr: "Les champs marqués * sont obligatoires.",
    en: "Fields marked * are required.",
    de: "Mit * gekennzeichnete Felder sind Pflichtfelder.",
    zh: "标有 * 的字段为必填项。",
  } as const;
  const EMAIL_CHANGE_WARNING = {
    fr: "L’adresse du contact change : la recherche RGPD ne trouve une mission que par l’adresse email actuelle de son contact. Si le nom, le téléphone ou les notes sont ceux de l’ancien contact, mettez-les à jour ou videz-les.",
    en: "The contact’s address is changing: the GDPR search finds a mission only by its contact’s current email address. If the name, phone or notes are the former contact’s, update or clear them.",
    de: "Die Adresse des Kontakts ändert sich: Die DSGVO-Suche findet eine Mission nur über die aktuelle E-Mail-Adresse ihres Kontakts. Wenn Name, Telefon oder Notizen zum früheren Kontakt gehören, aktualisieren oder leeren Sie sie.",
    zh: "联系人的邮箱地址将被更改：GDPR 搜索只能通过联系人当前的邮箱地址找到任务。如果姓名、电话或备注属于原联系人，请更新或清空它们。",
  } as const;

  it("marque d’un « * » visible, masqué aux lecteurs d’écran, les champs obligatoires, et seulement eux, et dit ce qu’il signifie (D2)", async () => {
    mount();
    await screen.findByText("Clinique du Nord");
    fireEvent.click(screen.getByRole("button", { name: "Nouvelle mission" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Nouvelle mission",
    });

    expect(within(dialog).getByText(REQUIRED_LEGEND.fr)).toBeTruthy();
    const marked = Array.from(dialog.querySelectorAll("label"))
      .filter(label => label.textContent!.endsWith(" *"))
      .map(label => label.htmlFor.split("-").pop());
    const required = Array.from(
      dialog.querySelectorAll<HTMLInputElement>("input, textarea")
    )
      .filter(field => field.required)
      .map(field => field.name);
    expect(marked).toEqual([
      "organizationName",
      "contactName",
      "email",
      "targetEnvironment",
      "specialtyNeeded",
      "country",
    ]);
    expect(required).toEqual(marked);
    for (const label of dialog.querySelectorAll("label"))
      if (label.textContent!.endsWith(" *"))
        expect(label.lastElementChild!.getAttribute("aria-hidden")).toBe(
          "true"
        );
    // The field's name for a screen reader is its label, without the marker.
    expect(within(dialog).getByRole("textbox", { name: "Établissement" })).toBe(
      fieldOf(dialog)("Établissement")
    );
  });

  it("avertit l’admin, dans le formulaire, quand une modification change l’adresse du contact : la recherche RGPD ne trouve la mission que par l’adresse actuelle (D2, D5)", async () => {
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    const field = fieldOf(dialog);
    expect(within(dialog).queryByText(EMAIL_CHANGE_WARNING.fr)).toBeNull();
    type(field("Contact"), "Paul Direction");
    expect(within(dialog).queryByText(EMAIL_CHANGE_WARNING.fr)).toBeNull();
    type(field("Email"), "direction@test.local");
    expect(within(dialog).getByText(EMAIL_CHANGE_WARNING.fr)).toBeTruthy();
    type(field("Email"), "rh@test.local");
    expect(within(dialog).queryByText(EMAIL_CHANGE_WARNING.fr)).toBeNull();
    cleanup();

    // Never for a new mission: it has no former contact.
    mount();
    await screen.findByText("Clinique du Nord");
    fireEvent.click(screen.getByRole("button", { name: "Nouvelle mission" }));
    const created = await screen.findByRole("dialog", {
      name: "Nouvelle mission",
    });
    type(fieldOf(created)("Email"), "direction@test.local");
    expect(within(created).queryByText(EMAIL_CHANGE_WARNING.fr)).toBeNull();
  });

  it.each([
    ["fr", "Voir les profils", "Modifier", "Modifier la mission"],
    ["en", "View profiles", "Edit", "Edit mission"],
    ["de", "Profile anzeigen", "Bearbeiten", "Mission bearbeiten"],
    ["zh", "查看候选人", "编辑", "编辑任务"],
  ] as const)(
    "dit, dans la langue de l’administration, ce que signifie « * » et ce qu’implique une adresse de contact changée (%s)",
    async (language, viewProfiles, edit, editTitle) => {
      server.language = language;
      mount();
      const card = (await screen.findByText("Hôpital du Golfe")).closest(
        "article"
      )!;
      fireEvent.click(within(card).getByRole("button", { name: viewProfiles }));
      await screen.findByText("Amal Haddad");
      fireEvent.click(screen.getByRole("button", { name: edit }));
      const dialog = await screen.findByRole("dialog", { name: editTitle });

      expect(within(dialog).getByText(REQUIRED_LEGEND[language])).toBeTruthy();
      type(
        dialog.querySelector<HTMLInputElement>('input[name="email"]')!,
        "direction@test.local"
      );
      expect(
        within(dialog).getByText(EMAIL_CHANGE_WARNING[language])
      ).toBeTruthy();
    }
  );

  it.each([
    [
      "fr",
      "Voir les profils",
      "Modifier",
      "Modifier la mission",
      "Enregistrer",
    ],
    ["en", "View profiles", "Edit", "Edit mission", "Save"],
    ["de", "Profile anzeigen", "Bearbeiten", "Mission bearbeiten", "Speichern"],
    ["zh", "查看候选人", "编辑", "编辑任务", "保存"],
  ] as const)(
    "traduit le refus d’une mission modifiée entre-temps et celui d’un champ refusé sans motif, plutôt que le JSON de la validation (%s)",
    async (language, viewProfiles, edit, editTitle, save) => {
      server.language = language;
      mount();
      const card = (await screen.findByText("Hôpital du Golfe")).closest(
        "article"
      )!;
      fireEvent.click(within(card).getByRole("button", { name: viewProfiles }));
      await screen.findByText("Amal Haddad");
      fireEvent.click(screen.getByRole("button", { name: edit }));
      const dialog = await screen.findByRole("dialog", { name: editTitle });

      // A required field typed as spaces only, which the browser lets
      // through: the server refuses it without a reason of its own.
      server.update = vi.fn(async () => {
        throw refusal("BAD_REQUEST");
      });
      fireEvent.click(within(dialog).getByRole("button", { name: save }));
      await waitFor(() =>
        expect(server.toasts).toEqual([["error", CHECK_FIELDS[language]]])
      );
      // The form stays open, to correct the field.
      expect(screen.getByRole("dialog", { name: editTitle })).toBeTruthy();

      server.toasts = [];
      server.update = vi.fn(async () => {
        throw refusal("CONFLICT", "mission_changed");
      });
      fireEvent.click(within(dialog).getByRole("button", { name: save }));
      await waitFor(() =>
        expect(server.toasts).toEqual([["error", MISSION_CHANGED[language]]])
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  );

  it.each([
    [
      "fr",
      "Nouvelle mission",
      "Modifier",
      "Modifier la mission",
      "Voir les profils",
    ],
    ["en", "New mission", "Edit", "Edit mission", "View profiles"],
    [
      "de",
      "Neue Mission",
      "Bearbeiten",
      "Mission bearbeiten",
      "Profile anzeigen",
    ],
    ["zh", "新建任务", "编辑", "编辑任务", "查看候选人"],
  ] as const)(
    "nomme le formulaire de mission dans la langue de l’administration (%s)",
    async (language, newMission, edit, editTitle, viewProfiles) => {
      server.language = language;
      mount();
      await screen.findByText("Hôpital du Golfe");

      fireEvent.click(screen.getByRole("button", { name: newMission }));
      expect(
        await screen.findByRole("dialog", { name: newMission })
      ).toBeTruthy();
      cleanup();

      mount();
      const card = (await screen.findByText("Hôpital du Golfe")).closest(
        "article"
      )!;
      fireEvent.click(within(card).getByRole("button", { name: viewProfiles }));
      await screen.findByText("Amal Haddad");
      fireEvent.click(screen.getByRole("button", { name: edit }));
      expect(
        await screen.findByRole("dialog", { name: editTitle })
      ).toBeTruthy();
    }
  );

  it("rend l’adresse obligatoire quand un nom, un téléphone ou une note est saisi sur un contact anonymisé (D2, D5)", async () => {
    server.briefs = [
      { ...brief(7, "Hôpital du Golfe"), contactName: "Anonymisé", email: "" },
    ];
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");
    fireEvent.click(screen.getByRole("button", { name: "Modifier" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Modifier la mission",
    });
    const email = fieldOf(dialog)("Email");
    const emailLabel = () =>
      dialog.querySelector(`label[for="${email.id}"]`)!.textContent;

    // The anonymised contact left as it is: its empty address is accepted.
    expect(email.required).toBe(false);
    expect(emailLabel()).toBe("Email");
    for (const [label, value] of [
      ["Téléphone", "+33 6 00 00 00 01"],
      ["Contact", "Rania Haddad"],
    ] as const) {
      type(fieldOf(dialog)(label), value);
      expect(email.required).toBe(true);
      expect(emailLabel()).toBe("Email *");
      type(fieldOf(dialog)(label), label === "Contact" ? "Anonymisé" : "");
      expect(email.required).toBe(false);
    }
    // Only an invisible character, which the server cleans away: no change.
    type(fieldOf(dialog)("Téléphone"), "\u200B");
    expect(email.required).toBe(false);
  });

  it("affiche « — » et aucun lien mailto: quand l’adresse du contact est vide (contact anonymisé)", async () => {
    server.briefs = [
      brief(1, "Clinique du Nord"),
      { ...brief(7, "Hôpital du Golfe"), contactName: "Anonymisé", email: "" },
    ];
    mount();
    await openMission("Hôpital du Golfe");
    await screen.findByText("Amal Haddad");

    const details = screen.getByRole("region", {
      name: "Détails du brief BRIEF-7",
    });
    expect(details.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(
      within(details).getByText("Email").nextElementSibling!.textContent
    ).toBe("—");

    // With an address, the link stays.
    await openMission("Clinique du Nord");
    await screen.findByText("Jean Martin");
    expect(
      screen
        .getByRole("region", { name: "Détails du brief BRIEF-1" })
        .querySelector('a[href^="mailto:"]')!
        .getAttribute("href")
    ).toBe("mailto:rh@test.local");
  });
});
