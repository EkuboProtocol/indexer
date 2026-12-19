import type { DAO, IndexerCursor } from "../_shared/dao";
import { logger } from "../_shared/logger";
import { ALCHEMY_PAYG_MAX_LOG_RANGE } from "../_shared/streamEndpoints";
import {
  createLimitOrdersProcessors,
  type LimitOrdersProcessorConfig,
} from "./limitOrdersProcessors";
import {
  logStreamFilters,
  processEvmBlock,
  type EvmLogProcessor,
} from "./logProcessorsShared";
import {
  fetchBlockByNumber,
  fetchLogsForAddresses,
  groupLogsByBlock,
  type RpcLike,
  type StreamBlock,
} from "./logStream";

/**
 * Known LimitOrders deployment blocks by chain ID. Used on startup to backfill
 * historical LimitOrders / LimitOrdersManager events when an existing chain's
 * `indexer_cursor` has already advanced past the contract's deployment.
 */
export const LIMIT_ORDERS_DEPLOY_BLOCKS: ReadonlyMap<bigint, number> = new Map<
  bigint,
  number
>([
  [1n, 26_666_613],
  [10n, 161_055_522],
  [56n, 140_316_542],
  [100n, 49_874_641],
  [130n, 66_961_514],
  [137n, 99_336_250],
  [143n, 132_243_747],
  [480n, 39_187_149],
  [4326n, 34_912_951],
  [4663n, 142_129_545],
  [8453n, 69_290_251],
  [42161n, 532_562_724],
  [57073n, 64_211_592],
  [99901n, 27_947_275],
  [11155111n, 12_317_255],
]);

export function configuredLimitOrdersEmitters(
  config: LimitOrdersProcessorConfig,
): `0x${string}`[] {
  if (!config.limitOrdersAddress) return [];
  return config.limitOrdersManagerAddress
    ? [config.limitOrdersAddress, config.limitOrdersManagerAddress]
    : [config.limitOrdersAddress];
}

function parseNonNegativeSafeInt(value: string | number, name: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${value}`);
  }
  return parsed;
}

export function resolveLimitOrdersDeployBlock(args: {
  chainId: bigint;
  deployBlockOverride?: string | number;
  startingCursorBlockNumber: number;
}): number {
  const { chainId, deployBlockOverride, startingCursorBlockNumber } = args;
  if (deployBlockOverride !== undefined && deployBlockOverride !== "") {
    return parseNonNegativeSafeInt(
      deployBlockOverride,
      "LIMIT_ORDERS_DEPLOY_BLOCK",
    );
  }
  const pinned = LIMIT_ORDERS_DEPLOY_BLOCKS.get(chainId);
  if (pinned !== undefined) return pinned;
  return parseNonNegativeSafeInt(
    startingCursorBlockNumber,
    "startingCursorBlockNumber",
  );
}

export function resolveLimitOrdersCatchUpChunkSize(
  getLogsRangeSize: number,
): number {
  if (!Number.isSafeInteger(getLogsRangeSize) || getLogsRangeSize <= 0) {
    throw new Error(
      `getLogsRangeSize must be a positive integer, got ${getLogsRangeSize}`,
    );
  }
  return Math.min(getLogsRangeSize, ALCHEMY_PAYG_MAX_LOG_RANGE);
}

async function isCanonicalBlockHash(
  rpc: RpcLike,
  blockNumber: number,
  expectedHash: string,
): Promise<boolean> {
  const header = await fetchBlockByNumber(rpc, blockNumber);
  return (
    header !== null &&
    header.number === blockNumber &&
    BigInt(header.hash) === BigInt(expectedHash)
  );
}

/**
 * Ensures catch-up never inserts canonical blocks above an orphaned stored
 * cursor before `blockStream` rolls back the non-canonical tail.
 */
async function resolveVerifiedCatchUpTarget(args: {
  dao: DAO;
  rpc: RpcLike;
  cursor: IndexerCursor;
  initializedFreshCursor?: boolean;
  deployBlock: number;
  startingCursorBlockNumber: number;
}): Promise<number> {
  const cursorBlock = Number(args.cursor.orderKey);
  const expectedHash = args.cursor.uniqueKey;
  if (
    args.initializedFreshCursor ||
    cursorBlock < args.deployBlock ||
    typeof expectedHash !== "string"
  ) {
    return cursorBlock;
  }
  if (await isCanonicalBlockHash(args.rpc, cursorBlock, expectedHash)) {
    return cursorBlock;
  }

  let before = cursorBlock;
  while (before > 0) {
    const prev = await args.dao.loadPreviousBlockCursor(before);
    if (!prev) break;
    const prevBlock = Number(prev.orderKey);
    if (
      typeof prev.uniqueKey === "string" &&
      (await isCanonicalBlockHash(args.rpc, prevBlock, prev.uniqueKey))
    ) {
      logger.warn({
        message:
          "stored cursor is not canonical during LimitOrders catch-up; catching up to verified ancestor",
        cursorBlock,
        verifiedBlock: prevBlock,
      });
      return prevBlock;
    }
    before = prevBlock;
  }

  const fallback = Math.min(args.startingCursorBlockNumber, cursorBlock);
  logger.warn({
    message:
      "stored cursor is not canonical during LimitOrders catch-up; falling back to starting boundary",
    cursorBlock,
    fallbackBlock: fallback,
  });
  return fallback;
}

async function hydrateMissingBlockHeader(
  rpc: RpcLike,
  block: StreamBlock,
  storedHash: string | undefined,
): Promise<void> {
  const blockNumber = Number(block.header.blockNumber);
  if (storedHash !== undefined) {
    if (BigInt(storedHash) !== BigInt(block.header.blockHash)) {
      throw new Error(
        `Stored block ${blockNumber} hash ${storedHash} disagrees with LimitOrders log block hash ${block.header.blockHash}`,
      );
    }
    return;
  }

  const fetched = await fetchBlockByNumber(rpc, blockNumber);
  if (!fetched) {
    throw new Error(
      `Could not fetch header for LimitOrders event-bearing block ${blockNumber}`,
    );
  }
  if (
    fetched.number !== blockNumber ||
    BigInt(fetched.hash) !== BigInt(block.header.blockHash)
  ) {
    throw new Error(
      `Block ${blockNumber} changed hash between LimitOrders log read (${block.header.blockHash}) and header read (${fetched.hash})`,
    );
  }
  block.header.timestamp = fetched.timestamp;
  block.header.baseFeePerGas = fetched.baseFeePerGas;
}

async function hydrateChunkBlocks(
  rpc: RpcLike,
  dao: DAO,
  streamBlocks: StreamBlock[],
): Promise<Map<number, string>> {
  if (streamBlocks.length === 0) return new Map();
  const firstBlock = Number(streamBlocks[0].header.blockNumber);
  const lastBlock = Number(
    streamBlocks[streamBlocks.length - 1].header.blockNumber,
  );
  const storedHashes = await dao.loadStoredBlockHashes(firstBlock, lastBlock);
  for (const block of streamBlocks) {
    const blockNumber = Number(block.header.blockNumber);
    await hydrateMissingBlockHeader(rpc, block, storedHashes.get(blockNumber));
  }
  return storedHashes;
}

function processorsForEmitters(
  allProcessors: EvmLogProcessor[],
  activeEmitters: readonly `0x${string}`[],
): EvmLogProcessor[] {
  const wanted = new Set(activeEmitters.map((e) => e.toLowerCase()));
  return allProcessors.filter((p) => wanted.has(p.address.toLowerCase()));
}

async function commitCatchUpChunk(args: {
  dao: DAO;
  activeEmitters: readonly `0x${string}`[];
  activeProcessors: EvmLogProcessor[];
  streamBlocks: StreamBlock[];
  storedHashes: ReadonlyMap<number, string>;
  chunkEnd: number;
}): Promise<number> {
  let eventsProcessed = 0;
  await args.dao.begin(async (tx) => {
    for (const block of args.streamBlocks) {
      const blockNumber = Number(block.header.blockNumber);
      if (!args.storedHashes.has(blockNumber)) {
        const numEvents = block.logs.reduce(
          (sum, log) => sum + log.filterIds.length,
          0,
        );
        await tx.insertBlockIfAbsent({
          number: blockNumber,
          hash: BigInt(block.header.blockHash),
          time: block.header.timestamp,
          numEvents,
        });
      }
      eventsProcessed += await processEvmBlock(
        args.activeProcessors,
        block,
        blockNumber,
        tx,
      );
    }
    for (const emitter of args.activeEmitters) {
      await tx.upsertLimitOrderSyncedBlock(emitter, args.chunkEnd);
    }
  });
  return eventsProcessed;
}

async function recordSyncedFloor(
  dao: DAO,
  emitters: readonly `0x${string}`[],
  syncedByEmitter: Map<`0x${string}`, number | null>,
  blockNumber: number,
): Promise<void> {
  const pending = emitters.filter((emitter) => {
    const current = syncedByEmitter.get(emitter) ?? null;
    return current === null || current < blockNumber;
  });
  if (pending.length === 0) return;
  await dao.begin(async (tx) => {
    for (const emitter of pending) {
      await tx.upsertLimitOrderSyncedBlock(emitter, blockNumber);
    }
  });
}

function nextChunkPlan(args: {
  emitters: readonly `0x${string}`[];
  syncedByEmitter: ReadonlyMap<`0x${string}`, number | null>;
  deployBlock: number;
  targetBlock: number;
  chunkSize: number;
}): {
  chunkStart: number;
  chunkEnd: number;
  activeEmitters: `0x${string}`[];
} | null {
  const effective = (emitter: `0x${string}`) =>
    Math.max(
      args.syncedByEmitter.get(emitter) ?? args.deployBlock - 1,
      args.deployBlock - 1,
    );
  const minSynced = Math.min(...args.emitters.map(effective));
  if (minSynced >= args.targetBlock) return null;

  const chunkStart = minSynced + 1;
  let chunkEnd = Math.min(args.targetBlock, chunkStart + args.chunkSize - 1);
  for (const emitter of args.emitters) {
    const synced = effective(emitter);
    if (synced >= chunkStart && synced < chunkEnd) {
      chunkEnd = synced;
    }
  }
  const activeEmitters = args.emitters.filter(
    (emitter) => effective(emitter) < chunkStart,
  );
  return { chunkStart, chunkEnd, activeEmitters };
}

export interface CatchUpLimitOrdersArgs {
  chainId: bigint;
  dao: DAO;
  rpc: RpcLike;
  cursor: IndexerCursor;
  initializedFreshCursor?: boolean;
  limitOrdersAddress?: `0x${string}`;
  limitOrdersManagerAddress?: `0x${string}`;
  getLogsRangeSize: number;
  suspectLogCount: number | (() => number);
  startingCursorBlockNumber: number;
  deployBlockOverride?: string | number;
}

export interface CatchUpLimitOrdersResult {
  deployBlock: number;
  targetBlock: number;
  chunksProcessed: number;
  blocksWithEvents: number;
  eventsProcessed: number;
}

async function runChunkLoop(args: {
  chainId: bigint;
  dao: DAO;
  rpc: RpcLike;
  emitters: readonly `0x${string}`[];
  allProcessors: EvmLogProcessor[];
  syncedByEmitter: Map<`0x${string}`, number | null>;
  deployBlock: number;
  targetBlock: number;
  chunkSize: number;
  suspectLogCount: number | (() => number);
}): Promise<CatchUpLimitOrdersResult> {
  let chunksProcessed = 0;
  let blocksWithEvents = 0;
  let eventsProcessed = 0;

  while (true) {
    const plan = nextChunkPlan(args);
    if (!plan) break;

    if (chunksProcessed === 0) {
      logger.info({
        evt: "limit_orders_catch_up_start",
        chainId: args.chainId.toString(),
        fromBlock: plan.chunkStart,
        toBlock: args.targetBlock,
        chunkSize: args.chunkSize,
        emitters: args.emitters,
      });
    }

    const cap =
      typeof args.suspectLogCount === "function"
        ? args.suspectLogCount()
        : args.suspectLogCount;
    const rawLogs = await fetchLogsForAddresses(args.rpc, {
      fromBlock: plan.chunkStart,
      toBlock: plan.chunkEnd,
      addresses: plan.activeEmitters,
      suspectLogCount: cap,
    });

    const activeProcessors = processorsForEmitters(
      args.allProcessors,
      plan.activeEmitters,
    );
    const streamBlocks = groupLogsByBlock(
      rawLogs,
      logStreamFilters(activeProcessors),
    );
    const storedHashes = await hydrateChunkBlocks(
      args.rpc,
      args.dao,
      streamBlocks,
    );
    eventsProcessed += await commitCatchUpChunk({
      dao: args.dao,
      activeEmitters: plan.activeEmitters,
      activeProcessors,
      streamBlocks,
      storedHashes,
      chunkEnd: plan.chunkEnd,
    });
    blocksWithEvents += streamBlocks.length;
    chunksProcessed++;
    for (const emitter of plan.activeEmitters) {
      args.syncedByEmitter.set(emitter, plan.chunkEnd);
    }
  }

  if (chunksProcessed > 0) {
    logger.info({
      evt: "limit_orders_catch_up_complete",
      chainId: args.chainId.toString(),
      deployBlock: args.deployBlock,
      targetBlock: args.targetBlock,
      chunksProcessed,
      blocksWithEvents,
      eventsProcessed,
    });
  }

  return {
    deployBlock: args.deployBlock,
    targetBlock: args.targetBlock,
    chunksProcessed,
    blocksWithEvents,
    eventsProcessed,
  };
}

export async function catchUpLimitOrdersOnStartup(
  args: CatchUpLimitOrdersArgs,
): Promise<CatchUpLimitOrdersResult | null> {
  const emitters = configuredLimitOrdersEmitters(args);
  if (emitters.length === 0) return null;

  const deployBlock = resolveLimitOrdersDeployBlock({
    chainId: args.chainId,
    deployBlockOverride: args.deployBlockOverride,
    startingCursorBlockNumber: args.startingCursorBlockNumber,
  });
  const chunkSize = resolveLimitOrdersCatchUpChunkSize(args.getLogsRangeSize);
  const cursorBlock = Number(args.cursor.orderKey);

  const syncedByEmitter = new Map<`0x${string}`, number | null>();
  for (const emitter of emitters) {
    syncedByEmitter.set(
      emitter,
      await args.dao.loadLimitOrderSyncedBlock(emitter),
    );
  }

  const allCaughtUp = emitters.every((emitter) => {
    const synced = syncedByEmitter.get(emitter) ?? null;
    return synced !== null && synced >= cursorBlock;
  });
  if (allCaughtUp) {
    return {
      deployBlock,
      targetBlock: cursorBlock,
      chunksProcessed: 0,
      blocksWithEvents: 0,
      eventsProcessed: 0,
    };
  }

  if (args.initializedFreshCursor && cursorBlock <= deployBlock) {
    await recordSyncedFloor(args.dao, emitters, syncedByEmitter, cursorBlock);
    return {
      deployBlock,
      targetBlock: cursorBlock,
      chunksProcessed: 0,
      blocksWithEvents: 0,
      eventsProcessed: 0,
    };
  }

  const targetBlock = await resolveVerifiedCatchUpTarget({
    dao: args.dao,
    rpc: args.rpc,
    cursor: args.cursor,
    initializedFreshCursor: args.initializedFreshCursor,
    deployBlock,
    startingCursorBlockNumber: args.startingCursorBlockNumber,
  });

  if (targetBlock < deployBlock) {
    await recordSyncedFloor(args.dao, emitters, syncedByEmitter, targetBlock);
    return {
      deployBlock,
      targetBlock,
      chunksProcessed: 0,
      blocksWithEvents: 0,
      eventsProcessed: 0,
    };
  }

  const allProcessors = createLimitOrdersProcessors({
    limitOrdersAddress: args.limitOrdersAddress,
    limitOrdersManagerAddress: args.limitOrdersManagerAddress,
  });

  return runChunkLoop({
    chainId: args.chainId,
    dao: args.dao,
    rpc: args.rpc,
    emitters,
    allProcessors,
    syncedByEmitter,
    deployBlock,
    targetBlock,
    chunkSize,
    suspectLogCount: args.suspectLogCount,
  });
}

export async function advanceLimitOrdersSyncState(
  dao: DAO,
  emitters: readonly `0x${string}`[],
  blockNumber: number,
): Promise<void> {
  for (const emitter of emitters) {
    await dao.advanceLimitOrderSyncedBlock(emitter, blockNumber);
  }
}
