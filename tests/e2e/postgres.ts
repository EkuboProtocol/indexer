/** A disposable PostgreSQL 18 server in Docker, gone when the process exits. */
import postgres from "postgres";

function docker(...args: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["docker", ...args]);
  if (exitCode !== 0) throw new Error(`docker ${args[0]}: ${String(stderr)}`);
  return String(stdout).trim();
}

export async function startPostgres() {
  const id = docker(
    ..."run --detach --rm --env POSTGRES_PASSWORD=e2e --publish 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw,size=4g".split(
      " ",
    ),
    "postgres:18",
    ..."-c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=300".split(
      " ",
    ),
  );
  const stop = () => {
    Bun.spawnSync(["docker", "rm", "--force", id]);
  };
  process.on("exit", stop);
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => process.exit(1));

  const port = docker("port", id, "5432/tcp").split(":").at(-1);
  const urlOf = (name: string) =>
    `postgres://postgres:e2e@127.0.0.1:${port}/${name}`;
  const admin = postgres(urlOf("postgres"), { max: 1, onnotice: () => {} });
  for (const deadline = Date.now() + 60_000; ; await Bun.sleep(100)) {
    try {
      await admin`SELECT 1`;
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }

  return {
    urlOf,
    /** Creates a database, as a copy of `template` when given. */
    async create(name: string, template?: string): Promise<string> {
      await admin.unsafe(
        `CREATE DATABASE "${name}"${template ? ` TEMPLATE "${template}"` : ""}`,
      );
      return urlOf(name);
    },
    async drop(name: string): Promise<void> {
      await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    },
  };
}

export type Postgres = Awaited<ReturnType<typeof startPostgres>>;
