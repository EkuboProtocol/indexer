import postgres, { type Sql } from "postgres";

export interface PgContainer {
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly adminUrl: string;
  urlFor(database: string): string;
  createDatabase(database: string, template?: string): Promise<string>;
  dropDatabase(database: string): Promise<void>;
  stop(): Promise<void>;
}

export interface StartPgContainerOptions {
  name: string;
  image?: string;
  password?: string;
  user?: string;
  database?: string;
  timeoutMs?: number;
}

const activeContainers = new Set<string>();
let cleanupRegistered = false;

function registerSignalCleanup() {
  if (cleanupRegistered) return;
  cleanupRegistered = true;

  const cleanup = () => {
    for (const name of [...activeContainers]) {
      try {
        Bun.spawnSync(["docker", "rm", "-f", name], {
          stdout: "ignore",
          stderr: "ignore",
        });
      } catch {
        // best effort
      }
      activeContainers.delete(name);
    }
  };

  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });
}

async function execDocker(args: string[]): Promise<string> {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `docker ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`,
    );
  }
  return stdout.trim();
}

function removeContainerForce(name: string): void {
  Bun.spawnSync(["docker", "rm", "-f", name], {
    stdout: "ignore",
    stderr: "ignore",
  });
}

async function resolveMappedPort(name: string): Promise<number> {
  const portOutput = await execDocker(["port", name, "5432/tcp"]);
  const portMatch = /:(\d+)\s*$/m.exec(portOutput);
  if (!portMatch) {
    throw new Error(
      `Could not determine mapped port for ${name}: ${portOutput}`,
    );
  }
  return Number(portMatch[1]);
}

async function probeTcpReady(
  user: string,
  password: string,
  host: string,
  port: number,
  database: string,
): Promise<boolean> {
  try {
    const probe: Sql = postgres(
      `postgres://${user}:${password}@${host}:${port}/${database}`,
      { max: 1, connect_timeout: 2, onnotice: () => {} },
    );
    await probe`SELECT 1`;
    await probe.end({ timeout: 2 });
    return true;
  } catch {
    // TCP may lag a moment behind Unix socket readiness.
    return false;
  }
}

async function waitForPostgresReady(params: {
  name: string;
  user: string;
  password: string;
  host: string;
  port: number;
  database: string;
  timeoutMs: number;
}): Promise<void> {
  const deadline = Date.now() + params.timeoutMs;
  while (true) {
    const check = Bun.spawnSync(
      [
        "docker",
        "exec",
        params.name,
        "pg_isready",
        "-U",
        params.user,
        "-d",
        params.database,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    if (
      check.exitCode === 0 &&
      (await probeTcpReady(
        params.user,
        params.password,
        params.host,
        params.port,
        params.database,
      ))
    ) {
      return;
    }
    if (Date.now() > deadline) {
      const logs = await execDocker([
        "logs",
        "--tail",
        "50",
        params.name,
      ]).catch(() => "");
      throw new Error(
        `Timed out waiting for Postgres container ${params.name} to become ready.\n${logs}`,
      );
    }
    await Bun.sleep(150);
  }
}

export async function startPgContainer(
  options: StartPgContainerOptions,
): Promise<PgContainer> {
  registerSignalCleanup();

  const image = options.image ?? "postgres:18";
  const password = options.password ?? "parity";
  const user = options.user ?? "postgres";
  const database = options.database ?? "postgres";
  const timeoutMs = options.timeoutMs ?? 60_000;
  const name = options.name;

  // Ensure no stale container with the same name exists.
  removeContainerForce(name);

  // In postgres:18+, default PGDATA is /var/lib/postgresql/18/docker, so mounting
  // tmpfs at /var/lib/postgresql covers it cleanly with maximum speed.
  await execDocker([
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    "-e",
    `POSTGRES_USER=${user}`,
    "-e",
    `POSTGRES_DB=${database}`,
    "--tmpfs",
    "/var/lib/postgresql:rw,size=1g",
    "-p",
    "127.0.0.1::5432",
    image,
    "-c",
    "fsync=off",
    "-c",
    "synchronous_commit=off",
    "-c",
    "full_page_writes=off",
    "-c",
    "max_connections=100",
    "-c",
    "shared_buffers=256MB",
    "-c",
    "log_min_messages=warning",
  ]);
  activeContainers.add(name);

  try {
    const port = await resolveMappedPort(name);
    const host = "127.0.0.1";

    // Wait for pg_isready AND actual TCP connectivity.
    await waitForPostgresReady({
      name,
      user,
      password,
      host,
      port,
      database,
      timeoutMs,
    });

    const urlFor = (db: string) =>
      `postgres://${user}:${password}@${host}:${port}/${encodeURIComponent(db)}`;
    const adminUrl = urlFor(database);

    const admin = postgres(adminUrl, {
      max: 2,
      onnotice: () => {},
    });

    const quoteIdent = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

    return {
      name,
      host,
      port,
      adminUrl,
      urlFor,
      async createDatabase(db: string, template?: string): Promise<string> {
        await admin.unsafe(
          `DROP DATABASE IF EXISTS ${quoteIdent(db)} WITH (FORCE)`,
        );
        const suffix = template ? ` TEMPLATE ${quoteIdent(template)}` : "";
        await admin.unsafe(`CREATE DATABASE ${quoteIdent(db)}${suffix}`);
        return urlFor(db);
      },
      async dropDatabase(db: string): Promise<void> {
        await admin.unsafe(
          `DROP DATABASE IF EXISTS ${quoteIdent(db)} WITH (FORCE)`,
        );
      },
      async stop(): Promise<void> {
        await admin.end({ timeout: 2 }).catch(() => {});
        activeContainers.delete(name);
        removeContainerForce(name);
      },
    };
  } catch (err) {
    activeContainers.delete(name);
    removeContainerForce(name);
    throw err;
  }
}
