import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const config = JSON.parse(
  readFileSync(new URL("../vercel.json", import.meta.url), "utf8")
) as { regions?: string[] };

describe("région des fonctions Vercel", () => {
  // The Neon database runs in Frankfurt (aws-eu-central-1) and the Blob store
  // in Paris. Without this key the functions ran in iad1, in the United
  // States: every request then processed personal data outside the EU and
  // crossed the Atlantic for each query (OPS-10, EXPL-16).
  it("fait tourner les fonctions à Francfort, à côté de la base", () => {
    expect(config.regions).toEqual(["fra1"]);
  });
});
