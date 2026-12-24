import { describe, expect, it } from "vitest";
// The site's list, read by this test only: the robot's code never imports server/_core/env.ts.
import { PRODUCTION_REQUIRED_ENVIRONMENT_VARIABLES } from "../_core/env";
import {
  FORBIDDEN_VARIABLE_NAMES,
  forbiddenVariablesPresent,
  isForbiddenVariable,
} from "./config";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * Decision 9 and the audit's « Contrôle de configuration du robot »: if one
 * of the variables the site requires appears in the robot's project, the
 * robot refuses to start. The robot keeps its own copy of the list; this
 * test fails as soon as the site requires a new variable the copy lacks.
 */
describe("variables interdites au robot, en phase avec la liste du site", () => {
  it("refuse chaque variable que le site exige en production, sauf CRON_SECRET (OD-8)", () => {
    expect(PRODUCTION_REQUIRED_ENVIRONMENT_VARIABLES).toHaveLength(14);
    for (const name of PRODUCTION_REQUIRED_ENVIRONMENT_VARIABLES) {
      expect(isForbiddenVariable(name), name).toBe(name !== "CRON_SECRET");
      if (name !== "CRON_SECRET")
        expect(
          (FORBIDDEN_VARIABLE_NAMES as readonly string[]).includes(name),
          `${name} named in FORBIDDEN_VARIABLE_NAMES`
        ).toBe(true);
    }
  });

  it("refuse aussi l’ancien nom accepté par le site (OWNER_OPEN_ID)", () => {
    expect(isForbiddenVariable("OWNER_OPEN_ID")).toBe(true);
  });

  it("relève toutes les variables du site présentes ensemble, triées", () => {
    const env = Object.fromEntries(
      PRODUCTION_REQUIRED_ENVIRONMENT_VARIABLES.map(name => [name, "valeur"])
    );
    expect(forbiddenVariablesPresent(env)).toEqual(
      PRODUCTION_REQUIRED_ENVIRONMENT_VARIABLES.filter(
        name => name !== "CRON_SECRET"
      ).sort()
    );
  });
});
