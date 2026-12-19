import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { encodeEventTopics, hexToNumber, type Hex } from "viem";
import {
  advanceLimitOrdersSyncState,
  catchUpLimitOrdersOnStartup,
  configuredLimitOrdersEmitters,
  LIMIT_ORDERS_DEPLOY_BLOCKS,
  resolveLimitOrdersCatchUpChunkSize,
  resolveLimitOrdersDeployBlock,
} from "../../src/evm/limitOrdersCatchUp";
import {
  encodeLimitOrderSetBatchLog,
  encodeLimitOrderTakeLog,
} from "../../src/evm/limitOrdersEvent";
import {
  createLimitOrdersProcessors,
  LIMIT_ORDERS_MANAGER_ABI,
} from "../../src/evm/limitOrdersProcessors";
import {
  logStreamFilters,
  processEvmBlock,
} from "../../src/evm/logProcessorsShared";
import {
  groupLogsByBlock,
  type RawLog,
  type RpcLike,
} from "../../src/evm/logStream";
import { createClient } from "../helpers/db.js";
import { createPgliteDao } from "../helpers/pgliteDao.js";

const LIMIT_ORDERS = "0x4595274Bb18Aaa81FEFCF9e4dbCB018dd0D4b05A";
const MANAGER = "0xDd44796a7334Fac01130da54EB436f840f40Ec25";
const TOKEN0 = "0x5587AF6850b9c11d6694026db0984Fe8F4f44246";
const TOKEN1 = "0x6D8F0CD088f341d7361878fAdC870f0D3ee39D6b";
const ALICE = "0x000000000000000000000000000000000000a11c";
const BOB = "0x0000000000000000000000000000000000000b0b";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const processors = createLimitOrdersProcessors({
  limitOrdersAddress: LIMIT_ORDERS,
  limitOrdersManagerAddress: MANAGER,
});
const filters = logStreamFilters(processors);
const emitters = configuredLimitOrdersEmitters({
  limitOrdersAddress: LIMIT_ORDERS,
  limitOrdersManagerAddress: MANAGER,
});

let client: PGlite;

beforeAll(async () => {
  client = await createClient();
});

afterAll(async () => {
  await client.close();
});

function toHex(value: number | bigint): Hex {
  return `0x${BigInt(value).toString(16)}`;
}

function blockHashHex(blockNumber: number, fork = 0): Hex {
  const value = BigInt(fork) * (1n << 64n) + BigInt(blockNumber);
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function makeRawLog(input: {
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
  address: `0x${string}`;
  topics: Hex[];
  data: Hex;
  fork?: number;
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
    blockHash: blockHashHex(input.blockNumber, input.fork ?? 0),
    blockNumber: toHex(input.blockNumber),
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
  fork?: number;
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
    fork: input.fork,
  });
}

interface GetLogsCall {
  fromBlock: number;
  toBlock: number;
  addresses: string[];
}

function createMockRpc(options: {
  logs: RawLog[];
  failGetLogsFromBlock?: number;
  fork?: number;
}) {
  const getLogsCalls: GetLogsCall[] = [];
  const getBlockCalls: number[] = [];

  const handleGetLogs = (filter: {
    fromBlock: Hex;
    toBlock: Hex;
    address: string | string[];
  }): RawLog[] => {
    const fromBlock = hexToNumber(filter.fromBlock);
    const toBlock = hexToNumber(filter.toBlock);
    const rawAddresses = Array.isArray(filter.address)
      ? filter.address
      : [filter.address];
    getLogsCalls.push({ fromBlock, toBlock, addresses: rawAddresses });

    if (
      options.failGetLogsFromBlock !== undefined &&
      fromBlock >= options.failGetLogsFromBlock
    ) {
      throw new Error(`Simulated RPC failure at block ${fromBlock}`);
    }

    const wanted = new Set(rawAddresses.map((a) => a.toLowerCase()));
    return options.logs.filter((log) => {
      const n = hexToNumber(log.blockNumber);
      return (
        n >= fromBlock && n <= toBlock && wanted.has(log.address.toLowerCase())
      );
    });
  };

  const handleGetBlock = (tag: Hex) => {
    const blockNumber = hexToNumber(tag);
    getBlockCalls.push(blockNumber);
    return {
      number: toHex(blockNumber),
      hash: blockHashHex(blockNumber, options.fork ?? 0),
      timestamp: toHex(1_700_000_000 + blockNumber * 2),
      baseFeePerGas: toHex(1_000_000_000),
    };
  };

  const rpc: RpcLike = {
    request: (async ({
      method,
      params,
    }: {
      method: string;
      params: unknown[];
    }) => {
      if (method === "eth_getLogs") {
        return handleGetLogs(
          params[0] as {
            fromBlock: Hex;
            toBlock: Hex;
            address: string | string[];
          },
        );
      }
      if (method === "eth_getBlockByNumber") {
        return handleGetBlock(params[0] as Hex);
      }
      throw new Error(`Unexpected RPC method ${method}`);
    }) as RpcLike["request"],
  };

  return { rpc, getLogsCalls, getBlockCalls };
}

async function seedCursor(chainId: number, blockNumber: number, fork = 0) {
  await client.query(
    `INSERT INTO indexer_cursor (chain_id, order_key, unique_key, last_updated, fork_counter)
     VALUES ($1, $2, $3, NOW(), 0)
     ON CONFLICT (chain_id) DO UPDATE
       SET order_key = EXCLUDED.order_key,
           unique_key = EXCLUDED.unique_key,
           last_updated = NOW()`,
    [chainId, blockNumber, BigInt(blockHashHex(blockNumber, fork)).toString()],
  );
}

async function queryLevels(chainId: number) {
  const { rows } = await client.query<{
    is_token1: boolean;
    level: number;
    depth: string;
  }>(
    `SELECT is_token1, level, depth::text AS depth
     FROM limit_order_levels
     WHERE chain_id = $1 AND emitter = $2
     ORDER BY is_token1 ASC, level ASC`,
    [chainId, BigInt(LIMIT_ORDERS).toString()],
  );
  return rows;
}

async function querySyncState(chainId: number) {
  const { rows } = await client.query<{
    emitter: string;
    synced_block_number: string;
  }>(
    `SELECT emitter::text AS emitter, synced_block_number::text AS synced_block_number
     FROM limit_order_sync_state
     WHERE chain_id = $1
     ORDER BY limit_order_sync_state.emitter ASC`,
    [chainId],
  );
  return rows.map((row) => ({
    emitter: row.emitter,
    syncedBlockNumber: Number(row.synced_block_number),
  }));
}

async function applyLiveBlock(
  chainId: number,
  expectedOrderKey: bigint,
  blockNumber: number,
  rawLogs: RawLog[],
  fork = 0,
) {
  const dao = createPgliteDao(client, BigInt(chainId));
  const [streamBlock] = groupLogsByBlock(rawLogs, filters);
  const blockHash = blockHashHex(blockNumber, fork);
  const blockTime = new Date((1_700_000_000 + blockNumber * 2) * 1000);

  await dao.begin(async (tx) => {
    await tx.deleteOldBlockNumbers(blockNumber);
    await tx.insertBlock({
      number: blockNumber,
      hash: BigInt(blockHash),
      time: blockTime,
      baseFeePerGas: 1_000_000_000n,
      numEvents: streamBlock ? streamBlock.logs.length : 0,
    });
    if (streamBlock) {
      await processEvmBlock(processors, streamBlock, blockNumber, tx);
    }
    await advanceLimitOrdersSyncState(tx, emitters, blockNumber);
    await tx.writeCursor(
      { orderKey: BigInt(blockNumber), uniqueKey: blockHash },
      {
        orderKey: expectedOrderKey,
        uniqueKey: blockHashHex(Number(expectedOrderKey), 0),
      },
      {
        number: blockNumber,
        hash: BigInt(blockHash),
        time: blockTime,
        baseFeePerGas: 1_000_000_000n,
      },
    );
  });
}

describe("LimitOrders historical startup catch-up", () => {
  test("pins all 15 EVM deployment blocks, supports LIMIT_ORDERS_DEPLOY_BLOCK override, and caps chunks at 10,000", () => {
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(1n)).toBe(26_666_613);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(10n)).toBe(161_055_522);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(56n)).toBe(140_316_542);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(100n)).toBe(49_874_641);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(130n)).toBe(66_961_514);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(137n)).toBe(99_336_250);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(143n)).toBe(132_243_747);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(480n)).toBe(39_187_149);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(4326n)).toBe(34_912_951);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(4663n)).toBe(142_129_545);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(8453n)).toBe(69_290_251);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(42161n)).toBe(532_562_724);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(57073n)).toBe(64_211_592);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(99901n)).toBe(27_947_275);
    expect(LIMIT_ORDERS_DEPLOY_BLOCKS.get(11155111n)).toBe(12_317_255);

    expect(
      resolveLimitOrdersDeployBlock({
        chainId: 8453n,
        startingCursorBlockNumber: 40_202_913,
      }),
    ).toBe(69_290_251);
    expect(
      resolveLimitOrdersDeployBlock({
        chainId: 8453n,
        deployBlockOverride: "500",
        startingCursorBlockNumber: 40_202_913,
      }),
    ).toBe(500);
    expect(
      resolveLimitOrdersDeployBlock({
        chainId: 999999n,
        startingCursorBlockNumber: 12_345,
      }),
    ).toBe(12_345);

    expect(resolveLimitOrdersCatchUpChunkSize(25_000)).toBe(10_000);
    expect(resolveLimitOrdersCatchUpChunkSize(10_000)).toBe(10_000);
    expect(resolveLimitOrdersCatchUpChunkSize(1_000)).toBe(1_000);
  });

  test("catches up existing chain at cursor 1000 (set at 500, take at 700) in order so live cancel/take at 1001..1002 succeed with exact depth", async () => {
    const chainId = 201;
    const dao = createPgliteDao(client, BigInt(chainId));
    await seedCursor(chainId, 1_000);

    // Pre-existing block 500 (e.g. from an earlier Core swap), while block 700 is absent from `blocks`
    await client.query(
      `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
       VALUES ($1, 500, $2, $3, 1)`,
      [
        chainId,
        BigInt(blockHashHex(500)).toString(),
        new Date((1_700_000_000 + 500 * 2) * 1000),
      ],
    );

    const historicalLogs: RawLog[] = [
      makeTransferLog({
        blockNumber: 500,
        transactionIndex: 1,
        logIndex: 0,
        from: ZERO_ADDRESS,
        to: ALICE,
        id: 1n,
      }),
      makeRawLog({
        blockNumber: 500,
        transactionIndex: 1,
        logIndex: 1,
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
              level: 100,
              size: 1_000n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
            {
              salt: 2n,
              isToken1: false,
              level: 200,
              size: 500n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 1_500n,
          delta1: 0n,
        }),
      }),
      makeRawLog({
        blockNumber: 700,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -600n,
          consumeAll: false,
          isToken1: false,
          startLevel: 100,
          limitLevel: 200,
          delta0: -600n,
          delta1: 660n,
        }),
      }),
    ];

    const mock = createMockRpc({ logs: historicalLogs });
    const cursor = (await dao.loadCursor())!;

    const result = await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainId),
      dao,
      rpc: mock.rpc,
      cursor,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 1_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 100,
      deployBlockOverride: 400,
    });

    expect(result).toEqual({
      deployBlock: 400,
      targetBlock: 1_000,
      chunksProcessed: 1,
      blocksWithEvents: 2,
      eventsProcessed: 3,
    });

    // Cursor verification read block 1000; block 700 was fetched because absent from `blocks`;
    // block 500 was ALREADY in `blocks`, so eth_getBlockByNumber(500) was skipped!
    expect(mock.getBlockCalls).toEqual([1_000, 700]);
    expect(mock.getBlockCalls).not.toContain(500);

    expect(await queryLevels(chainId)).toEqual([
      { is_token1: false, level: 100, depth: "400" },
      { is_token1: false, level: 200, depth: "500" },
    ]);
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 1_000 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 1_000 },
    ]);

    // Subsequent live cancel at block 1001 removes the remaining 400 depth at level 100 cleanly
    await applyLiveBlock(chainId, 1_000n, 1_001, [
      makeRawLog({
        blockNumber: 1_001,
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
              level: 100,
              size: 0n,
              placed: false,
              previousLevel: 100,
              removed: 400n,
              filled: 600n,
            },
          ],
          delta0: -400n,
          delta1: -660n,
        }),
      }),
    ]);
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: false, level: 200, depth: "500" },
    ]);

    // Subsequent live take at block 1002 drains the remaining 500 depth at level 200 cleanly
    await applyLiveBlock(chainId, 1_001n, 1_002, [
      makeRawLog({
        blockNumber: 1_002,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -500n,
          consumeAll: false,
          isToken1: false,
          startLevel: 100,
          limitLevel: 200,
          delta0: -500n,
          delta1: 600n,
        }),
      }),
    ]);
    expect(await queryLevels(chainId)).toEqual([]);
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 1_002 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 1_002 },
    ]);

    // Restarting once caught up performs zero RPC calls
    const restartMock = createMockRpc({ logs: [] });
    const restartResult = await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainId),
      dao,
      rpc: restartMock.rpc,
      cursor: (await dao.loadCursor())!,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 1_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 100,
      deployBlockOverride: 400,
    });
    expect(restartResult?.chunksProcessed).toBe(0);
    expect(restartMock.getLogsCalls).toEqual([]);
    expect(restartMock.getBlockCalls).toEqual([]);
  });

  test("caps chunks to <= 10,000 blocks and resumes idempotently across mid-backfill restarts and duplicate replays", async () => {
    const chainId = 202;
    const dao = createPgliteDao(client, BigInt(chainId));
    await seedCursor(chainId, 35_000);

    const logs: RawLog[] = [
      makeRawLog({
        blockNumber: 12_000,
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
              salt: 7n,
              isToken1: true,
              level: -50,
              size: 800n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 0n,
          delta1: 800n,
        }),
      }),
      makeRawLog({
        blockNumber: 25_000,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -300n,
          consumeAll: false,
          isToken1: true,
          startLevel: -10,
          limitLevel: -100,
          delta0: 330n,
          delta1: -300n,
        }),
      }),
      makeRawLog({
        blockNumber: 32_000,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -200n,
          consumeAll: false,
          isToken1: true,
          startLevel: -10,
          limitLevel: -100,
          delta0: 220n,
          delta1: -200n,
        }),
      }),
    ];

    // First run: fail on the 3rd chunk (30_001..35_000) after committing chunks 1 & 2
    const failingMock = createMockRpc({
      logs,
      failGetLogsFromBlock: 30_001,
    });
    let caughtError: unknown;
    try {
      await catchUpLimitOrdersOnStartup({
        chainId: BigInt(chainId),
        dao,
        rpc: failingMock.rpc,
        cursor: (await dao.loadCursor())!,
        limitOrdersAddress: LIMIT_ORDERS,
        limitOrdersManagerAddress: MANAGER,
        // Intentionally > 10_000 to verify Math.min(getLogsRangeSize, 10_000) cap
        getLogsRangeSize: 25_000,
        suspectLogCount: 10_000,
        startingCursorBlockNumber: 1,
        deployBlockOverride: 10_001,
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(Error);

    expect(
      failingMock.getLogsCalls.map((c) => [
        c.fromBlock,
        c.toBlock,
        c.toBlock - c.fromBlock + 1,
      ]),
    ).toEqual([
      [10_001, 20_000, 10_000],
      [20_001, 30_000, 10_000],
      [30_001, 35_000, 5_000],
    ]);

    // Chunks 1 and 2 committed atomically through block 30,000
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 30_000 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 30_000 },
    ]);
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: true, level: -50, depth: "500" },
    ]);

    // Second run (restart): resumes strictly from 30_001..35_000 without re-fetching 10_001..30_000
    const resumeMock = createMockRpc({ logs });
    const resumeResult = await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainId),
      dao,
      rpc: resumeMock.rpc,
      cursor: (await dao.loadCursor())!,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 25_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 1,
      deployBlockOverride: 10_001,
    });
    expect(resumeResult?.chunksProcessed).toBe(1);
    expect(
      resumeMock.getLogsCalls.map((c) => [c.fromBlock, c.toBlock]),
    ).toEqual([[30_001, 35_000]]);
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: true, level: -50, depth: "300" },
    ]);
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 35_000 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 35_000 },
    ]);

    // Duplicate-insert guard: rewind sync state manually without deleting rows and replay 20_001..35_000
    await client.query(
      `UPDATE limit_order_sync_state SET synced_block_number = 20000 WHERE chain_id = $1`,
      [chainId],
    );
    const replayMock = createMockRpc({ logs });
    await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainId),
      dao,
      rpc: replayMock.rpc,
      cursor: (await dao.loadCursor())!,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 10_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 1,
      deployBlockOverride: 10_001,
    });
    // Already-indexed takes at 25_000 and 32_000 were skipped without double-draining!
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: true, level: -50, depth: "300" },
    ]);
  });

  test("handles fresh DB starting cursor (<= deployBlock records floor without RPC; > deployBlock backfills range)", async () => {
    const chainIdBefore = 203;
    const daoBefore = createPgliteDao(client, BigInt(chainIdBefore));
    const freshCursorBefore = await daoBefore.writeCursor(
      { orderKey: 12_317_255n },
      { orderKey: 0n },
    );
    const mockBefore = createMockRpc({ logs: [] });

    await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainIdBefore),
      dao: daoBefore,
      rpc: mockBefore.rpc,
      cursor: freshCursorBefore,
      initializedFreshCursor: true,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 1_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 12_317_255,
      deployBlockOverride: 12_317_255,
    });

    expect(mockBefore.getLogsCalls).toEqual([]);
    expect(await querySyncState(chainIdBefore)).toEqual([
      {
        emitter: BigInt(LIMIT_ORDERS).toString(),
        syncedBlockNumber: 12_317_255,
      },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 12_317_255 },
    ]);

    const chainIdAfter = 204;
    const daoAfter = createPgliteDao(client, BigInt(chainIdAfter));
    const freshCursorAfter = await daoAfter.writeCursor(
      { orderKey: 1_500n },
      { orderKey: 0n },
    );
    const mockAfter = createMockRpc({
      logs: [
        makeRawLog({
          blockNumber: 1_200,
          transactionIndex: 0,
          logIndex: 0,
          address: LIMIT_ORDERS,
          topics: [],
          data: encodeLimitOrderSetBatchLog({
            owner: ALICE,
            token0: TOKEN0,
            token1: TOKEN1,
            operations: [
              {
                salt: 99n,
                isToken1: false,
                level: 10,
                size: 250n,
                placed: true,
                previousLevel: 0,
                removed: 0n,
                filled: 0n,
              },
            ],
            delta0: 250n,
            delta1: 0n,
          }),
        }),
      ],
    });

    await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainIdAfter),
      dao: daoAfter,
      rpc: mockAfter.rpc,
      cursor: freshCursorAfter,
      initializedFreshCursor: true,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 1_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 1_500,
      deployBlockOverride: 1_000,
    });

    expect(mockAfter.getLogsCalls.map((c) => [c.fromBlock, c.toBlock])).toEqual(
      [[1_000, 1_500]],
    );
    expect(await queryLevels(chainIdAfter)).toEqual([
      { is_token1: false, level: 10, depth: "250" },
    ]);
  });

  test("rolls back live blocks after catch-up cleanly on reorgs and rewinds limit_order_sync_state", async () => {
    const chainId = 205;
    const dao = createPgliteDao(client, BigInt(chainId));
    await seedCursor(chainId, 1_000);

    const mock = createMockRpc({
      logs: [
        makeTransferLog({
          blockNumber: 500,
          transactionIndex: 0,
          logIndex: 0,
          from: ZERO_ADDRESS,
          to: ALICE,
          id: 42n,
        }),
        makeRawLog({
          blockNumber: 500,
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
                salt: 42n,
                isToken1: false,
                level: 100,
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
        makeRawLog({
          blockNumber: 700,
          transactionIndex: 0,
          logIndex: 0,
          address: LIMIT_ORDERS,
          topics: [],
          data: encodeLimitOrderTakeLog({
            token0: TOKEN0,
            token1: TOKEN1,
            amount: -250n,
            consumeAll: false,
            isToken1: false,
            startLevel: 100,
            limitLevel: 100,
            delta0: -250n,
            delta1: 275n,
          }),
        }),
      ],
    });

    await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainId),
      dao,
      rpc: mock.rpc,
      cursor: (await dao.loadCursor())!,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 1_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 100,
      deployBlockOverride: 400,
    });
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: false, level: 100, depth: "750" },
    ]);

    // Live block 1001: transfer NFT 42 ALICE -> BOB + add 200 depth at level 100 (total 950)
    await applyLiveBlock(chainId, 1_000n, 1_001, [
      makeTransferLog({
        blockNumber: 1_001,
        transactionIndex: 0,
        logIndex: 0,
        from: ALICE,
        to: BOB,
        id: 42n,
      }),
      makeRawLog({
        blockNumber: 1_001,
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
              salt: 43n,
              isToken1: false,
              level: 100,
              size: 200n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 200n,
          delta1: 0n,
        }),
      }),
    ]);

    // Live block 1002: take all 950 depth at level 100 (deleting the level row completely!)
    await applyLiveBlock(chainId, 1_001n, 1_002, [
      makeRawLog({
        blockNumber: 1_002,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -950n,
          consumeAll: false,
          isToken1: false,
          startLevel: 100,
          limitLevel: 100,
          delta0: -950n,
          delta1: 1_045n,
        }),
      }),
    ]);
    expect(await queryLevels(chainId)).toEqual([]);
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 1_002 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 1_002 },
    ]);

    // Reorg invalidating blocks 1001..1002 back to cursor 1000
    await dao.begin(async (tx) => {
      await tx.deleteOldBlockNumbers(1_001);
      await tx.writeCursor(
        { orderKey: 1_000n, uniqueKey: blockHashHex(1_000) },
        { orderKey: 1_002n, uniqueKey: blockHashHex(1_002) },
      );
    });

    // Resting depth, NFT owner, and sync state are all restored to exact block-1000 post-catch-up state
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: false, level: 100, depth: "750" },
    ]);
    const {
      rows: [ownerRow],
    } = await client.query<{ current_owner: string }>(
      `SELECT current_owner::text AS current_owner
       FROM nonfungible_token_owners
       WHERE chain_id = $1 AND nft_address = $2 AND token_id = 42`,
      [chainId, BigInt(MANAGER).toString()],
    );
    expect(ownerRow?.current_owner).toBe(BigInt(ALICE).toString());
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 1_000 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 1_000 },
    ]);

    // Replacement canonical block 1001 on fork 1 drains 350 from restored 750 -> exact 400 remaining
    await applyLiveBlock(
      chainId,
      1_000n,
      1_001,
      [
        makeRawLog({
          blockNumber: 1_001,
          transactionIndex: 0,
          logIndex: 0,
          address: LIMIT_ORDERS,
          topics: [],
          data: encodeLimitOrderTakeLog({
            token0: TOKEN0,
            token1: TOKEN1,
            amount: -350n,
            consumeAll: false,
            isToken1: false,
            startLevel: 100,
            limitLevel: 100,
            delta0: -350n,
            delta1: 385n,
          }),
          fork: 1,
        }),
      ],
      1,
    );
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: false, level: 100, depth: "400" },
    ]);
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 1_001 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 1_001 },
    ]);
  });

  test("sorts logs strictly by (blockNumber, logIndex) even when RPC returns intra-block set/take out of order", async () => {
    const chainId = 206;
    const dao = createPgliteDao(client, BigInt(chainId));
    await seedCursor(chainId, 900);

    // Intentionally supply take (logIndex 5) before set (logIndex 2) in block 600,
    // and block 750 before block 600, to verify strict (blockNumber, logIndex) ordering.
    const outOfOrderLogs: RawLog[] = [
      makeRawLog({
        blockNumber: 750,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -100n,
          consumeAll: false,
          isToken1: false,
          startLevel: 50,
          limitLevel: 50,
          delta0: -100n,
          delta1: 110n,
        }),
      }),
      makeRawLog({
        blockNumber: 600,
        transactionIndex: 2,
        logIndex: 5,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: -300n,
          consumeAll: false,
          isToken1: false,
          startLevel: 50,
          limitLevel: 50,
          delta0: -300n,
          delta1: 330n,
        }),
      }),
      makeRawLog({
        blockNumber: 600,
        transactionIndex: 1,
        logIndex: 2,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: ALICE,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 1n,
              isToken1: false,
              level: 50,
              size: 500n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 500n,
          delta1: 0n,
        }),
      }),
    ];

    const mock = createMockRpc({ logs: outOfOrderLogs });
    await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainId),
      dao,
      rpc: mock.rpc,
      cursor: (await dao.loadCursor())!,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 1_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 100,
      deployBlockOverride: 500,
    });

    expect(await queryLevels(chainId)).toEqual([
      { is_token1: false, level: 50, depth: "100" },
    ]);
  });

  test("bounds catch-up to verified canonical ancestor when stored cursor was orphaned offline", async () => {
    const chainId = 207;
    const dao = createPgliteDao(client, BigInt(chainId));
    // Stored cursor at 1000 is on orphaned fork 0, with canonical block 800 (fork 0)
    // and orphaned block 995 (fork 0) in `blocks`.
    await seedCursor(chainId, 1_000, 0);
    await client.query(
      `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
       VALUES ($1, 800, $2, NOW(), 1), ($1, 995, $3, NOW(), 1)`,
      [
        chainId,
        BigInt(blockHashHex(800, 0)).toString(),
        BigInt(blockHashHex(995, 0)).toString(),
      ],
    );

    // Canonical RPC serves fork 0 through block 900, and fork 1 above 900
    const logs: RawLog[] = [
      makeRawLog({
        blockNumber: 600,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: ALICE,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 1n,
              isToken1: false,
              level: 25,
              size: 400n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 400n,
          delta1: 0n,
        }),
        fork: 0,
      }),
      makeRawLog({
        blockNumber: 996,
        transactionIndex: 0,
        logIndex: 0,
        address: LIMIT_ORDERS,
        topics: [],
        data: encodeLimitOrderSetBatchLog({
          owner: ALICE,
          token0: TOKEN0,
          token1: TOKEN1,
          operations: [
            {
              salt: 2n,
              isToken1: false,
              level: 25,
              size: 900n,
              placed: true,
              previousLevel: 0,
              removed: 0n,
              filled: 0n,
            },
          ],
          delta0: 900n,
          delta1: 0n,
        }),
        fork: 1,
      }),
    ];

    const rpc: RpcLike = {
      request: (async ({
        method,
        params,
      }: {
        method: string;
        params: unknown[];
      }) => {
        if (method === "eth_getBlockByNumber") {
          const n = hexToNumber(params[0] as Hex);
          const fork = n > 900 ? 1 : 0;
          return {
            number: toHex(n),
            hash: blockHashHex(n, fork),
            timestamp: toHex(1_700_000_000 + n * 2),
          };
        }
        if (method === "eth_getLogs") {
          const filter = params[0] as { fromBlock: Hex; toBlock: Hex };
          const lo = hexToNumber(filter.fromBlock);
          const hi = hexToNumber(filter.toBlock);
          return logs.filter((l) => {
            const n = hexToNumber(l.blockNumber);
            return n >= lo && n <= hi;
          });
        }
        throw new Error(`Unexpected method ${method}`);
      }) as RpcLike["request"],
    };

    const result = await catchUpLimitOrdersOnStartup({
      chainId: BigInt(chainId),
      dao,
      rpc,
      cursor: (await dao.loadCursor())!,
      limitOrdersAddress: LIMIT_ORDERS,
      limitOrdersManagerAddress: MANAGER,
      getLogsRangeSize: 1_000,
      suspectLogCount: 10_000,
      startingCursorBlockNumber: 100,
      deployBlockOverride: 500,
    });

    // Caught up strictly through verified ancestor 800, leaving 995 untouched for blockStream rollback!
    expect(result?.targetBlock).toBe(800);
    expect(await queryLevels(chainId)).toEqual([
      { is_token1: false, level: 25, depth: "400" },
    ]);
    expect(await querySyncState(chainId)).toEqual([
      { emitter: BigInt(LIMIT_ORDERS).toString(), syncedBlockNumber: 800 },
      { emitter: BigInt(MANAGER).toString(), syncedBlockNumber: 800 },
    ]);
  });
});
