import { afterEach, describe, expect, it, vi } from "vitest";
import { URGENT_ALERT_KINDS } from "../../shared/prospection/constants";
import { useNoNetwork } from "./testing/noNetwork";
import {
  URGENT_ALERT_INTERVAL_MS,
  URGENT_ALERT_TIMEOUT_MS,
  createMemoryUrgentChannel,
  createUrgentChannel,
  urgentAlertPayload,
} from "./urgentChannel";

const network = useNoNetwork();

const URL_WITH_SECRET = "https://alertes.example/hook/9c1e-secret";

function recordingFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("canal urgent propre au robot (server/robot/urgentChannel.ts)", () => {
  it("poste { kind, reference, link } en JSON, sans suivre de redirection, au seul ROBOT_URGENT_ALERT_URL", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const channel = createUrgentChannel({
      url: URL_WITH_SECRET,
      adminBaseUrl: "https://site.example",
      fetchImpl,
    });
    await expect(
      channel.send({ kind: "message_not_sent", reference: "MSG-ABCDEFGHJK23" })
    ).resolves.toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL_WITH_SECRET);
    expect(calls[0]!.init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      kind: "message_not_sent",
      reference: "MSG-ABCDEFGHJK23",
      link: "https://site.example/admin?tab=prospection&ref=MSG-ABCDEFGHJK23",
    });
  });

  it("n’envoie rien sans adresse https", async () => {
    const { calls, fetchImpl } = recordingFetch();
    for (const url of [
      null,
      "",
      "http://alertes.example/hook",
      "pas une adresse",
    ])
      await expect(
        createUrgentChannel({ url, fetchImpl }).send({
          kind: "general_stop",
          reference: "x",
        })
      ).resolves.toBe("unconfigured");
    expect(calls).toEqual([]);
  });

  it("n’envoie qu’une alerte de chaque type par heure, et retente après un échec", async () => {
    let now = 1_000_000;
    let status = 200;
    const calls: string[] = [];
    const fetchImpl = (async (_url: URL | string, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)).kind);
      return new Response(null, { status });
    }) as typeof fetch;
    const channel = createUrgentChannel({
      url: URL_WITH_SECRET,
      fetchImpl,
      now: () => now,
    });
    const send = (kind: "general_stop" | "push_failed") =>
      channel.send({ kind, reference: "REF-1" });
    expect(await send("general_stop")).toBe("sent");
    expect(await send("general_stop")).toBe("throttled");
    expect(await send("push_failed")).toBe("sent");
    now += URGENT_ALERT_INTERVAL_MS - 1;
    expect(await send("general_stop")).toBe("throttled");
    now += 1;
    status = 500;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await send("general_stop")).toBe("failed");
    status = 200;
    expect(await send("general_stop")).toBe("sent");
    expect(calls).toEqual([
      "general_stop",
      "push_failed",
      "general_stop",
      "general_stop",
    ]);
    expect(URGENT_ALERT_INTERVAL_MS).toBe(60 * 60_000);
  });

  it("abandonne au bout de 3 s sans jamais lever d’exception, et ne journalise que le nom de la variable", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchImpl = ((_url: URL | string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        );
      })) as typeof fetch;
    const channel = createUrgentChannel({ url: URL_WITH_SECRET, fetchImpl });
    const outcome = channel.send({ kind: "complaint", reference: "EVT-1" });
    await vi.advanceTimersByTimeAsync(URGENT_ALERT_TIMEOUT_MS - 1);
    let settled = false;
    void outcome.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toBe("failed");
    expect(URGENT_ALERT_TIMEOUT_MS).toBe(3_000);
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("ROBOT_URGENT_ALERT_URL");
    expect(logged).not.toContain("9c1e-secret");
  });

  it("ne laisse passer dans la référence que des codes et des références : jamais une adresse", () => {
    const payload = urgentAlertPayload({
      kind: "configuration_refused",
      reference:
        "forbidden_variable_present:STRIPE_SECRET_KEY,accueil@exemple.fr <x>,handoff_key_not_committed,MSG-7K2Q",
    });
    expect(payload.reference).toBe(
      "forbidden_variable_present:STRIPE_SECRET_KEY,reference_refused,handoff_key_not_committed,MSG-7K2Q"
    );
    expect(payload.link).toBeNull();
    for (const address of [
      "accueil@exemple.fr",
      "accueil exemple.fr",
      "exemple.fr",
      "Accueil.Clinique",
      "code:accueil@exemple.fr",
    ]) {
      const { reference } = urgentAlertPayload({
        kind: "complaint",
        reference: `EVT-1,${address}`,
      });
      expect(reference, address).toBe("EVT-1,reference_refused");
      for (const piece of address.split(/[@ .:]/).filter(p => p.length > 3))
        expect(reference, address).not.toContain(piece);
    }
    expect(
      urgentAlertPayload(
        { kind: "general_stop", reference: "x".repeat(500) },
        "https://site.example"
      )
    ).toEqual({
      kind: "general_stop",
      reference: "x".repeat(200),
      link: "https://site.example/admin?tab=prospection",
    });
    expect(
      urgentAlertPayload(
        { kind: "general_stop", reference: "REC-1" },
        "http://site.example"
      ).link
    ).toBeNull();
  });

  it("tient pour urgente une transmission scellée illisible (design § 7.5.2), comme la liste du § 6.6", () => {
    expect(URGENT_ALERT_KINDS).toEqual(
      expect.arrayContaining([
        "general_stop",
        "pepper_mismatch",
        "configuration_refused",
        "opposition_forward_failed",
        "handoff_unreadable",
      ])
    );
    expect(URGENT_ALERT_KINDS).toHaveLength(14);
    expect(URGENT_ALERT_KINDS).not.toContain("inbox_stale");
  });

  it("refuse un type d’alerte qui n’est pas urgent", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const channel = createUrgentChannel({ url: URL_WITH_SECRET, fetchImpl });
    await expect(
      channel.send({
        kind: "inbox_stale" as (typeof URGENT_ALERT_KINDS)[number],
        reference: "x",
      })
    ).resolves.toBe("refused");
    expect(calls).toEqual([]);
  });

  it("garde en mémoire, pour pnpm robot:dev, ce qu’il aurait envoyé", async () => {
    const channel = createMemoryUrgentChannel("https://site.example");
    await channel.send({ kind: "push_failed", reference: "MSG-1" });
    expect(channel.sent).toEqual([
      {
        kind: "push_failed",
        reference: "MSG-1",
        link: "https://site.example/admin?tab=prospection&ref=MSG-1",
      },
    ]);
  });

  it("n’a tenté aucune connexion réseau réelle", () => {
    expect(network.refused).toEqual([]);
  });
});
