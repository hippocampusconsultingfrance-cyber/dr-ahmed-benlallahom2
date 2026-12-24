import dgram from "node:dgram";
import dns, { lookup as importedLookup } from "node:dns";
import { resolveMx as importedResolveMx } from "node:dns/promises";
import { readFileSync } from "node:fs";
import http, { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  TEST_FILE,
  codeFilesUnder,
  resolvedRepositoryPath,
} from "../testing/moduleSpecifiers";
import { isLoopbackHost, useNoNetwork } from "./testing/noNetwork";

const network = useNoNetwork();

/**
 * ENF-34 and design § 9.3: no robot test reaches the network. Every test
 * file under server/robot installs the guard at its top, and the guard
 * refuses fetch, sockets and lookups to any other machine, every DNS query
 * and every UDP socket.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const GUARD = "server/robot/testing/noNetwork.ts";

/** Whether a test file imports the guard and calls `useNoNetwork()` at its top level. */
function installsGuard(fileName: string, source: string): boolean {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest);
  const importsGuard = file.statements.some(
    statement =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      `${resolvedRepositoryPath(fileName, statement.moduleSpecifier.text)}.ts` ===
        GUARD &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some(
        element => element.name.text === "useNoNetwork"
      )
  );
  const isGuardCall = (node: ts.Node | undefined) =>
    node !== undefined &&
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "useNoNetwork";
  const callsGuard = file.statements.some(
    statement =>
      (ts.isExpressionStatement(statement) &&
        isGuardCall(statement.expression)) ||
      (ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some(declaration =>
          isGuardCall(declaration.initializer)
        ))
  );
  return importsGuard && callsGuard;
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: NodeJS.ErrnoException) => error.code
  );

describe("aucun réseau dans les tests du robot (ENF-34)", () => {
  it("chaque test du robot pose la garde à son début", () => {
    const tests = codeFilesUnder(ROOT, "server/robot").filter(file =>
      TEST_FILE.test(file)
    );
    expect(tests).toEqual(
      expect.arrayContaining([
        "server/robot/config.test.ts",
        "server/robot/handlers.test.ts",
        "server/robot/robotTestsUseNoNetwork.test.ts",
      ])
    );
    expect(
      tests.filter(
        file =>
          !installsGuard(file, readFileSync(path.join(ROOT, file), "utf8"))
      )
    ).toEqual([]);
  });

  it("reconnaît une garde posée, et une garde absente ou enfouie dans un test", () => {
    const file = "server/robot/example.test.ts";
    const imported = 'import { useNoNetwork } from "./testing/noNetwork";\n';
    expect(installsGuard(file, `${imported}useNoNetwork();\n`)).toBe(true);
    expect(
      installsGuard(file, `${imported}const network = useNoNetwork();\n`)
    ).toBe(true);
    expect(installsGuard(file, imported)).toBe(false);
    expect(
      installsGuard(file, `${imported}it("x", () => { useNoNetwork(); });\n`)
    ).toBe(false);
    expect(
      installsGuard(
        file,
        'import { useNoNetwork } from "./autre";\nuseNoNetwork();\n'
      )
    ).toBe(false);
  });

  it("refuse fetch vers une autre machine", async () => {
    expect(await failure(fetch("https://exemple.invalid/chemin"))).toBe(
      "ECONNREFUSED"
    );
    expect(await failure(fetch(new Request("http://192.0.2.10:8080/")))).toBe(
      "ECONNREFUSED"
    );
  });

  it("refuse une connexion directe ou http vers une autre machine, sans requête DNS", async () => {
    const socketError = await new Promise<string | undefined>(resolve => {
      const socket = net.connect({ host: "192.0.2.10", port: 443 });
      socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
      socket.on("connect", () => resolve("connected"));
    });
    expect(socketError).toBe("ECONNREFUSED");
    const httpError = await new Promise<string | undefined>(resolve => {
      const request = http.get("http://exemple.invalid/");
      request.on("error", (error: NodeJS.ErrnoException) =>
        resolve(error.code)
      );
      request.on("response", () => resolve("answered"));
    });
    expect(httpError).toBe("ECONNREFUSED");
  });

  it("refuse la résolution d’un autre nom, par rappel, par promesse et par import nommé", async () => {
    const viaCallback = await new Promise<string | undefined>(resolve =>
      dns.lookup("exemple.invalid", (error: NodeJS.ErrnoException | null) =>
        resolve(error?.code)
      )
    );
    expect(viaCallback).toBe("ENOTFOUND");
    expect(await failure(dns.promises.resolve4("exemple.invalid"))).toBe(
      "ENOTFOUND"
    );
    const viaImport = await new Promise<string | undefined>(resolve =>
      importedLookup("exemple.invalid", (error: NodeJS.ErrnoException | null) =>
        resolve(error?.code)
      )
    );
    expect(viaImport).toBe("ENOTFOUND");
  });

  it("refuse toute requête DNS (resolve*, reverse, Resolver), même pour un nom de cette machine, et tout socket UDP", async () => {
    const viaCallback = (
      run: (callback: (error: NodeJS.ErrnoException | null) => void) => void
    ) =>
      new Promise<string | undefined>(resolve =>
        run(error => resolve(error?.code))
      );
    expect(
      await viaCallback(callback => dns.resolveMx("mx.invalid", callback))
    ).toBe("ENOTFOUND");
    expect(await failure(dns.promises.resolveTxt("txt.invalid"))).toBe(
      "ENOTFOUND"
    );
    expect(await failure(importedResolveMx("import.invalid"))).toBe(
      "ENOTFOUND"
    );
    expect(
      await viaCallback(callback =>
        new dns.Resolver().resolve4("resolver.invalid", callback)
      )
    ).toBe("ENOTFOUND");
    expect(
      await failure(new dns.promises.Resolver().resolveAny("promesse.invalid"))
    ).toBe("ENOTFOUND");
    expect(await failure(dns.promises.reverse("192.0.2.20"))).toBe("ENOTFOUND");
    expect(await failure(dns.promises.resolve4("localhost"))).toBe("ENOTFOUND");
    expect(await failure(dns.promises.lookupService("192.0.2.30", 22))).toBe(
      "ENOTFOUND"
    );
    expect(() => dgram.createSocket("udp4")).toThrow(/refused/);
  });

  it("laisse joindre cette machine", async () => {
    const server = createServer((_request, response) => response.end("local"));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(await response.text()).toBe("local");
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
    for (const host of ["localhost", "127.0.0.1", "[::1]", "::1"])
      expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ["exemple.fr", "10.0.0.1", "127.example", "", null])
      expect(isLoopbackHost(host), String(host)).toBe(false);
  });

  it("note chaque cible refusée, et n’installe la garde qu’une fois", () => {
    expect(useNoNetwork()).toBe(network);
    expect(network.refused).toEqual([
      "fetch exemple.invalid",
      "fetch 192.0.2.10",
      "connect 192.0.2.10:443",
      "connect exemple.invalid:80",
      "dns exemple.invalid",
      "dns exemple.invalid",
      "dns exemple.invalid",
      "dns mx.invalid",
      "dns txt.invalid",
      "dns import.invalid",
      "dns resolver.invalid",
      "dns promesse.invalid",
      "dns 192.0.2.20",
      "dns localhost",
      "dns 192.0.2.30",
      "dgram",
    ]);
  });
});
