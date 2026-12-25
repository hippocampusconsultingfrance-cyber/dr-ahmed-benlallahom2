import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { codeFilesUnder } from "../testing/moduleSpecifiers";
import { isForbiddenVariable } from "./config";
import { useNoNetwork } from "./testing/noNetwork";

useNoNetwork();

/**
 * ENF-01 (« revue des variables »): every variable of the environment the
 * code of server/ and shared/ reads is either forbidden to the robot (a
 * site variable: core refusal), one of the robot's own (ROBOT_…), CRON_SECRET
 * (OD-8), or listed below as holding no secret, with its reason. A new site
 * variable therefore fails this test until it is classified.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** The robot project's own value, under the name Vercel imposes (OD-8). */
const EXEMPTED = new Set(["CRON_SECRET"]);

/** Variables that hold no secret, and why a robot project could see them. */
const NON_SECRET_VARIABLES: Readonly<Record<string, string>> = {
  NODE_ENV: "runtime mode",
  VERCEL: "set by Vercel on every build and function",
  VERCEL_ENV: "set by Vercel: production, preview or development",
  TZ: "time zone of the process",
  PATH: "executable search path",
  PORT: "local server port",
  VITEST: "set by vitest",
  CI: "set by continuous integration: the PostgreSQL tests fail there instead of skipping",
  REQUIRE_POSTGRES:
    "local switch: the PostgreSQL tests fail instead of skipping (design § 9.2)",
  CHROMIUM: "browser path of the visual and browser tests",
  RUN_EXTERNAL_SECURITY_TESTS:
    "opt-in switch of tests that reach real services",
  ADM26_PHONE_CORPORA: "test corpus switch",
  LOCAL_STRIPE_API_URL: "loopback payment double of `pnpm dev`",
  VITE_TURNSTILE_SITE_KEY: "public site key, published in the browser",
  MEDICAL_QUESTION_RESPONSE_DELAY_TEXT: "text shown to patients",
  CONSULTATION_FROM_EMAIL: "sender of the patient emails",
  CONSULTATION_MODALITY_TEXT: "text printed in the patient emails",
  INVOICE_SELLER_NAME: "text printed on the invoices",
  INVOICE_SELLER_LEGAL_FORM: "text printed on the invoices",
  INVOICE_SELLER_CAPITAL: "text printed on the invoices",
  INVOICE_SELLER_RCS: "text printed on the invoices",
  INVOICE_SELLER_ADDRESS: "text printed on the invoices",
  INVOICE_SELLER_EMAIL: "address printed on the invoices",
  INVOICE_SELLER_VAT_NUMBER: "number printed on the invoices",
  INVOICE_VAT_MENTION: "text printed on the invoices",
};

const VARIABLE_NAME = /^[A-Z][A-Z0-9_]+$/;
const ENVIRONMENT_OBJECT = /^(?:env|environment|processEnv)$/;
/** A function that reads or sets a variable by name: envValue(env, "X"), vi.stubEnv("X", …). */
const ENVIRONMENT_FUNCTION = /env/i;

/**
 * The names of variables a source reads: `process.env.X`,
 * `process.env["X"]`, `env.X` / `environment.X` (the environment passed
 * as an argument), a name given to a function that reads one
 * (`envValue(env, "X")`, `vi.stubEnv("X")`), and the value of a constant
 * named …_VARIABLE (`environment[LOCAL_STRIPE_API_URL_VARIABLE]`).
 */
function environmentVariablesRead(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest);
  const found = new Set<string>();
  const isEnvironment = (node: ts.Expression) =>
    (ts.isIdentifier(node) && ENVIRONMENT_OBJECT.test(node.text)) ||
    (ts.isPropertyAccessExpression(node) &&
      node.name.text === "env" &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "process");
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      isEnvironment(node.expression) &&
      VARIABLE_NAME.test(node.name.text)
    )
      found.add(node.name.text);
    if (
      ts.isElementAccessExpression(node) &&
      isEnvironment(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      VARIABLE_NAME.test(node.argumentExpression.text)
    )
      found.add(node.argumentExpression.text);
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : "";
      if (ENVIRONMENT_FUNCTION.test(callee))
        for (const argument of node.arguments)
          if (
            ts.isStringLiteralLike(argument) &&
            VARIABLE_NAME.test(argument.text)
          )
            found.add(argument.text);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text.endsWith("_VARIABLE") &&
      node.initializer &&
      ts.isStringLiteralLike(node.initializer) &&
      VARIABLE_NAME.test(node.initializer.text)
    )
      found.add(node.initializer.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found];
}

function variablesReadUnder(...directories: string[]) {
  const byName = new Map<string, string[]>();
  for (const file of directories.flatMap(directory =>
    codeFilesUnder(ROOT, directory)
  ))
    for (const name of environmentVariablesRead(
      file,
      readFileSync(path.join(ROOT, file), "utf8")
    ))
      byName.set(name, [...(byName.get(name) ?? []), file]);
  return byName;
}

const classified = (name: string) =>
  isForbiddenVariable(name) ||
  name.startsWith("ROBOT_") ||
  EXEMPTED.has(name) ||
  Object.hasOwn(NON_SECRET_VARIABLES, name);

describe("revue des variables lues par le code (ENF-01)", () => {
  const read = variablesReadUnder("server", "shared");

  it("lit bien les variables du site, de toutes les façons dont le code les lit", () => {
    expect([...read.keys()]).toEqual(
      expect.arrayContaining([
        "CANDIDATE_AUTH_PEPPER",
        "STRIPE_SECRET_KEY",
        "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
        "CONSULTATION_REPLY_TO",
        "LOCAL_STRIPE_API_URL",
        "HEALTHCHECK_URL_RECRUITMENT_PROCESSING",
        "CRON_SECRET",
      ])
    );
  });

  it("classe chaque variable lue sous server/ et shared/ : interdite au robot, propre au robot, ou sans secret", () => {
    const unclassified = [...read.entries()]
      .filter(([name]) => !classified(name))
      .map(([name, files]) => `${name} (${files[0]})`);
    expect(unclassified, "variables to classify").toEqual([]);
  });

  it("ne garde dans la liste sans secret que des noms encore lus, qui ne sont ni interdits ni des clés", () => {
    for (const name of Object.keys(NON_SECRET_VARIABLES)) {
      expect(read.has(name), `${name} still read`).toBe(true);
      expect(isForbiddenVariable(name), `${name} not forbidden`).toBe(false);
    }
    expect(
      Object.keys(NON_SECRET_VARIABLES).filter(name =>
        /SECRET|TOKEN|PASSWORD|PEPPER|_KEY$/.test(name)
      )
    ).toEqual(["VITE_TURNSTILE_SITE_KEY"]);
  });

  it("repère chaque façon de lire une variable", () => {
    expect(
      environmentVariablesRead(
        "example.ts",
        [
          "const a = process.env.ALPHA_ONE;",
          'const b = process.env["BRAVO_TWO"];',
          "const c = env.CHARLIE_THREE ?? environment.DELTA_FOUR;",
          'const d = envValue(env, "ECHO_FIVE", PATTERN);',
          'vi.stubEnv("FOXTROT_SIX", "1");',
          'export const GOLF_VARIABLE = "GOLF_SEVEN";',
          "const e = process.env?.HOTEL_EIGHT;",
          'const ignored = { INDIA_NINE: "x" }; const f = config.JULIET_TEN; const g = "KILO_ELEVEN";',
        ].join("\n")
      ).sort()
    ).toEqual([
      "ALPHA_ONE",
      "BRAVO_TWO",
      "CHARLIE_THREE",
      "DELTA_FOUR",
      "ECHO_FIVE",
      "FOXTROT_SIX",
      "GOLF_SEVEN",
      "HOTEL_EIGHT",
    ]);
  });
});
