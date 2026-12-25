import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Sql } from "postgres";
import { keccak256, numberToHex, toBytes, type Hex } from "viem";
import {
  loadLaunches,
  loadLive,
  loadScenarios,
  type EvmBlock,
  type RawLog,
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

/**
 * Limit orders are added to an indexed chain, and the chain is replaced while
 * their history is read. A replacement block that gets stored by that read must
 * not pass for proof that the blocks beneath it were indexed.
 */
async function limitOrdersForkedCatchUp(scene: Scene) {
  const { chainId, startingCursor: base, finalizedBlock: tip } = a;
  const [ordinary, withOrders] = [base + 1, base + 2];
  const replaced = emptyAfter(a.blocks, base, tip);
  const { hash } = replaced.get(ordinary)!;
  replaced.set(ordinary, {
    ...a.blocks.get(ordinary)!,
    hash,
    logs: a.blocks
      .get(ordinary)!
      .logs.map((log) => ({ ...log, blockHash: hash })),
  });
  const before = evmView(chainId, replaced, tip, base);
  const after = evmView(chainId, a.blocks, tip, base);
  for (const view of [before, after]) view.call = () => "0x";
  after.call = (key) => a.ethCalls.get(key);
  const {
    MEV_CAPTURE_V21_V3_ADDRESS: _,
    // Its own start-up check would stop the worker for another reason.
    ZERO_SEED_LAUNCH_ADDRESS: __,
    ZERO_SEED_LAUNCH_RUNTIME_CODEHASH: ___,
    LIMIT_ORDERS_V3_ADDRESS: orders,
    LIMIT_ORDERS_MANAGER_V3_ADDRESS: manager,
    ...rest
  } = a.env;
  let forked = false;
  const url = scene.server.rpc("/orders", (request) => {
    const answer = answerEvm(forked ? after : before, request);
    const [tag] = request.params ?? [];
    // The fork comes right after the cursor was found on the chain.
    if (ready && request.method === "eth_getBlockByNumber")
      forked ||= tag === numberToHex(tip);
    return answer;
  });
  let ready = false;
  await scene.index(
    "evm",
    { ...rest, EVM_RPC_URL: url },
    { chainId, head: tip },
  );
  ready = true;
  const env = {
    ...rest,
    LIMIT_ORDERS_V3_ADDRESS: orders,
    LIMIT_ORDERS_MANAGER_V3_ADDRESS: manager,
    EVM_RPC_URL: url,
  };
  const goal = async () => {
    const [row] = await scene.sql`SELECT 1 FROM indexer_cursor
      WHERE order_key = ${tip} AND unique_key = ${String(BigInt(a.blocks.get(tip)!.hash))}`;
    return row !== undefined;
  };
  // A worker may stop at the fork. The supervisor would start it again.
  for (let attempt = 0; attempt < 3 && !(await goal()); attempt++) {
    const worker = scene.worker(["evm"], env);
    await Promise.race([
      worker.finished(),
      waitFor("the replacement chain", goal).catch(() => {}),
    ]);
    await worker.stop();
  }
  check(forked && (await goal()), "The replacement chain was not indexed");
  const stored = await scene.sql<{ number: number; hash: string }[]>`
    SELECT block_number::int AS number, block_hash::text AS hash
    FROM blocks WHERE block_number > ${base} ORDER BY 1`;
  const expected = [ordinary, withOrders, tip].map((number) => ({
    number,
    hash: String(BigInt(a.blocks.get(number)!.hash)),
  }));
  const problems = differences(expected, [...stored]);
  check(problems.length === 0, `Stored blocks differ: ${problems.join("; ")}`);
}

/**
 * A fork that reaches beneath the starting block of a database without stored
 * blocks. Limit order history read there belongs to the old chain, so it has to
 * be read again.
 */
async function limitOrdersForkBeneathStart(scene: Scene) {
  const { chainId, startingCursor: base, finalizedBlock: tip } = a;
  const start = base + 2;
  const deployed = base - 1;
  const root = { ...a.blocks.get(deployed)!, number: deployed - 1, logs: [] };
  const empty = emptyAfter(new Map([[root.number, root]]), root.number, tip);
  let view = evmView(chainId, empty, tip, 0);
  const {
    MEV_CAPTURE_V21_V3_ADDRESS: _,
    ZERO_SEED_LAUNCH_ADDRESS: __,
    ZERO_SEED_LAUNCH_RUNTIME_CODEHASH: ___,
    ...rest
  } = a.env;
  const env = {
    ...rest,
    STARTING_CURSOR_BLOCK_NUMBER: String(start),
    LIMIT_ORDERS_DEPLOY_BLOCK: String(deployed),
    EVM_RPC_URL: scene.evm("/orders", () => view),
  };
  await scene.index("evm", env, { chainId, head: tip }, async (worker) => {
    view = evmView(chainId, emptyAfter(a.blocks, start, tip), tip, 0);
    await worker.until(
      "the limit orders of the replacement chain",
      async () => {
        const stored = await scene.sql`SELECT 1 FROM blocks
        WHERE block_number = ${start} AND block_hash = ${String(BigInt(a.blocks.get(start)!.hash))}`;
        return stored.length === 1;
      },
    );
  });
}

const topic = (signature: string) => keccak256(toBytes(signature));

/** A log with some of the 32-byte words of its data replaced. */
function withWords(log: RawLog, words: Record<number, bigint>): RawLog {
  const all = log.data.slice(2).match(/.{64}/g)!;
  for (const [i, word] of Object.entries(words))
    all[Number(i)] = numberToHex(word, { size: 32 }).slice(2);
  return { ...log, data: `0x${all.join("")}` };
}

/**
 * Events that contracts allow but no real position or order makes: an order
 * key with any time, fees of a pool that does not exist, a launch passed on by
 * its owner while being paid, and a log so late in its block that its index
 * needs more than 16 bits. None may stop the chain. The pool that does not exist
 * did on the fork indexed first, which must make no difference.
 */
async function evmUnusualEvents(scene: Scene) {
  const { chainId, finalizedBlock: tip } = a;
  const logs = [...a.blocks.values()].flatMap((block) => block.logs);
  const recorded = (signature: string, emitter?: string) =>
    logs.find(
      (log) =>
        log.topics[0] === topic(signature) &&
        (!emitter || log.address.toLowerCase() === emitter.toLowerCase()),
    )!;
  const latest = 2n ** 64n - 1n;
  const collected = recorded(
    "PositionFeesCollected(address,bytes32,bytes32,uint128,uint128)",
    a.env.CORE_V3_ADDRESS,
  );
  const accumulated = recorded(
    "FeesAccumulated(bytes32,uint128,uint128)",
    a.env.CORE_V3_ADDRESS,
  );
  const withdrawn = recorded(
    "OrderProceedsWithdrawn(address,bytes32,(address,address,bytes32),uint128)",
    a.env.TWAMM_V3_ADDRESS,
  );
  const withdrawnV2 = recorded(
    "OrderProceedsWithdrawn(address,bytes32,(address,address,uint64,uint256,uint256),uint128)",
    a.env.TWAMM_ADDRESS,
  );
  const config = BigInt(`0x${withdrawn.data.slice(2 + 4 * 64, 2 + 5 * 64)}`);
  const launch = a.env.ZERO_SEED_LAUNCH_ADDRESS;
  const claimed = recorded(
    "CreatorFeesClaimed(bytes32,address,uint128,uint128)",
    launch,
  );
  const paid = recorded(
    "LaunchFeesClaimed(bytes32,address,address,uint128,uint128)",
  );
  const passedOn = logs.findLast(
    (log) =>
      log.topics[0] === topic("LaunchOwnerChanged(bytes32,address,address)"),
  )!;
  const [ownerTopic, launchTopic, , owner] = passedOn.topics;
  const nextOwner = numberToHex(0xcafe, { size: 32 });
  const [paidTopic, , , recipient] = paid.topics;
  const initialized = recorded(
    "PoolInitialized(bytes32,(address,address,bytes32),int32,uint96)",
    a.env.CORE_V3_ADDRESS,
  );
  const unusual: RawLog[] = [
    withWords(collected, { 1: 0xdeadn, 3: 0n, 4: 0n }),
    withWords(accumulated, { 0: 0xdeadn }),
    withWords(withdrawn, {
      4: ((config >> 128n) << 128n) | (2n ** 128n - 1n),
      5: 0n,
    }),
    withWords(withdrawnV2, { 5: latest + 1n, 6: 2n ** 256n - 1n, 7: 0n }),
    claimed,
    { ...passedOn, topics: [ownerTopic, launchTopic, owner, nextOwner] },
    { ...paid, topics: [paidTopic, launchTopic, owner, recipient] },
    collected,
  ];
  const late = unusual.length - 1;

  const blocks = emptyAfter(a.blocks, tip, tip + 1);
  const block = blocks.get(tip + 1)!;
  block.logs = unusual.map((log, i) => ({
    ...log,
    blockHash: block.hash,
    blockNumber: numberToHex(block.number),
    blockTimestamp: numberToHex(block.timestamp),
    transactionIndex: numberToHex(i === late ? 3 : 2),
    logIndex: numberToHex(i === late ? 70_000 : i),
  }));
  const replaced = { ...block, hash: numberToHex(0xf0, { size: 32 }) };
  replaced.logs = [
    {
      ...block.logs[0],
      ...withWords(initialized, { 0: 0xdeadn }),
      blockHash: replaced.hash,
      blockNumber: numberToHex(replaced.number),
      transactionIndex: "0x0",
      logIndex: "0x0",
    },
  ];
  const viewOf = (last: typeof block) => {
    const view = evmView(
      chainId,
      new Map(blocks).set(tip + 1, last),
      tip + 1,
      tip,
    );
    view.call = (key) => a.ethCalls.get(key);
    return view;
  };
  let view = viewOf(replaced);
  await scene.index(
    "evm",
    { ...a.env, EVM_RPC_URL: scene.evm("/unusual", () => view) },
    { chainId, head: tip + 1 },
    async (worker) => {
      const pool = await scene.sql`
        SELECT 1 FROM pool_keys JOIN pool_states USING (pool_key_id)
        WHERE pool_id = ${0xdead}`;
      check(pool.length === 1, "The pool of the first fork is missing");
      view = viewOf(block);
      await worker.until("the other fork", () =>
        cursorReached(scene.sql, { chainId, head: tip + 1, forks: 1 }),
      );
    },
  );

  const at = scene.sql`block_number = ${tip + 1}`;
  const stored = await scene.sql`
    SELECT (SELECT count(*)::int FROM position_fees_collected WHERE ${at}) AS collected,
           (SELECT count(*)::int FROM fees_accumulated WHERE ${at}) AS accumulated,
           (SELECT count(*)::int FROM twamm_proceeds_withdrawals
            WHERE ${at} AND end_time = '9999-12-31T23:59:59Z') AS withdrawn,
           (SELECT event_id = compute_event_id(${tip + 1}, 4, 70000 - 65536)
            FROM position_fees_collected WHERE ${at}) AS carried,
           (SELECT count(*)::int FROM zero_seed_launch_fees_paid WHERE ${at}) AS paid`;
  const expected = {
    collected: 1,
    accumulated: 0,
    withdrawn: 2,
    carried: true,
    paid: 1,
  };
  check(
    JSON.stringify(stored[0]) === JSON.stringify(expected),
    `Unusual events were stored as ${JSON.stringify(stored[0])}`,
  );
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

/** The endpoint refuses log reads that reach block 201 for a while. */
async function evmOutage(scene: Scene) {
  const view = evmView(c.chainId, c.blocks, 202, c.finalized);
  let failures = 0;
  const url = scene.server.rpc("/c", (request) => {
    const [filter] = (request.params ?? []) as { toBlock?: string }[];
    if (
      failures < 12 &&
      request.method === "eth_getLogs" &&
      Number(filter.toBlock) >= 201
    ) {
      failures++;
      return new Response("unavailable", { status: 503 });
    }
    return answerEvm(view, request);
  });
  const result = await scene.index(
    "evm",
    { ...c.env, EVM_RPC_URL: url },
    { chainId: c.chainId, head: 202, finalized: 201 },
  );
  check(failures === 12, "The endpoint was not asked again for block 201");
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

/**
 * A provider that serves new blocks before their events, and answers as if they
 * had none. The result must be the one of `starknet-events`.
 */
async function starknetLateEvents(scene: Scene) {
  await seedLaunchyAnchor(scene.sql, d);
  const view = starknetView(d);
  const late = { ...view, events: [] };
  let withheld = 0;
  const result = await scene.index(
    "starknet",
    {
      ...d.env,
      STARKNET_RPC_URL: scene.server.rpc("/d", (request) =>
        answerStarknet(
          request.method === "starknet_getEvents" && withheld++ < 2
            ? late
            : view,
          request,
        ),
      ),
    },
    {
      chainId: d.chainId,
      head: d.finalizedBlock,
      finalized: d.finalizedBlock,
    },
  );
  check(withheld > 2, "The events were not asked for again");
  return result;
}

/**
 * The Starknet chain loses its last blocks and then gets them back. Nothing of
 * them may stay behind meanwhile, and the return must restore every table,
 * including Launchy's, whose coverage starts at the first block.
 */
async function starknetEventsForked(scene: Scene) {
  await seedLaunchyAnchor(scene.sql, d);
  const { chainId, startingCursor: base, finalizedBlock: tip } = d;
  const view = (keep: number, head: number): StarknetView => {
    const blocks = new Map([...d.blocks].filter(([number]) => number <= keep));
    for (let number = keep + 1; number <= head; number++) {
      const parent = blocks.get(number - 1)!;
      blocks.set(number, {
        ...parent,
        block_number: number,
        block_hash: numberToHex((BigInt(keep) << 64n) + BigInt(number)),
        parent_hash: parent.block_hash,
        timestamp: parent.timestamp + 1,
      });
    }
    const chain = starknetView({ ...d, blocks, finalizedBlock: head });
    chain.events = chain.events.filter((event) => event.block_number <= keep);
    return chain;
  };
  let current = view(tip, tip);
  const tables = () => snapshotOf(scene.sql, scene.context.baseline);
  const indexed: Snapshot[] = [];
  const url = scene.server.rpc("/d", (request) => {
    const answer = answerStarknet(current, request);
    // Finality would rightly stop the fork, so it stays at the first block.
    const [id] = request.params ?? [];
    return request.method === "starknet_getBlockWithTxHashes" &&
      typeof id === "string" &&
      id !== "latest"
      ? { result: current.block(base) }
      : answer;
  });
  await scene.index(
    "starknet",
    { ...d.env, STARKNET_RPC_URL: url },
    { chainId, head: tip },
    async (worker) => {
      indexed.push(await tables());
      for (const [keep, head] of [
        [base, tip + 1],
        [tip, tip + 2],
      ]) {
        current = view(keep, head);
        await worker.until(`the fork up to ${head}`, () =>
          cursorReached(scene.sql, { chainId, head, forks: 1 }),
        );
        indexed.push(await tables());
      }
      const [coverage] = await scene.sql`
        SELECT ready FROM starknet_launchy_coverage_v1`;
      check(coverage?.ready, "Launchy coverage did not survive the rollback");
    },
  );
  const [original, emptied, restored] = indexed;
  return { emptied, changedByReturn: differences(original, restored) };
}

/**
 * Passing Launchy's first block, even with nothing in it, starts its coverage.
 * A fork of the next blocks, down to a finalized one, must not end it.
 */
async function starknetLaunchyFromStart(scene: Scene) {
  const launchyStart = 15224896;
  const head = launchyStart + 2;
  const [recorded] = d.blocks.values();
  const blocks = new Map(
    Array.from({ length: 6 }, (_, i) => head - i).map((number) => [
      number,
      { ...recorded, block_number: number },
    ]),
  );
  const viewOf = (fork: number) => {
    const hash = (n: number) => numberToHex(n === head ? n + fork : n);
    const view = starknetView({
      ...d,
      blocks: new Map(
        [...blocks].map(([n, block]) => [
          n,
          { ...block, block_hash: hash(n), parent_hash: hash(n - 1) },
        ]),
      ),
      finalizedBlock: head,
    });
    view.events = [];
    return view;
  };
  let view = viewOf(0);
  await scene.index(
    "starknet",
    {
      ...d.env,
      STARTING_CURSOR_BLOCK_NUMBER: String(launchyStart - 2),
      STARKNET_RPC_URL: scene.server.rpc("/d", (request) =>
        request.params?.[0] === "l1_accepted"
          ? { result: view.block(head - 1) }
          : answerStarknet(view, request),
      ),
    },
    { chainId: d.chainId, head, finalized: head - 1 },
    async (worker) => {
      view = viewOf(2 ** 30);
      await worker.until("the other fork", () =>
        scene.sql`SELECT 1 FROM indexer_cursor
          WHERE unique_key = ${String(BigInt((view.block(head) as { block_hash: Hex }).block_hash))}`.then(
          (rows) => rows.length === 1,
        ),
      );
    },
  );
  return [
    ...(await scene.sql`
      SELECT from_block, anchor_block, through_block, ready
      FROM starknet_launchy_coverage_v1`),
  ];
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
      // The chain has no launch deployment, which a restarted worker would refuse to skip.
      envs: { ...a.env, ZERO_SEED_LAUNCH_RUNTIME_CODEHASH: "" },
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

/** Pools initialized before the range, with a state as their initialization leaves it. */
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
  await sql`
    INSERT INTO pool_states (pool_key_id, sqrt_ratio, tick, liquidity, last_event_id)
    SELECT pool_key_id, 1, 0, 0, compute_event_id(0, 0, 0) FROM pool_keys`;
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
  "evm-limit-orders-forked-catch-up": limitOrdersForkedCatchUp,
  "evm-limit-orders-fork-beneath-start": limitOrdersForkBeneathStart,
  "evm-unusual-events": evmUnusualEvents,
  "evm-reset": evmReset,
  "evm-reorg": evmReorg,
  "evm-outage": evmOutage,
  "evm-crash": crash,
  "evm-finality-on-another-fork": finalityOnAnotherFork,
  "starknet-events": starknetEvents,
  "starknet-late-events": starknetLateEvents,
  "starknet-events-forked": starknetEventsForked,
  "starknet-launchy-from-start": starknetLaunchyFromStart,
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
