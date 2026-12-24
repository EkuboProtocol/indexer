/** Runs the indexer binary and watches what it does to its database. */
import { tmpdir } from "node:os";
import postgres, { type Sql } from "postgres";

export async function waitFor<T>(
  what: string,
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 30_000,
): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; ; await Bun.sleep(25)) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
  }
}

export class Worker {
  readonly #process;
  readonly stdout: Promise<string>;
  readonly output: Promise<string>;

  constructor(command: string[], env: Record<string, string>) {
    this.#process = Bun.spawn(command, {
      // Only `env` may configure the worker, not a repository .env file.
      cwd: tmpdir(),
      env: { PATH: process.env.PATH, NODE_ENV: "test", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    this.stdout = new Response(this.#process.stdout).text();
    this.output = Promise.all([
      this.stdout,
      new Response(this.#process.stderr).text(),
    ]).then((texts) => texts.join("\n"));
  }

  get pid(): number {
    return this.#process.pid;
  }

  get exitCode(): number | null {
    return this.#process.exitCode;
  }

  async exited(timeoutMs = 60_000): Promise<number> {
    await waitFor(
      "the process to exit",
      () => Promise.resolve(this.#process.signalCode ?? this.exitCode !== null),
      timeoutMs,
    );
    return this.#process.exited;
  }

  async kill(): Promise<void> {
    this.#process.kill("SIGKILL");
    await this.#process.exited;
  }

  /** Asks it to stop, and kills it if it does not within three seconds. */
  async stop(): Promise<number> {
    this.#process.kill("SIGTERM");
    const timer = setTimeout(() => this.#process.kill("SIGKILL"), 3_000);
    const code = await this.#process.exited;
    clearTimeout(timer);
    return code;
  }

  /** Its exit code, once it stops by itself. */
  async finished(): Promise<number> {
    try {
      return await this.exited();
    } finally {
      await this.stop();
    }
  }

  /** Waits for a condition, failing with the output if the worker exits. */
  async until<T>(
    what: string,
    check: () => Promise<T | null | undefined | false>,
    timeoutMs?: number,
  ): Promise<T> {
    try {
      return await waitFor(
        what,
        async () => {
          const value = await check();
          if (!value && this.exitCode !== null)
            throw new Error(`Exited with ${this.exitCode} before ${what}`);
          return value;
        },
        timeoutMs,
      );
    } catch (error) {
      await this.stop();
      throw new Error(
        `${String(error)}\n${(await this.output).slice(-3_000)}`,
        { cause: error },
      );
    }
  }
}

export const connect = (url: string): Sql =>
  postgres(url, { max: 4, onnotice: () => {} });

export interface CursorGoal {
  chainId: bigint;
  head: number;
  finalized?: number;
  forks?: number;
}

export async function cursorReached(
  sql: Sql,
  { chainId, head, finalized = 0, forks = 0 }: CursorGoal,
): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM indexer_cursor
    WHERE chain_id = ${String(chainId)}
      AND order_key >= ${head}
      AND coalesce(finalized_order_key, 0) >= ${finalized}
      AND fork_counter >= ${forks}`;
  return rows.length === 1;
}

/** Collects what the database announces to the API and quoter. */
export async function listen(url: string) {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  const received: { channel: string; payload: string }[] = [];
  for (const channel of ["blocks", "blocks_insert", "blocks_delete"])
    await sql.listen(channel, (payload) => {
      received.push({ channel, payload });
    });
  return {
    async stop() {
      await Bun.sleep(100);
      await sql.end({ timeout: 0 });
      return received;
    },
  };
}
