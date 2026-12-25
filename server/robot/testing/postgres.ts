import { spawnSync } from "node:child_process";
import {
  chownSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { isLoopbackHost } from "./noNetwork";

/**
 * Le PostgreSQL des tests du robot (design § 9) : jamais une base distante.
 *
 *  - ROBOT_TEST_DATABASE_URL (la CI : le service postgres:16 du job quality) :
 *    l'URL d'un superutilisateur sur cette machine ; chaque fichier de test y
 *    crée sa propre base et ses rôles (robotTestDb.ts) ;
 *  - sinon les binaires de PostgreSQL 16 ou plus récent de la machine
 *    (ROBOT_TEST_POSTGRES_BIN, /usr/lib/postgresql/<version>/bin, puis le
 *    PATH ; une version plus ancienne est écartée) : un cluster jetable dans
 *    un dossier temporaire, sur un port libre, supprimé à la fin du fichier ;
 *  - sinon les tests PostgreSQL sont sautés en local, mais échouent en CI
 *    (CI=true) ou quand REQUIRE_POSTGRES=true : une CI sans base ne doit
 *    jamais paraître verte.
 */

export type TestPostgresPlan =
  | { kind: "external"; url: string }
  | { kind: "local"; binDir: string }
  | { kind: "missing"; required: boolean };

export type TestPostgres = {
  /** URL d'un superutilisateur, base « postgres ». */
  readonly url: string;
  readonly kind: "external" | "local";
  stop(): Promise<void>;
};

type PlanEnvironment = Readonly<Record<string, string | undefined>>;

const PROGRAMS = ["initdb", "pg_ctl", "postgres"];
const MINIMUM_MAJOR_VERSION = 16;

function hasPrograms(directory: string): boolean {
  return PROGRAMS.every(program => existsSync(path.join(directory, program)));
}

/** La version majeure des binaires d'un dossier (« postgres (PostgreSQL) 16.15 »), ou null. */
function majorVersion(directory: string): number | null {
  const result = spawnSync(path.join(directory, "postgres"), ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  const match = /\(PostgreSQL\)\s+(\d+)/.exec(result.stdout ?? "");
  return result.status === 0 && match ? Number(match[1]) : null;
}

/** Des binaires complets, de PostgreSQL 16 ou plus récent (createrole_self_grant, appartenances de PG 16). */
export function isUsableBinDir(directory: string): boolean {
  if (!hasPrograms(directory)) return false;
  const major = majorVersion(directory);
  return major !== null && major >= MINIMUM_MAJOR_VERSION;
}

/** Les dossiers où chercher les binaires, du plus précis au plus général. */
export function candidateBinDirs(env: PlanEnvironment): string[] {
  const candidates: string[] = [];
  if (env.ROBOT_TEST_POSTGRES_BIN) candidates.push(env.ROBOT_TEST_POSTGRES_BIN);
  const debian = "/usr/lib/postgresql";
  if (existsSync(debian))
    candidates.push(
      ...readdirSync(debian)
        .filter(
          version =>
            /^\d+$/.test(version) && Number(version) >= MINIMUM_MAJOR_VERSION
        )
        .sort((a, b) => Number(b) - Number(a))
        .map(version => path.join(debian, version, "bin"))
    );
  candidates.push(...(env.PATH ?? "").split(path.delimiter).filter(Boolean));
  return candidates;
}

/** Ce que les tests PostgreSQL feront dans cet environnement. */
export function testPostgresPlan(
  env: PlanEnvironment = process.env,
  binDirs: readonly string[] = candidateBinDirs(env),
  usable: (directory: string) => boolean = isUsableBinDir
): TestPostgresPlan {
  const url = env.ROBOT_TEST_DATABASE_URL;
  if (url) return { kind: "external", url };
  const binDir = binDirs.find(usable);
  if (binDir) return { kind: "local", binDir };
  return {
    kind: "missing",
    required: env.CI === "true" || env.REQUIRE_POSTGRES === "true",
  };
}

/** Le message d'échec d'une CI sans PostgreSQL. */
export const POSTGRES_REQUIRED_MESSAGE =
  "PostgreSQL requis (CI ou REQUIRE_POSTGRES) : définissez ROBOT_TEST_DATABASE_URL (service postgres:16) ou installez les binaires de PostgreSQL 16 ou plus récent";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no free port"))
      );
    });
  });
}

function run(command: string, args: string[], label: string) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.status !== 0)
    throw new Error(
      `${label} a échoué (${result.status ?? result.signal}) : ${(result.stderr || result.stdout || String(result.error ?? "")).slice(0, 2000)}`
    );
}

/** initdb refuse root : en root, le cluster appartient à l'utilisateur postgres de la machine. */
function asClusterUser(): {
  wrap: (program: string, args: string[]) => [string, string[]];
  uid?: number;
  gid?: number;
} {
  if (process.getuid?.() !== 0)
    return { wrap: (program, args) => [program, args] };
  const ids = (flag: string) => {
    const result = spawnSync("id", [flag, "postgres"], { encoding: "utf8" });
    if (result.status !== 0)
      throw new Error(
        "les tests tournent en root sans utilisateur postgres : lancez-les sous un autre utilisateur"
      );
    return Number(result.stdout.trim());
  };
  return {
    wrap: (program, args) => [
      "runuser",
      ["-u", "postgres", "--", program, ...args],
    ],
    uid: ids("-u"),
    gid: ids("-g"),
  };
}

async function startLocalCluster(binDir: string): Promise<TestPostgres> {
  const directory = mkdtempSync(path.join(tmpdir(), "robot-pg-"));
  const data = path.join(directory, "data");
  const user = asClusterUser();
  if (user.uid !== undefined && user.gid !== undefined)
    chownSync(directory, user.uid, user.gid);
  const port = await freePort();
  const program = (name: string) => path.join(binDir, name);
  const pgCtl = (...args: string[]) => user.wrap(program("pg_ctl"), args);

  let started = false;
  const stopNow = () => {
    if (started) {
      started = false;
      spawnSync(...pgCtl("-D", data, "-m", "immediate", "-w", "stop"), {
        timeout: 60_000,
      });
    }
    rmSync(directory, { recursive: true, force: true });
  };
  // Un processus de test interrompu n'oublie pas son cluster.
  process.once("exit", stopNow);
  try {
    run(
      ...user.wrap(program("initdb"), [
        "-D",
        data,
        "-E",
        "UTF8",
        "--no-locale",
        "-A",
        "trust",
        "-U",
        "postgres",
        "--no-sync",
      ]),
      "initdb"
    );
    run(
      ...pgCtl(
        "-D",
        data,
        "-w",
        "-t",
        "60",
        "-l",
        path.join(directory, "server.log"),
        "-o",
        `-p ${port} -k ${directory} -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=120`,
        "start"
      ),
      "pg_ctl start"
    );
    started = true;
  } catch (error) {
    stopNow();
    process.removeListener("exit", stopNow);
    throw error;
  }
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    kind: "local",
    async stop() {
      stopNow();
      process.removeListener("exit", stopNow);
    },
  };
}

/**
 * Démarre (ou rejoint) le PostgreSQL du plan. Lève une erreur quand il manque
 * et qu'il est requis ; null quand il manque et qu'on peut sauter.
 */
export async function startTestPostgres(
  plan: TestPostgresPlan = testPostgresPlan()
): Promise<TestPostgres | null> {
  switch (plan.kind) {
    case "external": {
      const host = new URL(plan.url).hostname;
      if (!isLoopbackHost(host))
        throw new Error(
          "ROBOT_TEST_DATABASE_URL doit désigner cette machine (127.0.0.1, localhost) : jamais une base distante"
        );
      return { url: plan.url, kind: "external", async stop() {} };
    }
    case "local":
      return startLocalCluster(plan.binDir);
    case "missing":
      if (plan.required) throw new Error(POSTGRES_REQUIRED_MESSAGE);
      return null;
  }
}
