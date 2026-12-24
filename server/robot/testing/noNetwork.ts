import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

/**
 * No network in the robot's tests (ENF-34, design § 9.3), modelled on
 * e2e/support/egress.mjs: every robot test file calls `useNoNetwork()` at
 * its top (robotTestsUseNoNetwork.test.ts checks it), and so does
 * `pnpm robot:dev`. From then on, in that process:
 *  - fetch() to another machine fails at once;
 *  - a socket to another machine fails at once, without a DNS request
 *    (http, https and every client built on net or tls);
 *  - a lookup of another name fails at once, and so does every DNS query
 *    (resolve*, reverse, Resolver instances), whatever the name;
 *  - a datagram (UDP) socket cannot be created.
 * This machine (localhost, 127.x.x.x, ::1) stays reachable: the
 * PostgreSQL of the tests and a local double. Each refusal is recorded, so a
 * test can also check that nothing tried. A real service is reached
 * through a fake given to the code under test, never through this guard.
 *
 * It holds until the process ends: vitest runs each test file in a process
 * of its own (forks pool, isolated), and does not use the network itself.
 */

export type NoNetworkGuard = {
  /** The refused targets, in order (`fetch host`, `connect host:port`, `dns host`, `dgram`). */
  readonly refused: readonly string[];
};

const LOOPBACK =
  /^(?:localhost|127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/i;

/** This machine, by name or loopback address, with or without the brackets of a URL. */
export function isLoopbackHost(host: string | undefined | null): boolean {
  return Boolean(host) && LOOPBACK.test(host!.replace(/^\[(.*)\]$/, "$1"));
}

function refusal(target: string) {
  return Object.assign(
    new Error(
      `${target} refused: the robot's tests and local runs have no network`
    ),
    { code: "ECONNREFUSED", syscall: "connect" }
  );
}

let installed: { refused: string[] } | null = null;

export function useNoNetwork(): NoNetworkGuard {
  if (installed) return installed;
  const state = { refused: [] as string[] };
  installed = state;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const href =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : String(input);
    let host: string | null;
    try {
      host = new URL(href).hostname;
    } catch {
      host = null;
    }
    if (isLoopbackHost(host)) return originalFetch(input, init);
    const target = `fetch ${host ?? "<invalid URL>"}`;
    state.refused.push(target);
    return Promise.reject(refusal(target));
  };

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options =
      first !== null && typeof first === "object"
        ? (first as { host?: string; port?: number; path?: string })
        : {
            port: first as number,
            host: typeof args[1] === "string" ? args[1] : undefined,
          };
    const ipc =
      Boolean(options.path) ||
      (typeof first === "string" && !/^\d+$/.test(first));
    // Without a host, Node connects to localhost.
    if (ipc || options.host === undefined || isLoopbackHost(options.host))
      return (connect as (...values: unknown[]) => net.Socket).apply(
        this,
        args
      );
    const target = `connect ${options.host}:${options.port}`;
    state.refused.push(target);
    process.nextTick(() => this.destroy(refusal(target)));
    return this;
  } as typeof net.Socket.prototype.connect;

  const refuseName = (hostname: unknown) => {
    const target = `dns ${String(hostname)}`;
    state.refused.push(target);
    return Object.assign(refusal(target), {
      code: "ENOTFOUND",
      syscall: "getaddrinfo",
    });
  };
  // lookup and lookupService ask the system's resolver, which answers this
  // machine's names itself: they pass for a loopback name or address. Every
  // resolve* and reverse queries DNS servers over the network (c-ares),
  // whatever the name: always refused. Patched in the module, in
  // dns.promises (also node:dns/promises) and on both Resolver classes,
  // whose instances query the servers themselves.
  const systemResolver = new Set(["lookup", "lookupService"]);
  const patchDns = (target: Record<string, unknown>, promises: boolean) => {
    for (const name of Object.getOwnPropertyNames(target)) {
      const original = target[name];
      if (
        typeof original !== "function" ||
        !(
          systemResolver.has(name) ||
          name === "reverse" ||
          name.startsWith("resolve")
        )
      )
        continue;
      target[name] = function (
        this: unknown,
        hostname: unknown,
        ...rest: unknown[]
      ) {
        if (
          systemResolver.has(name) &&
          typeof hostname === "string" &&
          isLoopbackHost(hostname)
        )
          return (original as (...values: unknown[]) => unknown).apply(this, [
            hostname,
            ...rest,
          ]);
        const error = refuseName(hostname);
        if (promises) return Promise.reject(error);
        const callback = rest[rest.length - 1];
        if (typeof callback === "function")
          process.nextTick(() => (callback as (error: Error) => void)(error));
        return undefined;
      };
    }
  };
  patchDns(dns as unknown as Record<string, unknown>, false);
  patchDns(dns.Resolver.prototype as unknown as Record<string, unknown>, false);
  patchDns(dns.promises as unknown as Record<string, unknown>, true);
  patchDns(
    dns.promises.Resolver.prototype as unknown as Record<string, unknown>,
    true
  );

  // No robot code uses UDP: a datagram socket fails at once.
  dgram.createSocket = (() => {
    state.refused.push("dgram");
    throw refusal("dgram");
  }) as typeof dgram.createSocket;

  // `import { lookup } from "node:dns"` reads the patched functions too.
  syncBuiltinESMExports();
  return state;
}
