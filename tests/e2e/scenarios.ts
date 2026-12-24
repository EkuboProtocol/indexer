import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Sql } from "postgres";
import { numberToHex, type Hex } from "viem";
import {
  loadLaunches,
  loadLive,
  loadScenarios,
  type EvmBlock,
  type SeedPoolKey,
  type StarknetFixture,
} from "./fixtures";
import {
  answerChainlink,
  answerPrices,
  PRICE_SYNC_EXCLUDED,
  priceSyncEnv,
  seedMonitorDb,
  seedPriceSyncDb,
} from "./prices";
import type { Postgres } from "./postgres";
import {
  answerEvm,
  answerStarknet,
  evmView,
  liveEvmView,
  liveStarknetView,
  RpcServer,
  starknetView,
  type EvmView,
  type StarknetView,
} from "./rpc";
import {
  differences,
  snapshotOf,
  type Baseline,
  type Snapshot,
} from "./snapshot";
import { checkCertificates } from "./tls";
import {
  connect,
  cursorReached,
  listen,
  waitFor,
  Worker,
  type CursorGoal,
} from "./worker";

const ROOT = resolve(import.meta.dir, "../..");

export interface Context {
  binary: string;
  postgres: Postgres;
  /** The migrated database every scenario starts from. */
  template: string;
  baseline: Baseline;
}

/** What one scenario gets: its own database, server and worker settings. */
class Scene {
  readonly server = new RpcServer();

  constructor(
    readonly context: Context,
    readonly url: string,
    readonly sql: Sql,
  ) {}

  worker(command: string[], env: Record<string, string>): Worker {
    return new Worker([this.context.binary, ...command], {
      PG_CONNECTION_STRING: this.url,
      ...env,
    });
  }

  /** Indexes until each goal is met in turn, running `then` in between. */
  async index(
    type: "evm" | "starknet",
    env: Record<string, string>,
    goal: CursorGoal,
    then?: (worker: Worker) => Promise<void>,
  ) {
    const notifications = await listen(this.url);
    const worker = this.worker([type], env);
    try {
      await worker.until(`block ${goal.head}`, () =>
        cursorReached(this.sql, goal),
      );
      await then?.(worker);
    } finally {
      await worker.stop();
    }
    return {
      notifications: await notifications.stop(),
      tables: await snapshotOf(this.sql, this.context.baseline),
    };
  }

  evm(path: string, view: () => EvmView): string {
    return this.server.rpc(path, (request) => answerEvm(view(), request));
  }

  starknet(path: string, view: StarknetView): string {
    return this.server.rpc(path, (request) => answerStarknet(view, request));
  }
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const { a, b, c, d } = loadScenarios();
const live = loadLive();

/** Every EVM event type, across both protocol versions and all extensions. */
async function evmEvents(scene: Scene) {
  const view = evmView(a.chainId, a.blocks, a.finalizedBlock, a.finalizedBlock);
  view.call = (key) => a.ethCalls.get(key);
  return scene.index(
    "evm",
    { ...a.env, EVM_RPC_URL: scene.evm("/a", () => view) },
    {
      chainId: a.chainId,
      head: a.finalizedBlock,
      finalized: a.finalizedBlock,
    },
  );
}

/** The chain up to `keep`, then empty blocks with other hashes. */
function emptyAfter(
  blocks: Map<number, EvmBlock>,
  keep: number,
  head: number,
): Map<number, EvmBlock> {
  const last = blocks.get(keep)!;
  const kept = [...blocks].filter(([number]) => number <= keep);
  const empty = Array.from(
    { length: head - keep },
    (_, i): [number, EvmBlock] => {
      const number = keep + 1 + i;
      return [
        number,
        {
          number,
          // Differs per fork, as a hash commits to what is beneath it.
          hash: numberToHex((BigInt(keep) << 64n) + BigInt(number), {
            size: 32,
          }),
          timestamp: last.timestamp + 12 * (i + 1),
          baseFeePerGas: last.baseFeePerGas,
          logs: [],
        },
      ];
    },
  );
  return new Map([...kept, ...empty]);
}

/**
 * A fork without any of the events, then the original chain again. The fork
 * must leave nothing behind, and the return must restore every table.
 */
async function evmEventsForked(scene: Scene) {
  const { chainId, startingCursor: base, finalizedBlock: tip } = a;
  const view = (blocks: Map<number, EvmBlock>, head: number) => {
    const chain = evmView(chainId, blocks, head, base);
    chain.call = (key) => a.ethCalls.get(key);
    return chain;
  };
  let current = view(a.blocks, tip);
  const tables = () => snapshotOf(scene.sql, scene.context.baseline);
  const indexed: Snapshot[] = [];
  await scene.index(
    "evm",
    { ...a.env, EVM_RPC_URL: scene.evm("/a", () => current) },
    { chainId, head: tip },
    async (worker) => {
      indexed.push(await tables());
      for (const [keep, head] of [
        [base, tip + 1],
        [tip, tip + 2],
      ]) {
        current = view(emptyAfter(a.blocks, keep, head), head);
        // Only a fork that removes events moves the fork counter.
        await worker.until(`the fork up to ${head}`, () =>
          cursorReached(scene.sql, { chainId, head, forks: 1 }),
        );
        indexed.push(await tables());
      }
    },
  );
  const [original, emptied, restored] = indexed;
  return { emptied, changedByReturn: differences(original, restored) };
}

/**
 * Launches, trades, fee claims and ownership transfers of ZeroSeedLaunch, on a
 * fork that is then replaced by the chain with the other half of them.
 */
async function launches(scene: Scene) {
  const { alternate, canonical } = loadLaunches({
    extension: a.env.ZERO_SEED_LAUNCH_ADDRESS,
    periphery: "0x52378E3Cf26554bc83bBA4fa9ADe6d70Cfa23921",
    deploymentBlock: a.startingCursor + 1,
  });
  const view = (blocks: Map<number, EvmBlock>) =>
    evmView(a.chainId, blocks, Math.max(...blocks.keys()), a.startingCursor);
  let current = view(alternate);
  let fork: Snapshot | undefined;
  const result = await scene.index(
    "evm",
    { ...a.env, EVM_RPC_URL: scene.evm("/launches", () => current) },
    { chainId: a.chainId, head: current.head },
    async (worker) => {
      fork = await snapshotOf(scene.sql, scene.context.baseline);
      current = view(canonical);
      await worker.until("the canonical chain", () =>
        cursorReached(scene.sql, {
          chainId: a.chainId,
          head: current.head,
          forks: 1,
        }),
      );
    },
  );
  return { fork, canonical: result.tables };
}

const beforeReorg = () =>
  evmView(b.chainId, b.step1Blocks, 103, b.step1Finalized);
const afterReorg = (finalized = b.step2Finalized) =>
  evmView(b.chainId, b.step2Blocks, 104, finalized);

/** An empty tip at 103, then a two-block reorg up to 104. */
async function evmReorg(scene: Scene) {
  let view = beforeReorg();
  return scene.index(
    "evm",
    { ...b.env, EVM_RPC_URL: scene.evm("/b", () => view) },
    { chainId: b.chainId, head: 103, finalized: 101 },
    async (worker) => {
      const empty =
        await scene.sql`SELECT 1 FROM blocks WHERE block_number = 103`;
      check(empty.length === 0, "The empty block got a row");
      view = afterReorg();
      await worker.until("the replacement chain", () =>
        cursorReached(scene.sql, { chainId: b.chainId, head: 104, forks: 1 }),
      );
    },
  );
}

/** An operator re-indexes a stopped chain from below its finalized block. */
async function evmReset(scene: Scene) {
  const env = {
    ...b.env,
    EVM_RPC_URL: scene.evm("/b", () => afterReorg(104)),
  };
  const goal = { chainId: b.chainId, head: 104, finalized: 104 };
  const first = await scene.index("evm", env, goal);
  await scene.sql`SELECT reset_indexer_cursor(${String(b.chainId)}, 101)`;
  const [{ rows }] = await scene.sql<{ rows: number }[]>`
    SELECT count(*)::int AS rows FROM blocks WHERE block_number > 101`;
  check(rows === 0, "The reset left blocks behind");
  const second = await scene.index("evm", env, goal);
  check(second.tables["public.swaps"] !== undefined, "Nothing was re-indexed");
  return differences(first.tables, second.tables);
}

/** The first endpoint fails every read that includes block 201. */
async function evmFailover(scene: Scene) {
  const view = evmView(c.chainId, c.blocks, 202, c.finalized);
  let failures = 0;
  const first = scene.server.rpc("/c1", (request) => {
    const [filter] = (request.params ?? []) as { toBlock?: string }[];
    if (request.method === "eth_getLogs" && Number(filter.toBlock) >= 201) {
      failures++;
      return new Response("unavailable", { status: 503 });
    }
    return answerEvm(view, request);
  });
  const second = scene.evm("/c2", () => view);
  const result = await scene.index(
    "evm",
    { ...c.env, EVM_RPC_URL: `${first},${second}` },
    { chainId: c.chainId, head: 202, finalized: 201 },
  );
  check(failures > 0, "The first endpoint was never asked for block 201");
  return result;
}

/** The point an operator hands Launchy indexing over at. */
async function seedLaunchyAnchor(sql: Sql, fixture: StarknetFixture) {
  const height = fixture.startingCursor;
  const block = fixture.blocks.get(height)!;
  const chain = String(fixture.chainId);
  const hash = String(BigInt(block.block_hash));
  const core = String(BigInt(fixture.env.CORE_ADDRESS));
  const time = new Date(block.timestamp * 1000);
  await sql`INSERT INTO indexer_cursor (chain_id, order_key, unique_key, head_block_number, head_block_hash, head_block_time, last_updated)
    VALUES (${chain}, ${height}, ${hash}, ${height}, ${hash}, ${time}, now())`;
  await sql`INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
    VALUES (${chain}, ${height}, ${hash}, ${time}, 1)`;
  await sql`INSERT INTO starknet_launchy_coverage (chain_id, core_address, from_block, anchor_block, through_block, through_hash)
    VALUES (${chain}, ${core}, 15224896, ${height}, ${height}, ${hash})`;
}

/** Every Starknet event type, over more than one page. */
async function starknetEvents(scene: Scene) {
  await seedLaunchyAnchor(scene.sql, d);
  const view = starknetView(d);
  const result = await scene.index(
    "starknet",
    { ...d.env, STARKNET_RPC_URL: scene.starknet("/d", view) },
    {
      chainId: d.chainId,
      head: d.finalizedBlock,
      finalized: d.finalizedBlock,
    },
  );
  check(view.continued > 0, "No read took more than one page");
  return result;
}

/** RPC v0.9 leaves out event positions, so nothing may be indexed. */
async function starknetWithoutPositions(scene: Scene) {
  const view = starknetView(d);
  view.events = view.events.map(
    ({ transaction_index: _, event_index: __, ...event }) => event,
  );
  const worker = scene.worker(["starknet"], {
    ...d.env,
    LOG_LEVEL: "warn",
    STARKNET_RPC_URL: scene.starknet("/d", view),
  });
  const code = await worker.finished();
  const output = await worker.output;
  check(code !== 0, "The worker exited normally");
  check(/transaction_index|event_index|v0\.10/i.test(output), output);
  const [{ rows }] = await scene.sql<{ rows: number }[]>`
    SELECT ((SELECT count(*) FROM blocks) + (SELECT count(*) FROM indexer_cursor WHERE head_block_number IS NOT NULL))::int AS rows`;
  check(rows === 0, "It indexed events that have no position");
}

/** All seven price sources, and the CoinGecko quota report. */
async function priceSync(scene: Scene) {
  await seedPriceSyncDb(scene.sql);
  const reports: unknown[] = [];
  scene.server.http("/prices/", answerPrices);
  scene.server.rpc("/chainlink-rpc", answerChainlink);
  const report = scene.server.http("/report", async (request) => {
    reports.push([request.headers.get("authorization"), await request.json()]);
    return {};
  });
  const worker = scene.worker(["price-sync", "--once"], {
    ...priceSyncEnv(scene.server.url),
    MONITOR_REPORT_URL: report,
    MONITOR_REPORT_TOKEN: "price-secret",
  });
  try {
    await worker.until("all price sources and the quota report", async () => {
      const sources = await scene.sql`
        SELECT DISTINCT source FROM erc20_tokens_latest_price_by_source`;
      return sources.length === 7 && reports.length > 0;
    });
  } finally {
    await worker.stop();
  }
  const excluded = await scene.sql`
    SELECT 1 FROM erc20_tokens_latest_price_by_source
    WHERE source = 'cl1' AND token_address = ${String(BigInt(PRICE_SYNC_EXCLUDED))}`;
  check(excluded.length === 0, "An excluded token got a Chainlink price");
  // Times are those of the run, and only the last digits of a price vary.
  const price = (table: string) =>
    scene.sql.unsafe(
      `SELECT DISTINCT chain_id::text, token_address::text, source::text, value::numeric(40, 9)::text AS value FROM ${table} ORDER BY 1, 2, 3, 4`,
    );
  return {
    reports,
    latest: [...(await price("erc20_tokens_latest_price"))],
    bySource: [...(await price("erc20_tokens_latest_price_by_source"))],
    history: [...(await price("erc20_tokens_usd_prices"))],
  };
}

/** One chain is current and one lags by ten minutes. */
async function monitor(scene: Scene) {
  await seedMonitorDb(scene.sql);
  const reports: unknown[] = [];
  const report = scene.server.http("/report", async (request) => {
    reports.push([request.headers.get("authorization"), await request.json()]);
    return {};
  });
  const worker = scene.worker(["monitor", "--once"], {
    MONITOR_PG_CONNECTION_STRING: scene.url,
    MONITOR_REPORT_URL: report,
    MONITOR_REPORT_TOKEN: "monitor-secret",
    HEAD_LAG_CHAINS: "1=mainnet:300,10=opt-mainnet:300",
    HEAD_LAG_THRESHOLD_SECONDS: "300",
    HEAD_LAG_SUSTAIN_CHECKS: "1",
    HEAD_LAG_INTERVAL_SECONDS: "3600",
  });
  try {
    await worker.until("a report", () => Promise.resolve(reports.length > 0));
  } finally {
    await worker.stop();
  }
  return reports;
}

/** The process of the supervised worker with this name. */
function workerPid(parent: number, name: string): number | null {
  for (const pid of readdirSync("/proc").map(Number).filter(Boolean)) {
    const read = (file: string) =>
      Bun.spawnSync(["cat", `/proc/${pid}/${file}`]).stdout.toString();
    if (
      read("status").includes(`PPid:\t${parent}\n`) &&
      read("cmdline").includes(name)
    )
      return pid;
  }
  return null;
}

/** One process per chain, restarted alone when killed, none left behind. */
async function supervisor(scene: Scene) {
  const evm = evmView(a.chainId, a.blocks, a.finalizedBlock, a.finalizedBlock);
  evm.call = (key) => a.ethCalls.get(key);
  const chains = [
    {
      name: "evm-worker",
      type: "evm",
      network: a.env.NETWORK,
      rpcUrl: scene.evm("/a", () => evm),
      envs: a.env,
    },
    {
      name: "starknet-worker",
      type: "starknet",
      network: d.env.NETWORK,
      rpcUrl: scene.starknet("/d", starknetView(d)),
      envs: d.env,
    },
    {
      name: "wrong-chain-worker",
      type: "evm",
      network: "broken",
      rpcUrl: scene.evm("/b", beforeReorg),
      envs: { ...b.env, CHAIN_ID: "99999999" },
    },
  ];
  const parent = scene.worker(["supervisor"], {
    INDEXER_BASE_DIR: ROOT,
    INDEXER_CHAINS_CONFIG: JSON.stringify(chains),
    RESTART_DELAY_SECONDS: "1",
    SUPERVISOR_SPAWN_STAGGER_MS: "10",
  });
  let children: number[] = [];
  let code: number;
  try {
    for (const { chainId, finalizedBlock } of [a, d])
      await parent.until(`chain ${chainId}`, () =>
        cursorReached(scene.sql, {
          chainId,
          head: finalizedBlock,
          finalized: finalizedBlock,
        }),
      );
    const evmPid = workerPid(parent.pid, "evm-worker")!;
    const starknetPid = workerPid(parent.pid, "starknet-worker")!;
    process.kill(evmPid, "SIGKILL");
    const restarted = await parent.until("the killed worker's restart", () => {
      const pid = workerPid(parent.pid, "evm-worker");
      return Promise.resolve(pid !== evmPid && pid);
    });
    check(
      workerPid(parent.pid, "starknet-worker") === starknetPid,
      "Killing one worker restarted another",
    );
    children = [restarted, starknetPid];
  } finally {
    code = await parent.stop();
  }
  const output = await parent.output;
  check(code === 0, `The supervisor exited with ${code}\n${output}`);
  check(
    output.includes("[wrong-chain-worker]"),
    "No log of the failing worker",
  );
  check(/\[evm-worker\].*signal=9/.test(output), "No log of the killed worker");
  for (const pid of children)
    await waitFor("workers to stop", () =>
      Promise.resolve(!readdirSync("/proc").includes(String(pid))),
    );
  await waitFor("locks to be released", async () => {
    const locks = await scene.sql`SELECT 1 FROM pg_locks
      WHERE locktype = 'advisory'
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    return locks.length === 0;
  });
}

/**
 * Killed inside the transaction of block 102, after its events were written and
 * before the cursor moved, then restarted on another fork.
 */
async function crash(scene: Scene) {
  const { sql } = scene;
  let view = beforeReorg();
  const env = { ...b.env, EVM_RPC_URL: scene.evm("/b", () => view) };
  await sql`CREATE FUNCTION pause() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(60); RETURN NEW; END $$`;
  await sql`CREATE TRIGGER pause BEFORE UPDATE ON indexer_cursor
    FOR EACH ROW WHEN (NEW.order_key = 102) EXECUTE FUNCTION pause()`;
  const worker = scene.worker(["evm"], env);
  await worker.until("block 102 to be half written", async () => {
    const waiting = await sql`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event = 'PgSleep'`;
    return waiting.length === 1;
  });
  await worker.kill();
  await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event = 'PgSleep'`;
  await sql`DROP TRIGGER pause ON indexer_cursor`;
  await sql`DROP FUNCTION pause`;
  const [left] = await sql`SELECT order_key::int AS cursor,
    (SELECT count(*)::int FROM blocks WHERE block_number > 101) AS blocks,
    (SELECT count(*)::int FROM swaps) AS swaps FROM indexer_cursor`;
  check(
    left.cursor === 101 && left.blocks === 0 && left.swaps === 0,
    `The interrupted block left ${JSON.stringify(left)}`,
  );

  view = afterReorg();
  const goal = { chainId: b.chainId, head: 104, finalized: 101 };
  const result = await scene.index("evm", env, goal);

  // An endpoint behind on finality must not lower what is stored.
  view = afterReorg(100);
  await scene.index("evm", env, goal, () => Bun.sleep(500));
  check(await cursorReached(sql, goal), "A restart lowered finality");
  return result;
}

/**
 * The finalized tag already sees the other fork, while a lagging replica
 * serves an empty 102 and 103 until block 102 is read by number.
 */
async function finalityOnAnotherFork(scene: Scene) {
  let caughtUp = false;
  const stale = evmView(
    b.chainId,
    new Map(b.step1Blocks).set(102, { ...b.step1Blocks.get(102)!, logs: [] }),
    103,
    101,
  );
  const url = scene.server.rpc("/i", (request) => {
    const tag = request.params?.[0];
    if (tag === "0x66" && request.method === "eth_getBlockByNumber")
      caughtUp = true;
    const view = caughtUp || tag === "finalized" ? afterReorg(102) : stale;
    return answerEvm(view, request);
  });
  return scene.index(
    "evm",
    { ...b.env, EVM_RPC_URL: url },
    { chainId: b.chainId, head: 104, finalized: 102 },
  );
}

async function seedPools(sql: Sql, chainId: string, pools: SeedPoolKey[] = []) {
  const integer = (hex: string | null) => (hex ? String(BigInt(hex)) : null);
  for (const pool of pools)
    await sql`INSERT INTO pool_keys ${sql({
      chain_id: chainId,
      core_address: integer(pool.coreAddress),
      pool_id: integer(pool.poolId),
      token0: integer(pool.token0),
      token1: integer(pool.token1),
      fee: pool.fee,
      tick_spacing: pool.tickSpacing,
      pool_extension: integer(pool.poolExtension),
      fee_denominator: pool.feeDenominator,
      pool_config: integer(pool.poolConfig),
      pool_config_type: pool.poolConfigType,
      stableswap_center_tick: pool.stableswapCenterTick,
      stableswap_amplification: pool.stableswapAmplification,
    })}`;
}

const QUICK = {
  POLL_INTERVAL_MS: "100",
  MAX_POLL_INTERVAL_MS: "100",
  QUIET_POLLS_BEFORE_BACKOFF: "100",
};

/** A recorded range of a real EVM chain. */
const liveEvm = (chain: "eth" | "arb") => async (scene: Scene) => {
  const fixture = live[chain];
  await seedPools(scene.sql, fixture.chainId, fixture.seedPoolKeys);
  const view = liveEvmView(fixture);
  // The ranges start after the launch contract's deployment and hold none of
  // its events. With its address set, the worker would insist on that block.
  const {
    ZERO_SEED_LAUNCH_ADDRESS: _,
    ZERO_SEED_LAUNCH_RUNTIME_CODEHASH: __,
    ...env
  } = fixture.env;
  return scene.index(
    "evm",
    {
      ...env,
      ...QUICK,
      NETWORK: chain === "arb" ? "arb-mainnet" : "mainnet",
      EVM_RPC_URL: scene.evm("/live", () => view),
      LIMIT_ORDERS_DEPLOY_BLOCK: String(fixture.fromBlock),
    },
    {
      chainId: view.chainId,
      head: fixture.toBlock,
      finalized: fixture.toBlock,
    },
  );
};

/** A recorded range of Starknet, in pages of 37 events. */
async function liveStarknet(scene: Scene) {
  const fixture = live.starknet;
  await seedPools(scene.sql, fixture.chainId, fixture.seedPoolKeys);
  const view = liveStarknetView(fixture);
  const result = await scene.index(
    "starknet",
    {
      ...fixture.env,
      ...QUICK,
      NETWORK: "mainnet",
      STARKNET_RPC_URL: scene.starknet("/live", view),
    },
    {
      chainId: view.chainId,
      head: fixture.toBlock,
      finalized: fixture.toBlock,
    },
  );
  check(view.continued > 0, "No read took more than one page");
  return result;
}

/**
 * The events every network subscribes to, from its committed settings. A
 * filter that disappears would drop its events without any other sign.
 */
async function filters({ context }: Scene) {
  const result: Record<string, unknown> = {};
  const networks = readdirSync(ROOT).flatMap(
    (file) => /^\.env\.(evm|starknet)\.(.+)$/.exec(file) ?? [],
  );
  for (let i = 0; i < networks.length; i += 3) {
    const [, type, network] = networks.slice(i, i + 3);
    if (network.endsWith("local")) continue;
    const worker = new Worker([context.binary, "dump-filters", type], {
      NETWORK: network,
      NODE_ENV: "development",
      INDEXER_BASE_DIR: ROOT,
    });
    const code = await worker.exited();
    check(code === 0, await worker.output);
    result[`${type}/${network}`] = JSON.parse(await worker.stdout);
  }
  return result;
}

/** In production the database's certificate is verified against our CA. */
async function databaseTls(scene: Scene) {
  await checkCertificates(async (url, ca) => {
    const worker = scene.worker(["migrate"], {
      NODE_ENV: "production",
      INDEXER_BASE_DIR: ROOT,
      PG_CONNECTION_STRING: url,
      PG_SSL_ROOT_CERT: ca,
    });
    const code = await worker.finished();
    check(code !== 0, "It accepted a server that refuses every login");
    return worker.output;
  });
}

/** Scenarios by name. What one returns is compared with `expected/<name>.json`. */
export const SCENARIOS: Record<string, (scene: Scene) => Promise<unknown>> = {
  filters,
  "evm-events": evmEvents,
  "evm-events-forked": evmEventsForked,
  "zero-seed-launch": launches,
  "evm-reset": evmReset,
  "evm-reorg": evmReorg,
  "evm-failover": evmFailover,
  "evm-crash": crash,
  "evm-finality-on-another-fork": finalityOnAnotherFork,
  "starknet-events": starknetEvents,
  "starknet-without-positions": starknetWithoutPositions,
  "live-eth": liveEvm("eth"),
  "live-arb": liveEvm("arb"),
  "live-starknet": liveStarknet,
  "price-sync": priceSync,
  monitor,
  supervisor,
  "database-tls": databaseTls,
};

export async function runScenario(
  name: string,
  context: Context,
): Promise<unknown> {
  const url = await context.postgres.create(name, context.template);
  const sql = connect(url);
  const scene = new Scene(context, url, sql);
  try {
    return await SCENARIOS[name](scene);
  } finally {
    await scene.server.stop();
    await sql.end({ timeout: 0 });
  }
}
