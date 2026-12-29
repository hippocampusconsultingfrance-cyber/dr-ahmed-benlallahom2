import { describe, expect, it } from "vitest";
import {
  DAILY_SILENT_MS,
  HEARTBEAT_SILENT_MS,
  robotMarkTime,
  robotPresence,
} from "../shared/prospection/robotPresence";

const now = new Date("2026-12-29T10:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("robotPresence", () => {
  it("dit « jamais vu » sans aucune marque, l'état laissé par 0007", () => {
    expect(robotPresence({ heartbeatAt: null, dailyAt: null }, now)).toBe(
      "never_seen"
    );
    expect(
      robotPresence({ heartbeatAt: undefined, dailyAt: undefined }, now)
    ).toBe("never_seen");
  });

  it("dit « en service » avec un battement récent, passe quotidienne faite ou non", () => {
    expect(
      robotPresence({ heartbeatAt: ago(60_000), dailyAt: null }, now)
    ).toBe("alive");
    expect(
      robotPresence(
        { heartbeatAt: ago(60_000), dailyAt: ago(3_600_000).toISOString() },
        now
      )
    ).toBe("alive");
  });

  it("dit « silencieux » quand le battement ou la passe quotidienne manquent trop longtemps", () => {
    expect(
      robotPresence(
        { heartbeatAt: ago(HEARTBEAT_SILENT_MS + 1), dailyAt: ago(60_000) },
        now
      )
    ).toBe("silent");
    expect(
      robotPresence(
        { heartbeatAt: ago(60_000), dailyAt: ago(DAILY_SILENT_MS + 1) },
        now
      )
    ).toBe("silent");
    expect(
      robotPresence({ heartbeatAt: null, dailyAt: ago(60_000) }, now)
    ).toBe("silent");
  });

  it("garde la limite exacte comme encore en service", () => {
    expect(
      robotPresence(
        {
          heartbeatAt: ago(HEARTBEAT_SILENT_MS),
          dailyAt: ago(DAILY_SILENT_MS),
        },
        now.getTime()
      )
    ).toBe("alive");
  });

  it("lit les marques venues de la base", () => {
    expect(robotMarkTime("2026-12-29T09:00:00Z")).toBe(
      Date.parse("2026-12-29T09:00:00Z")
    );
    expect(robotMarkTime("pas une date")).toBeNull();
    expect(robotMarkTime(null)).toBeNull();
  });
});
