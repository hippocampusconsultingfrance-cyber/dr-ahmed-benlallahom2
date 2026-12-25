import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";

describe("briefs Employeurs multilingues", () => {
  it("localise les statuts, actions et résultats de shortlist dans les quatre langues actives", async () => {
    const source = await readFile(
      new URL("./EmployerBriefsTab.tsx", import.meta.url),
      "utf8"
    );
    expect(source).toContain("const briefCopy = {");
    expect(source).toContain("const { language } = useLanguage();");
    expect(source).toContain("copy.statuses");
    expect(source).toContain("{copy.title}");
    expect(source).toContain("{copy.viewProfiles}");
    expect(source).toContain("{copy.shortlistAssisted}");
    expect(source).toContain("{copy.humanReview}");
    expect(source).toContain("{copy.previous}");
  });

  it("donne au formulaire de mission ses libellés dans chacune des quatre langues (D2)", async () => {
    const source = await readFile(
      new URL("./EmployerBriefsTab.tsx", import.meta.url),
      "utf8"
    );
    // One missionForm block per language (fr, en, de, zh), each with its field refusals.
    expect(source.match(/^ {4}missionForm: \{$/gm)).toHaveLength(4);
    expect(source.match(/^ {6}refusals: \{$/gm)).toHaveLength(4);
    // What « * » means, and what a contact address changed implies (D5).
    expect(source.match(/^ {6}requiredLegend: "/gm)).toHaveLength(4);
    expect(source.match(/^ {6}emailChangeWarning:$/gm)).toHaveLength(4);
    expect(source).toContain("{copy.missionForm.newMission}");
    expect(source).toContain("{copy.missionForm.edit}");
    expect(source).toContain("copy={missionFormCopy}");
  });
});
