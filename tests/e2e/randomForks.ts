/**
 * Runs the worker against a chain that keeps reorganizing.
 *
 * Its endpoint serves random, sometimes stale views of it, fails, and returns
 * null blocks, while the worker is killed at random. Once the chain settles,
 * the database must hold exactly the events of the chain that won.
 *
 * The endpoint keeps the two promises the engine relies on, described in
 * docs/INDEXING-ENGINE-CORRECTNESS.md: a successful log read is complete, and a
 * view that was replaced during a read does not come back in the same read.
 */
import type { Sql } from "postgres";
import { numberToHex, type Hex } from "viem";
import type { EvmBlock, RawLog, ReorgFixture } from "./fixtures";
import { answerEvm, evmView, type AnswerRpc, type RpcServer } from "./rpc";
import { connect, waitFor, Worker } from "./worker";

/** Mulberry32, so a failing seed gives the same decisions again. */
function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (p: number) => next() < p,
    between: (low: number, high: number) =>
      low + Math.floor(next() * (high - low + 1)),
    hash: (): Hex =>
      `0x${Array.from({ length: 8 }, () =>
        Math.floor(next() * 2 ** 32)
          .toString(16)
          .padStart(8, "0"),
      ).join("")}`,
  };
}

type Random = ReturnType<typeof randomFrom>;
type Chain = { blocks: EvmBlock[]; finalized: number };

/** The trusted starting block. The next one creates the pool. */
const START = 99;

class ForkingChain {
  /** Heights START and up. The first two blocks never fork. */
  chain: Chain;
  readonly past: Chain[] = [];
  readonly #random: Random;
  readonly #swap: RawLog;
  readonly #timestamps: boolean;
  readonly #density: number;

  constructor(random: Random, fixture: ReorgFixture) {
    this.#random = random;
    this.#swap = fixture.step1Blocks.get(102)!.logs[0];
    this.#timestamps = random.chance(0.7);
    this.#density = random.between(1, 9) / 10;
    this.chain = {
      blocks: [START, START + 1].map((n) => fixture.step1Blocks.get(n)!),
      finalized: START + 1,
    };
  }

  #mine(number: number): EvmBlock {
    const hash = this.#random.hash();
    const timestamp = 1_796_000_000 + number;
    const count = this.#random.chance(this.#density)
      ? this.#random.between(1, 3)
      : 0;
    const logs = Array.from({ length: count }, (_, index): RawLog => {
      const { blockTimestamp: _drop, ...swap } = this.#swap;
      return {
        ...swap,
        blockHash: hash,
        blockNumber: numberToHex(number),
        transactionHash: this.#random.hash(),
        transactionIndex: numberToHex(index),
        logIndex: numberToHex(index),
        ...(this.#timestamps
          ? { blockTimestamp: numberToHex(timestamp) }
          : undefined),
      };
    });
    return { number, hash, timestamp, baseFeePerGas: 1n, logs };
  }

  /** Extends the chain, often after replacing part of what is not final. */
  advance(): void {
    this.past.push(this.chain);
    const blocks = [...this.chain.blocks];
    const head = START + blocks.length - 1;
    const open = head - this.chain.finalized;
    let grow = this.#random.between(1, 4);
    if (open > 0 && this.#random.chance(0.4)) {
      const depth = this.#random.between(1, open);
      blocks.length -= depth;
      grow += depth - this.#random.between(0, Math.min(2, depth));
    }
    for (let i = 0; i < grow; i++)
      blocks.push(this.#mine(START + blocks.length));
    const newHead = START + blocks.length - 1;
    const finalized = this.#random.chance(0.2)
      ? this.#random.between(this.chain.finalized, newHead)
      : this.chain.finalized;
    this.chain = { blocks, finalized };
  }

  /** The current chain, or with some luck one of the last few. */
  view(): Chain {
    const age = this.#random.between(1, 6);
    return (this.#random.chance(0.4) && this.past.at(-age)) || this.chain;
  }
}

function endpoint(
  source: ForkingChain,
  random: Random,
  calm: () => boolean,
  chainId: bigint,
): AnswerRpc {
  let current = source.chain;
  let switched = false;
  // Retries take most of the time where calls fail, so many runs have few.
  const failures = [0, 0.003, 0.03][random.between(0, 2)];
  const viewOf = ({ blocks, finalized }: Chain) =>
    evmView(
      chainId,
      new Map(blocks.map((block) => [block.number, block])),
      START + blocks.length - 1,
      finalized,
    );
  // Reading the head starts a turn. The view may change once within it, to a
  // newer or an older one, so a replaced view never comes back. Settling on the
  // final chain is such a change too.
  const changeView = (turn: boolean) => {
    if (!turn && (switched || !(calm() || random.chance(0.1)))) return;
    current = calm() ? source.chain : source.view();
    switched = !turn;
  };
  return (request) => {
    const tag = request.params?.[0];
    const block = request.method === "eth_getBlockByNumber";
    const turn = block && tag === "latest";
    if (calm()) {
      changeView(turn);
    } else {
      if (random.chance(failures)) return new Response("down", { status: 503 });
      if (block && random.chance(failures)) return { result: null };
      changeView(turn);
      // The finalized tag can come from a replica that is further along.
      if (tag === "finalized" && random.chance(0.4))
        return answerEvm(viewOf(source.chain), request);
    }
    return answerEvm(viewOf(current), request);
  };
}

export interface ForkRun {
  seed: number;
  forks: number;
  kills: number;
  blocks: number;
  requests: number;
}

/** Every block with events is stored once, with its own swaps, and no other. */
async function compareBlocks(
  sql: Sql,
  blocks: EvmBlock[],
  seed: number,
): Promise<void> {
  const stored = await sql<{ line: string }[]>`
    SELECT b.block_number || ' ' || b.block_hash || ' ' || coalesce(string_agg(s.transaction_hash::text, ',' ORDER BY s.event_id), 'pool') AS line
    FROM blocks b LEFT JOIN swaps s USING (chain_id, block_number)
    GROUP BY b.block_number, b.block_hash ORDER BY b.block_number`;
  const expected = blocks
    .filter((block) => block.logs.length > 0)
    .map((block) =>
      [
        block.number,
        BigInt(block.hash),
        block.number === START + 1
          ? "pool"
          : block.logs.map((log) => BigInt(log.transactionHash)).join(),
      ].join(" "),
    );
  const actual = stored.map((row) => row.line);
  const missing = expected.filter((line) => !actual.includes(line));
  const extra = actual.filter((line) => !expected.includes(line));
  if (missing.length || extra.length)
    throw new Error(
      `Seed ${seed}: ${missing.length} blocks missing, ${extra.length} wrong\n${[...missing.slice(0, 3), ...extra.slice(0, 3)].join("\n")}`,
    );
}

export async function runRandomForks(
  binary: string,
  server: RpcServer,
  fixture: ReorgFixture,
  databaseUrl: string,
  seed: number,
  durationMs: number,
): Promise<ForkRun> {
  const random = randomFrom(seed);
  const source = new ForkingChain(random, fixture);
  let calm = false;
  let requests = 0;
  const answer = endpoint(source, random, () => calm, fixture.chainId);
  const url = server.rpc(`/forks/${seed}`, (request) => {
    requests++;
    return answer(request);
  });
  const env = {
    ...fixture.env,
    LOG_LEVEL: "warn",
    PG_CONNECTION_STRING: databaseUrl,
    EVM_RPC_URL: url,
    GET_LOGS_RANGE_SIZE: String(random.between(1, 20)),
    POLL_INTERVAL_MS: "10",
    MAX_POLL_INTERVAL_MS: "40",
  };
  const start = () => new Worker([binary, "evm"], env);

  const sql = connect(databaseUrl);
  let worker = start();
  let kills = 0;
  try {
    const pace = random.between(5, 120);
    for (const end = Date.now() + durationMs; Date.now() < end;) {
      source.advance();
      await Bun.sleep(random.between(0, pace));
      // It exits by itself when a rollback is refused or reads stay stale.
      const kill = random.chance(0.01);
      if (kill) await worker.kill();
      if (kill || worker.exitCode !== null) {
        worker = start();
        kills++;
      }
    }
    // The worker waits while the chain is shorter than what it indexed.
    const longest = Math.max(...source.past.map((c) => c.blocks.length));
    while (source.chain.blocks.length <= longest) source.advance();
    calm = true;
    const { blocks } = source.chain;
    const tip = blocks.at(-1)!;
    // A worker that a stale view made refuse a rollback has just exited. One
    // that refuses on the settled chain has stored something wrong.
    let restarts = 0;
    // A backlog may take long on a busy machine, but the cursor must keep moving.
    let position = "";
    let moved = Date.now();
    const settled = async () => {
      if (worker.exitCode !== null) {
        if (++restarts > 3) throw new Error((await worker.output).slice(-900));
        worker = start();
      }
      const [cursor] = await sql<{ height: string; hash: string }[]>`
        SELECT order_key::text AS height, unique_key::text AS hash FROM indexer_cursor`;
      const now = `${cursor?.height} ${cursor?.hash}`;
      if (now !== position) {
        position = now;
        moved = Date.now();
      }
      if (Date.now() - moved > 30_000) throw new Error("The cursor is stuck");
      return now === `${tip.number} ${BigInt(tip.hash)}`;
    };
    await waitFor(`seed ${seed} to settle`, settled, 300_000).catch(
      async (error: unknown) => {
        await worker.stop();
        const [cursor] =
          await sql`SELECT order_key::text, finalized_order_key::text FROM indexer_cursor`;
        const state = `chain at ${tip.number}, final ${source.chain.finalized}, cursor ${JSON.stringify(cursor)}`;
        throw new Error(
          `${String(error)}\n${state}\n${(await worker.output).slice(-2_000)}`,
          { cause: error },
        );
      },
    );
    await worker.stop();

    await compareBlocks(sql, blocks, seed);
    const [{ forks }] = await sql<{ forks: number }[]>`
      SELECT fork_counter::int AS forks FROM indexer_cursor`;
    return {
      seed,
      forks,
      kills,
      blocks: blocks.filter((b) => b.logs.length > 0).length,
      requests,
    };
  } finally {
    await worker.stop();
    await sql.end({ timeout: 0 });
  }
}
