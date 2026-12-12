import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { encodeEventTopics, type Hex } from "viem";
import { processEvmBlock } from "../../src/evm";
import {
  encodeLimitOrderSetBatchLog,
  encodeLimitOrderTakeLog,
} from "../../src/evm/limitOrdersEvent";
import {
  createLimitOrdersProcessors,
  LIMIT_ORDERS_MANAGER_ABI,
} from "../../src/evm/limitOrdersProcessors";
import { logStreamFilters } from "../../src/evm/logProcessorsShared";
import { groupLogsByBlock, type RawLog } from "../../src/evm/logStream";
import { createClient, ensureIndexerCursor } from "../helpers/db.js";
import { createPgliteDao } from "../helpers/pgliteDao.js";

const MIGRATION_FILES = [
  "00001_chain_tables",
  "00002_core_tables",
  "00003_nonfungible_tokens",
  "00152_evm_limit_orders",
] as const;

const LIMIT_ORDERS = "0x4595274Bb18Aaa81FEFCF9e4dbCB018dd0D4b05A";
const MANAGER = "0xdd44796A7334fac01130DA54eb436F840f40Ec25";
const TOKEN0 = "0x5587AF6850b9c11d6694026db0984Fe8F4f44246";
const TOKEN1 = "0x6D8F0CD088f341d7361878fAdC870f0D3ee39D6b";
const ALICE = "0x000000000000000000000000000000000000a11c";
const BOB = "0x0000000000000000000000000000000000000b0b";
const MIN_INT64 = -(1n << 63n);
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const QUOTER_BOOKS_SQL = `
  SELECT b.emitter,
         b.token0,
         b.token1,
         b.last_event_id,
         COALESCE(
           (
             SELECT jsonb_agg(
               jsonb_build_object('l', lv.level, 's', lv.is_token1, 'd', lv.depth::text)
               ORDER BY lv.is_token1 ASC, lv.level ASC
             )
             FROM limit_order_levels lv
             WHERE lv.chain_id = b.chain_id
               AND lv.emitter = b.emitter
               AND lv.token0 = b.token0
               AND lv.token1 = b.token1
               AND lv.depth > 0
           ),
           '[]'::jsonb
         ) AS levels
  FROM limit_order_books b
  WHERE b.chain_id = $1
    AND b.emitter = $2
    AND b.last_event_id > $3
`;

const processors = createLimitOrdersProcessors({
  limitOrdersAddress: LIMIT_ORDERS,
  limitOrdersManagerAddress: MANAGER,
});
const filters = logStreamFilters(processors);

let client: PGlite;

beforeAll(async () => {
  client = await createClient({ files: [...MIGRATION_FILES] });
});

afterAll(async () => {
  await client.close();
});

function toHex(value: number | bigint): Hex {
  return `0x${BigInt(value).toString(16)}`;
}

function makeRawLog(input: {
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
  address: `0x${string}`;
  topics: Hex[];
  data: Hex;
}): RawLog {
  const txSeed = (
    BigInt(input.blockNumber) * 1_000_000n +
    BigInt(input.transactionIndex) * 1_000n +
    BigInt(input.logIndex)
  )
    .toString(16)
    .padStart(64, "0");
  return {
    address: input.address,
    topics: input.topics,
    data: input.data,
    blockHash: `0x${BigInt(input.blockNumber).toString(16).padStart(64, "0")}`,
    blockNumber: toHex(input.blockNumber),
    blockTimestamp: toHex(1_700_000_000 + input.blockNumber * 12),
    transactionHash: `0x${txSeed}`,
    transactionIndex: toHex(input.transactionIndex),
    logIndex: toHex(input.logIndex),
  };
}

function makeTransferLog(input: {
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
  from: `0x${string}`;
  to: `0x${string}`;
  id: bigint;
}): RawLog {
  const topics = encodeEventTopics({
    abi: LIMIT_ORDERS_MANAGER_ABI,
    eventName: "Transfer",
    args: { from: input.from, to: input.to, id: input.id },
  }) as Hex[];
  return makeRawLog({
    blockNumber: input.blockNumber,
    transactionIndex: input.transactionIndex,
    logIndex: input.logIndex,
    address: MANAGER,
    topics,
    data: "0x",
  });
}

async function ingestRawLogs(
  chainId: number,
  rawLogs: RawLog[],
  insertBlocks = true,
): Promise<void> {
  await ensureIndexerCursor(client, chainId);
  const dao = createPgliteDao(client, BigInt(chainId));
  const streamBlocks = groupLogsByBlock(rawLogs, filters);

  for (const block of streamBlocks) {
    const blockNumber = Number(block.header.blockNumber);
    if (insertBlocks) {
      await client.query(
        `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (chain_id, block_number) DO NOTHING`,
        [
          chainId,
          blockNumber,
          BigInt(block.header.blockHash).toString(),
          block.header.timestamp,
          block.logs.length,
        ],
      );
    }
    await processEvmBlock(processors, block, blockNumber, dao);
  }
}

interface QuoterLevelRow {
  l: number;
  s: boolean;
  d: string;
}

interface QuoterBookRow {
  emitter: string;
  token0: string;
  token1: string;
  last_event_id: bigint;
  levels: QuoterLevelRow[];
}

async function queryQuoterBooks(
  chainId: number,
  sinceEventId: bigint = MIN_INT64,
): Promise<QuoterBookRow[]> {
  const { rows } = await client.query<QuoterBookRow>(QUOTER_BOOKS_SQL, [
    chainId,
    BigInt(LIMIT_ORDERS).toString(),
    sinceEventId.toString(),
  ]);
  return rows;
}

describe("00152_evm_limit_orders end-to-end indexing and schema contract", () => {
  test("indexes multi-op setBatch lifecycle transitions (join, in-place reduce, queue, move, collect re-queue, cancel, exhausted settle)", async () => {
    const chainId = 101;

    // Block 10: mint 3 NFTs + multi-op batch placing two asks at levels 100 & 200 and two bids at -50 & -100
    await ingestRawLogs(chainId, [
      makeTransferLog({
        blockNumber: 10,
        transactionIndex: 0,
        logIndex: 0,
        from: ZERO_ADDRESS,
        to: ALICE,
        id: 1n,
      }),
      makeTransferLog({
        blockNumber: 10,
        transactionIndex: 0,
        logIndex: 1,
        from: ZERO_ADDRESS,
        to: ALICE,
        id: 2n,
      }),
      makeRawLog({
        blockNumber: 10,
        transactionIndex: 0,
        logIndex: 2,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            // Head cohort placement on ask level 100
            {
              salt: 1n,
              isToken1: false,
              level: 100,
              size: 1_000n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            // Head cohort join on ask level 100
            {
              salt: 2n,
              isToken1: false,
              level: 100,
              size: 500n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            // Ask level 200
            {
              salt: 3n,
              isToken1: false,
              level: 200,
              size: 800n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            // Bid level -50
            {
              salt: 4n,
              isToken1: true,
              level: -50,
              size: 2_000n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 2_300n,
          delta1: 2_000n,
        }),
      }),
    ]);

    const afterBlock10 = await queryQuoterBooks(chainId);
    expect(afterBlock10).toHaveLength(1);
    expect(afterBlock10[0].levels).toEqual([
      { l: 100, s: false, d: "1500" },
      { l: 200, s: false, d: "800" },
      { l: -50, s: true, d: "2000" },
    ]);

    // Block 11: partial take of 300 from ask level 100 (leaving 1200 in head cohort),
    // followed by queued cohort placement (+400 -> 1600), partial in-place reduction (-200 -> 1400),
    // level move of salt 3 from 200 -> 250 (-800 at 200, +900 at 250),
    // and 2-op collect re-queue on bid salt 4 (-2000 then +1399 due to 1-wei rounding).
    await ingestRawLogs(chainId, [
      makeRawLog({
        blockNumber: 11,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -300n,
          consumeAll: false,
          isToken1: false,
          startLevel: 100,
          limitLevel: 200,
          delta0: -300n,
          delta1: 310n,
        }),
      }),
      makeRawLog({
        blockNumber: 11,
        transactionIndex: 1,
        logIndex: 1,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            // Queued cohort placement behind touched head at level 100
            {
              salt: 5n,
              isToken1: false,
              level: 100,
              size: 400n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            // Partial in-place reduction on salt 1 at level 100 (placed = false)
            {
              salt: 1n,
              isToken1: false,
              level: 100,
              size: 600n,
              placed: false,
              previousLevel: 100,
              removed: 200n,
              filled: 50n,
            },
            // Level move on salt 3 from 200 -> 250
            {
              salt: 3n,
              isToken1: false,
              level: 250,
              size: 900n,
              placed: true,
              previousLevel: 200,
              removed: 800n,
              filled: 0n,
            },
          ],
          delta0: 300n,
          delta1: -50n,
        }),
      }),
      makeRawLog({
        blockNumber: 11,
        transactionIndex: 2,
        logIndex: 2,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            // Collect op 0: cancel partially filled bid
            {
              salt: 4n,
              isToken1: true,
              level: -50,
              size: 0n,
              placed: false,
              previousLevel: -50,
              removed: 2_000n,
              filled: 600n,
            },
            // Collect op 1: re-place unfilled size (with 1-wei rounding difference)
            {
              salt: 4n,
              isToken1: true,
              level: -50,
              size: 1_399n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: -600n,
          delta1: -1n,
        }),
      }),
    ]);

    const afterBlock11 = await queryQuoterBooks(
      chainId,
      afterBlock10[0].last_event_id,
    );
    expect(afterBlock11).toHaveLength(1);
    // Ask 100: 1500 - 300 + 400 - 200 = 1400; Ask 200 removed; Ask 250: 900; Bid -50: 1399
    expect(afterBlock11[0].levels).toEqual([
      { l: 100, s: false, d: "1400" },
      { l: 250, s: false, d: "900" },
      { l: -50, s: true, d: "1399" },
    ]);

    // Block 12: full cancel of bid -50 + settling an already-exhausted order (0 level deltas)
    await ingestRawLogs(chainId, [
      makeRawLog({
        blockNumber: 12,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 4n,
              isToken1: true,
              level: 0,
              size: 0n,
              placed: false,
              previousLevel: -50,
              removed: 1_399n,
              filled: 0n,
            },
          ],
          delta0: 0n,
          delta1: -1_399n,
        }),
      }),
      makeRawLog({
        blockNumber: 12,
        transactionIndex: 1,
        logIndex: 1,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            // Already-exhausted cohort settlement: removed = 0, placed = false, filled > 0
            {
              salt: 99n,
              isToken1: false,
              level: 0,
              size: 0n,
              placed: false,
              previousLevel: 100,
              removed: 0n,
              filled: 250n,
            },
          ],
          delta0: 0n,
          delta1: -260n,
        }),
      }),
    ]);

    const afterBlock12 = await queryQuoterBooks(
      chainId,
      afterBlock11[0].last_event_id,
    );
    expect(afterBlock12).toHaveLength(1);
    expect(afterBlock12[0].last_event_id).toBeGreaterThan(
      afterBlock11[0].last_event_id,
    );
    expect(afterBlock12[0].levels).toEqual([
      { l: 100, s: false, d: "1400" },
      { l: 250, s: false, d: "900" },
    ]);

    // Verify NFT ownership from LimitOrdersManager Transfer logs
    const { rows: nftOwners } = await client.query<{
      token_id: string;
      current_owner: string;
    }>(
      `SELECT token_id::text, current_owner::text
       FROM nonfungible_token_owners
       WHERE chain_id = $1 AND nft_address = $2
       ORDER BY token_id ASC`,
      [chainId, BigInt(MANAGER).toString()],
    );
    expect(nftOwners).toEqual([
      { token_id: "1", current_owner: BigInt(ALICE).toString() },
      { token_id: "2", current_owner: BigInt(ALICE).toString() },
    ]);
  });

  test("drains multi-level take sweeps on asks (ASC) and bids (DESC), handles consumeAll dust takes, and rejects over-drains", async () => {
    const chainId = 102;

    // Seed 3 ask levels (10, 20, 30) and 3 bid levels (-10, -20, -30)
    await ingestRawLogs(chainId, [
      makeRawLog({
        blockNumber: 20,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 1n,
              isToken1: false,
              level: 10,
              size: 100n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            {
              salt: 2n,
              isToken1: false,
              level: 20,
              size: 200n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            {
              salt: 3n,
              isToken1: false,
              level: 30,
              size: 300n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            {
              salt: 4n,
              isToken1: true,
              level: -10,
              size: 150n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            {
              salt: 5n,
              isToken1: true,
              level: -20,
              size: 250n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            {
              salt: 6n,
              isToken1: true,
              level: -30,
              size: 350n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 600n,
          delta1: 750n,
        }),
      }),
    ]);

    // Sweep 1: Ask sweep starting at 10..30 filling 350 -> exhausts 10 (100) + 20 (200), partially drains 30 (50 -> 250 left)
    // Sweep 2: Bid sweep starting at -10..-30 filling 450 -> exhausts -10 (150) + -20 (250), partially drains -30 (50 -> 300 left)
    // Sweep 3: Exact-in consumeAll dust take on asks paying 3 wei of token1 and filling 0 units of token0
    await ingestRawLogs(chainId, [
      makeRawLog({
        blockNumber: 21,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: 400n,
          consumeAll: false,
          isToken1: true,
          startLevel: 10,
          limitLevel: 30,
          delta0: -350n,
          delta1: 400n,
        }),
      }),
      makeRawLog({
        blockNumber: 21,
        transactionIndex: 1,
        logIndex: 1,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: 500n,
          consumeAll: false,
          isToken1: false,
          startLevel: -10,
          limitLevel: -30,
          delta0: 500n,
          delta1: -450n,
        }),
      }),
      makeRawLog({
        blockNumber: 21,
        transactionIndex: 2,
        logIndex: 2,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: 3n,
          consumeAll: true,
          isToken1: true,
          startLevel: 30,
          limitLevel: 40,
          delta0: 0n,
          delta1: 3n,
        }),
      }),
    ]);

    const books = await queryQuoterBooks(chainId);
    expect(books).toHaveLength(1);
    expect(books[0].levels).toEqual([
      { l: 30, s: false, d: "250" },
      { l: -30, s: true, d: "300" },
    ]);

    // Verify dust take row was stored and produced zero level deltas
    const { rows: dustTakes } = await client.query<{
      event_id: string;
      delta_count: number;
    }>(
      `SELECT t.event_id::text,
              (SELECT COUNT(*)::int FROM limit_order_level_deltas d
               WHERE d.chain_id = t.chain_id AND d.event_id = t.event_id) AS delta_count
       FROM limit_order_takes t
       WHERE t.chain_id = $1 AND t.delta0 = 0 AND t.delta1 = 3`,
      [chainId],
    );
    expect(dustTakes).toHaveLength(1);
    expect(dustTakes[0].delta_count).toBe(0);
    expect(books[0].last_event_id.toString()).toBe(dustTakes[0].event_id);

    // Over-drain beyond resting depth in window throws an invariant error
    let overDrainError: unknown;
    try {
      await ingestRawLogs(chainId, [
        makeRawLog({
          blockNumber: 22,
          transactionIndex: 0,
          logIndex: 0,
          address: LIMIT_ORDERS,
          topics: [],
          data: encodeLimitOrderTakeLog({
            token0: TOKEN0,
            token1: TOKEN1,
            amount: -251n,
            consumeAll: false,
            isToken1: false,
            startLevel: 30,
            limitLevel: 30,
            delta0: -251n,
            delta1: 300n,
          }),
        }),
      ]);
    } catch (error) {
      overDrainError = error;
    }
    expect(overDrainError).toBeInstanceOf(Error);
    expect((overDrainError as Error).message).toContain(
      "LimitOrders take drained 250 of 251",
    );
  });

  test("is idempotent on redelivered logs and restores exact state across multi-block reorgs and replay", async () => {
    const chainId = 103;

    const block30Logs = [
      makeTransferLog({
        blockNumber: 30,
        transactionIndex: 0,
        logIndex: 0,
        from: ZERO_ADDRESS,
        to: ALICE,
        id: 10n,
      }),
      makeRawLog({
        blockNumber: 30,
        transactionIndex: 0,
        logIndex: 1,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 10n,
              isToken1: false,
              level: 500,
              size: 1_000n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 1_000n,
          delta1: 0n,
        }),
      }),
    ];

    // Block 31 places a new level 600 (+700) and transfers NFT 10 to BOB
    const block31Logs = [
      makeTransferLog({
        blockNumber: 31,
        transactionIndex: 0,
        logIndex: 0,
        from: ALICE,
        to: BOB,
        id: 10n,
      }),
      makeRawLog({
        blockNumber: 31,
        transactionIndex: 0,
        logIndex: 1,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 11n,
              isToken1: false,
              level: 600,
              size: 700n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 700n,
          delta1: 0n,
        }),
      }),
    ];

    // Block 32 completely drains BOTH level 500 (-1000) AND level 600 (-700) to 0!
    // Rolling back blocks >= 31 tests multi-block cascade where level 600 was
    // placed in block 31 and drained to 0 in block 32.
    const block32Logs = [
      makeRawLog({
        blockNumber: 32,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -1_700n,
          consumeAll: false,
          isToken1: false,
          startLevel: 500,
          limitLevel: 600,
          delta0: -1_700n,
          delta1: 2_000n,
        }),
      }),
    ];

    await ingestRawLogs(chainId, block30Logs);
    const snapshot30 = await queryQuoterBooks(chainId);
    expect(snapshot30[0].levels).toEqual([{ l: 500, s: false, d: "1000" }]);

    // Redeliver block 30 logs -> ON CONFLICT DO NOTHING must not double-apply deltas
    await ingestRawLogs(chainId, block30Logs, false);
    expect(await queryQuoterBooks(chainId)).toEqual(snapshot30);

    await ingestRawLogs(chainId, [...block31Logs, ...block32Logs]);
    const snapshot32 = await queryQuoterBooks(chainId);
    // Book row remains with empty levels=[] and advanced last_event_id so quoter clears its cache
    expect(snapshot32).toHaveLength(1);
    expect(snapshot32[0].levels).toEqual([]);
    expect(snapshot32[0].last_event_id).toBeGreaterThan(
      snapshot30[0].last_event_id,
    );

    // Redeliver block 32 take log (which would fail over-drain if deltas ran again!)
    await ingestRawLogs(chainId, block32Logs, false);
    expect(await queryQuoterBooks(chainId)).toEqual(snapshot32);

    // Multi-block reorg: delete blocks >= 31
    await client.query(
      `DELETE FROM blocks WHERE chain_id = $1 AND block_number >= 31`,
      [chainId],
    );

    const afterRollback31 = await queryQuoterBooks(chainId);
    expect(afterRollback31).toEqual(snapshot30);

    // NFT 10 ownership also rewound from BOB back to ALICE
    const { rows: ownerAfterReorg } = await client.query<{
      current_owner: string;
    }>(
      `SELECT current_owner::text FROM nonfungible_token_owners
       WHERE chain_id = $1 AND nft_address = $2 AND token_id = 10`,
      [chainId, BigInt(MANAGER).toString()],
    );
    expect(ownerAfterReorg).toEqual([
      { current_owner: BigInt(ALICE).toString() },
    ]);

    // Replay blocks 31 & 32 -> restores exact snapshot32 state
    await ingestRawLogs(chainId, [...block31Logs, ...block32Logs]);
    expect(await queryQuoterBooks(chainId)).toEqual(snapshot32);

    // Verify recompute_limit_order_book_state matches trigger-maintained state
    await client.query(
      `SELECT recompute_limit_order_book_state($1, $2, $3, $4)`,
      [
        chainId,
        BigInt(LIMIT_ORDERS).toString(),
        BigInt(TOKEN0).toString(),
        BigInt(TOKEN1).toString(),
      ],
    );
    expect(await queryQuoterBooks(chainId)).toEqual(snapshot32);

    // Full rollback of all blocks >= 30 removes the book row completely
    await client.query(
      `DELETE FROM blocks WHERE chain_id = $1 AND block_number >= 30`,
      [chainId],
    );
    expect(await queryQuoterBooks(chainId)).toEqual([]);
  });

  test("blocks updates to immutable limit order event and delta tables", async () => {
    const chainId = 104;
    await ingestRawLogs(chainId, [
      makeRawLog({
        blockNumber: 40,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: MANAGER,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 1n,
              isToken1: false,
              level: 10,
              size: 100n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 100n,
          delta1: 0n,
        }),
      }),
      makeRawLog({
        blockNumber: 40,
        transactionIndex: 1,
        logIndex: 1,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -25n,
          consumeAll: false,
          isToken1: false,
          startLevel: 10,
          limitLevel: 10,
          delta0: -25n,
          delta1: 30n,
        }),
      }),
    ]);

    for (const sql of [
      `UPDATE limit_order_takes SET amount = 0 WHERE chain_id = ${chainId}`,
      `UPDATE limit_order_set_batches SET delta0 = 0 WHERE chain_id = ${chainId}`,
      `UPDATE limit_order_set_operations SET size = 0 WHERE chain_id = ${chainId}`,
      `UPDATE limit_order_level_deltas SET depth_delta = 1 WHERE chain_id = ${chainId}`,
    ]) {
      let updateError: unknown;
      try {
        await client.query(sql);
      } catch (error) {
        updateError = error;
      }
      expect(updateError).toBeInstanceOf(Error);
      expect((updateError as Error).message).toContain(
        "Updates are not allowed",
      );
    }
  });
});
