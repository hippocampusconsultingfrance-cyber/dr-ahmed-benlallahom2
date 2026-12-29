import { describe, expect, it } from "vitest";
import { robotStateOf } from "./robotMarks";

/**
 * L'état du robot que les droits des personnes et les imports montrent :
 * celui de robotPresence, et, pour un robot silencieux, la marque qui
 * manque, pour dire depuis quand.
 */

const NOW = new Date("2026-12-29T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

describe("état du robot pour les commandes de l'onglet", () => {
  it("jamais vu : aucune marque, aucune date", () => {
    expect(robotStateOf({ heartbeatAt: null, dailyAt: null }, NOW)).toEqual({
      presence: "never_seen",
      since: null,
    });
  });

  it("en service : battement récent, passe quotidienne récente ou pas encore faite", () => {
    for (const dailyAt of [null, ago(60)])
      expect(robotStateOf({ heartbeatAt: ago(1), dailyAt }, NOW)).toEqual({
        presence: "alive",
        since: null,
      });
  });

  it("silencieux depuis son dernier battement, ou depuis sa dernière passe quotidienne quand le battement est récent", () => {
    expect(
      robotStateOf({ heartbeatAt: ago(20), dailyAt: ago(60) }, NOW)
    ).toEqual({ presence: "silent", since: ago(20).toISOString() });
    expect(
      robotStateOf({ heartbeatAt: ago(1), dailyAt: ago(30 * 60) }, NOW)
    ).toEqual({ presence: "silent", since: ago(30 * 60).toISOString() });
    // Une passe quotidienne sans aucun battement : silencieux, sans date de battement.
    expect(robotStateOf({ heartbeatAt: null, dailyAt: ago(60) }, NOW)).toEqual({
      presence: "silent",
      since: null,
    });
    // Une marque lue en texte (pg-proxy, neon-http) vaut une Date.
    expect(
      robotStateOf(
        { heartbeatAt: "2026-12-29 11:40:00+00", dailyAt: null },
        NOW
      )
    ).toEqual({ presence: "silent", since: ago(20).toISOString() });
  });
});
