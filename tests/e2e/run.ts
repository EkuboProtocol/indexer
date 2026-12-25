/**
 * Runs the built indexer against recorded chains and PostgreSQL 18.
 *
 *   bun tests/e2e/run.ts <binary> [--only name,...] [--update]
 *                        [--forks count] [--seed first] [--seconds each]
 *
 * See README.md in this directory.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadScenarios } from "./fixtures";
import { startPostgres } from "./postgres";
import { runRandomForks, type ForkRun } from "./randomForks";
import { RpcServer } from "./rpc";
import { runScenario, SCENARIOS, type Context } from "./scenarios";
import { baselineOf, differences } from "./snapshot";
import { connect, Worker } from "./worker";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: "string" },
    update: { type: "boolean", default: false },
    forks: { type: "string", default: "24" },
    seed: { type: "string", default: "1" },
    seconds: { type: "string", default: "5" },
  },
});

async function prepare(): Promise<Context> {
  const binary = resolve(positionals[0] ?? "blood/bin/ekubo-indexer");
  const postgres = await startPostgres();
  const template = "migrated";
  const migrate = new Worker([binary, "migrate"], {
    PG_CONNECTION_STRING: await postgres.create(template),
    INDEXER_BASE_DIR: resolve(import.meta.dir, "../.."),
  });
  if ((await migrate.exited()) !== 0) throw new Error(await migrate.output);
  const sql = connect(await postgres.create("baseline", template));
  const baseline = await baselineOf(sql);
  await sql.end();
  return { binary, postgres, template, baseline };
}

/** Scenarios that must end exactly like another one. */
const SAME_AS: Record<string, string> = {
  "starknet-late-events": "starknet-events",
};

/** Compares with the recorded result, or records it with --update. */
function compare(name: string, result: unknown): string[] {
  if (result === undefined) return [];
  const file = resolve(
    import.meta.dir,
    "expected",
    `${SAME_AS[name] ?? name}.json`,
  );
  if (options.update && !(name in SAME_AS)) {
    writeFileSync(file, `${JSON.stringify(result, null, 1)}\n`);
    return [];
  }
  const actual: unknown = JSON.parse(JSON.stringify(result));
  return differences(JSON.parse(readFileSync(file, "utf8")), actual);
}

let failed = 0;

async function report(name: string, run: () => Promise<string[] | string>) {
  const start = Date.now();
  const result = await run().catch((error: unknown) => [String(error)]);
  const problems = Array.isArray(result) ? result : [];
  if (problems.length > 0) failed++;
  console.log(
    `${problems.length > 0 ? "FAIL" : "pass"} ${name} (${Date.now() - start} ms)${typeof result === "string" ? `: ${result}` : ""}`,
  );
  for (const problem of problems.slice(0, 20)) console.log(`  ${problem}`);
  if (problems.length > 20) console.log(`  and ${problems.length - 20} more`);
}

async function randomForks(context: Context): Promise<string> {
  const server = new RpcServer();
  const { b } = loadScenarios();
  const first = Number(options.seed);
  const seeds = Array.from(
    { length: Number(options.forks) },
    (_, i) => i + first,
  );
  const runs: ForkRun[] = [];
  const lane = async () => {
    for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
      const name = `forks-${seed}`;
      const url = await context.postgres.create(name, context.template);
      runs.push(
        await runRandomForks(
          context.binary,
          server,
          b,
          url,
          seed,
          Number(options.seconds) * 1000,
        ),
      );
      await context.postgres.drop(name);
    }
  };
  await Promise.all(Array.from({ length: availableParallelism() }, lane));
  await server.stop();
  const total = (key: keyof ForkRun) =>
    runs.reduce((sum, run) => sum + run[key], 0);
  return `${runs.length} histories, ${total("blocks")} event blocks, ${total("forks")} rollbacks, ${total("kills")} restarts, ${total("requests")} requests`;
}

const context = await prepare();
const names = options.only?.split(",") ?? [...Object.keys(SCENARIOS), "forks"];
await Promise.all(
  names
    .filter((name) => name !== "forks")
    .map((name) =>
      report(name, async () => compare(name, await runScenario(name, context))),
    ),
);
if (names.includes("forks")) await report("forks", () => randomForks(context));
process.exit(failed === 0 ? 0 : 1);
