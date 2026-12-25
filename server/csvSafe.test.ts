import { describe, expect, it } from "vitest";
import { csvSafeCell, csvSafeRow } from "../shared/csvSafe";

/**
 * Audit « Exports vers un tableur »: a cell of a file the robot writes never
 * becomes a formula, whatever the text read on the web starts with, and a
 * separator, a quote or a line break stays in its cell. The shared helper
 * lives in shared/; vitest reads the tests under server/ and client/.
 */

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

describe("cellule de tableur sûre (shared/csvSafe.ts)", () => {
  it("met une apostrophe devant = + - @, la tabulation, le retour chariot et le saut de ligne en tête", () => {
    for (const [value, expected] of [
      ["=1+1", `"'=1+1"`],
      [
        '=HYPERLINK("http://exemple.invalid","clic")',
        `"'=HYPERLINK(""http://exemple.invalid"",""clic"")"`,
      ],
      ["+33 1 23 45 67 89", `"'+33 1 23 45 67 89"`],
      ["-2+3", `"'-2+3"`],
      ["@SUM(A1:A2)", `"'@SUM(A1:A2)"`],
      ["\t=1+1", `"'\t=1+1"`],
      ["\r=1+1", `"'\r=1+1"`],
      ["\n=1+1", `"'\n=1+1"`],
      ["\r\n@cmd", `"'\r\n@cmd"`],
    ] as const)
      expect([value, csvSafeCell(value)]).toEqual([value, expected]);
  });

  it("met une apostrophe devant les formes pleine chasse et petites de ces signes", () => {
    for (const code of [
      0xff1d, 0xff0b, 0xff0d, 0xff20, 0xfe66, 0xfe62, 0xfe63, 0xfe6b,
    ]) {
      const value = `${cp(code)}1+1`;
      expect([code, csvSafeCell(value)]).toEqual([code, `"'${value}"`]);
    }
  });

  it("met une apostrophe devant tout blanc ou caractère invisible en tête, même suivi d’un texte ordinaire", () => {
    for (const blank of [
      " ",
      "  ",
      cp(0xa0),
      cp(0x2007),
      cp(0x202f),
      cp(0x3000),
      cp(0x2028),
      cp(0x2029),
      cp(0x0b),
      cp(0x0c),
      cp(0x00),
      cp(0x200b),
      cp(0xfeff),
      cp(0x200e),
      cp(0x2066),
    ]) {
      for (const rest of ["=1+1", "+33 6", "Clinique"]) {
        const value = `${blank}${rest}`;
        expect([value, csvSafeCell(value)]).toEqual([value, `"'${value}"`]);
      }
    }
  });

  it("double les guillemets intérieurs et met chaque cellule entre guillemets", () => {
    expect(csvSafeCell('Clinique "Les Pins"')).toBe('"Clinique ""Les Pins"""');
    expect(csvSafeCell('"')).toBe('""""');
    expect(csvSafeCell("a;b,c\nd")).toBe('"a;b,c\nd"');
    expect(csvSafeCell("Hôpital Cheikh Khalifa")).toBe(
      '"Hôpital Cheikh Khalifa"'
    );
    expect(csvSafeCell("مستشفى")).toBe('"مستشفى"');
    // A sign elsewhere than in first place stays as written.
    expect(csvSafeCell("Score = 72")).toBe('"Score = 72"');
    expect(csvSafeCell("a@exemple.invalid")).toBe('"a@exemple.invalid"');
  });

  it("écrit les nombres, les booléens et les valeurs absentes comme du texte entre guillemets", () => {
    expect(csvSafeCell(72)).toBe('"72"');
    expect(csvSafeCell(-3)).toBe(`"'-3"`);
    expect(csvSafeCell(12n)).toBe('"12"');
    expect(csvSafeCell(true)).toBe('"true"');
    expect(csvSafeCell(null)).toBe('""');
    expect(csvSafeCell(undefined)).toBe('""');
    expect(csvSafeCell("")).toBe('""');
  });

  it("joint une ligne par « ; », ou par « , » si on le demande, chaque cellule protégée", () => {
    const row = ["Clinique", "=1+1", 'Dit "oui"', null, 72];
    expect(csvSafeRow(row)).toBe('"Clinique";"\'=1+1";"Dit ""oui""";"";"72"');
    expect(csvSafeRow(row, ",")).toBe(
      '"Clinique","\'=1+1","Dit ""oui""","","72"'
    );
    expect(csvSafeRow([])).toBe("");
  });

  it("aucune cellule ne commence, une fois ouverte, par un signe ou un blanc : 5 000 valeurs tirées au hasard", () => {
    let seed = 28;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pieces = [
      "=",
      "+",
      "-",
      "@",
      "\t",
      "\r",
      "\n",
      " ",
      '"',
      ";",
      ",",
      "a",
      "1",
      cp(0xff1d),
      cp(0xff0b),
      cp(0xa0),
      cp(0x200b),
      cp(0x3000),
      "é",
      "م",
    ];
    for (let index = 0; index < 5_000; index += 1) {
      const value = Array.from(
        { length: 1 + Math.floor(next() * 6) },
        () => pieces[Math.floor(next() * pieces.length)]!
      ).join("");
      const cell = csvSafeCell(value);
      expect(cell.startsWith('"') && cell.endsWith('"')).toBe(true);
      // What the spreadsheet reads: the cell without its quotes, the doubled ones single.
      const read = cell.slice(1, -1).replace(/""/g, '"');
      expect(read.replace(/^'/, "")).toBe(value);
      const first = Array.from(read)[0];
      if (first !== undefined && first !== "'")
        expect([
          value,
          /^[=+\-@\s\p{Z}\p{Cc}\p{Cf}]/u.test(first.normalize("NFKC")),
        ]).toEqual([value, false]);
    }
  });
});
