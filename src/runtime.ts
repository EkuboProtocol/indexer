import { logger } from "./_shared/logger";
import {
  DAO,
  type DiscoveredAddressSource,
  type IndexerCursor,
} from "./_shared/dao";
import { msToHumanShort } from "./_shared/msToHumanShort";
import {
  assertRecoveryWalkAllowed,
  assertRollbackDepthAllowed,
  parseMaxReorgDepth,
} from "./_shared/rollbackGuard";
import { loadConfig, requireDeployedRpcUrl } from "./config";
import type { NetworkEntrypoint, NetworkType } from "./types";

export type RuntimeBlockHeader = {
  number: number;
  hash: bigint;
  timestamp: number;
  baseFeePerGas: bigint | null;
};

export type ParsedRuntimeBlock<TBlock> = {
  block: TBlock;
  header: RuntimeBlockHeader;
};

type RuntimeEntrypoint<TBlock> = {
  networkType: NetworkType;
  createEntrypoint(
    chainId: bigint,
  ): Promise<NetworkEntrypoint<TBlock>> | NetworkEntrypoint<TBlock>;
  parseBlockHeader(block: unknown): ParsedRuntimeBlock<TBlock> | null;
};

export async function runIndexer<TBlock>({
  networkType,
  createEntrypoint,
  parseBlockHeader,
}: RuntimeEntrypoint<TBlock>) {
  requireDeployedRpcUrl(networkType);
  loadConfig(networkType);

  if (!process.env.NETWORK) {
    throw new Error(`Missing NETWORK`);
  }

  const chainId = BigInt(process.env.CHAIN_ID!);

  if (!chainId) {
    throw new Error("Missing CHAIN_ID");
  }

  const dao = DAO.create(process.env.PG_CONNECTION_STRING!, chainId);
  const maxReorgDepth = parseMaxReorgDepth(process.env.MAX_REORG_DEPTH);

  const NO_BLOCKS_TIMEOUT_MS = parseInt(
    process.env.NO_BLOCKS_TIMEOUT_MS || "0",
  );
  let noBlocksTimer: NodeJS.Timeout | null = null;

  function resetNoBlocksTimer() {
    if (noBlocksTimer) {
      clearTimeout(noBlocksTimer);
    }

    if (NO_BLOCKS_TIMEOUT_MS > 0) {
      noBlocksTimer = setTimeout(() => {
        logger.error(
          `No blocks received in the last ${msToHumanShort(
            NO_BLOCKS_TIMEOUT_MS,
            2,
          )}. Exiting process.`,
        );
        process.exit(1);
      }, NO_BLOCKS_TIMEOUT_MS);
    }
  }

  return (async function () {
    logger.info({ message: `Acquiring lock for chain ID ${chainId}` });
    const lockTimer = logger.startTimer();
    await dao.acquireLock();
    lockTimer.done({ message: `Acquired lock for chain ID ${chainId}` });

    const entrypoint = await createEntrypoint(chainId);

    let currentCursor: IndexerCursor;
    let initializedFreshCursor = false;
    {
      const initializeTimer = logger.startTimer();
      const expectedCursor = { orderKey: 0n };
      let initializedCursor: IndexerCursor | null = null;

      currentCursor = await dao.begin(async (dao) => {
        const databaseStartingCursor = await dao.loadCursor();
        if (databaseStartingCursor) {
          return databaseStartingCursor;
        } else {
          initializedFreshCursor = true;
          initializedCursor = await dao.writeCursor(
            {
              orderKey: BigInt(process.env.STARTING_CURSOR_BLOCK_NUMBER!),
            },
            // should never happen but so this will cause it to revert if there's a race condition
            expectedCursor,
          );
          return initializedCursor;
        }
      });

      initializeTimer.done({
        message: "Prepared indexer state",
        startingCursor: currentCursor,
        expectedCursor: initializedCursor ? expectedCursor : null,
        writtenCursor: initializedCursor,
      });
    }

    await entrypoint.prepareStartup?.(dao, currentCursor, {
      initializedFreshCursor,
    });
    resetNoBlocksTimer();

    const streamOptions = {
      startingCursor: currentCursor,
      loadPreviousCursor: async (before: number) => {
        await assertRecoveryWalkAllowed(dao, {
          chainId,
          from: currentCursor,
          before,
          maxReorgDepth,
        });
        const stored = await dao.loadPreviousBlockCursor(before);
        if (stored) return stored;
        // An empty database still has the operator's explicit indexing
        // boundary. Preserve it instead of backfilling from genesis.
        const initial = BigInt(process.env.STARTING_CURSOR_BLOCK_NUMBER!);
        return initial < BigInt(before) ? { orderKey: initial } : null;
      },
      // Every event-bearing block after the operator's starting boundary is
      // one this database claims to hold. The stream checks its first window
      // against that claim, so a gap left by an earlier run is rolled back
      // and re-indexed rather than adopted as already emitted.
      loadStoredBlocks: async (from: number, to: number) => {
        const floor = Number(process.env.STARTING_CURSOR_BLOCK_NUMBER!) + 1;
        return {
          from: floor,
          ...(await dao.loadStoredBlockDigests(Math.max(from, floor), to)),
        };
      },
      loadDiscoveredAddresses: (source: DiscoveredAddressSource) =>
        dao.loadDiscoveredAddresses(source),
    } as const;

    const stream = entrypoint.createStream(streamOptions);

    for await (const message of stream) {
      switch (message._tag) {
        case "heartbeat": {
          logger.debug(`Heartbeat`);

          // Note: We don't reset the no-blocks timer on heartbeats, only when actual blocks are received
          break;
        }

        case "finalize": {
          const finalizedCursor = message.finalize.cursor;
          await dao.updateFinalizedCursor(currentCursor, finalizedCursor);
          logger.info({
            evt: "finalize",
            chainId,
            finalizedCursor,
            expectedCursor: currentCursor,
          });
          break;
        }

        case "invalidate": {
          const invalidatedCursor = message.invalidate.cursor;
          const expectedCursor = currentCursor;
          assertRollbackDepthAllowed({
            chainId,
            from: expectedCursor,
            to: Number(invalidatedCursor.orderKey),
            maxReorgDepth,
          });
          currentCursor = await dao.begin(async (dao) => {
            await dao.deleteOldBlockNumbers(
              Number(invalidatedCursor.orderKey) + 1,
            );
            return dao.writeCursor(invalidatedCursor, expectedCursor);
          });
          logger.warn("Cursor invalidated", {
            invalidatedCursor,
            expectedCursor,
            writtenCursor: currentCursor,
          });
          break;
        }

        case "data": {
          resetNoBlocksTimer();
          const {
            endCursor,
            data: [block],
          } = message.data;
          const parsedBlock = parseBlockHeader(block);
          if (!parsedBlock) {
            throw new Error(
              `Received unexpected block type for ${networkType}`,
            );
          }

          const blockProcessingTimer = logger.startTimer();
          const expectedCursor = currentCursor;

          const blockNumber = parsedBlock.header.number;
          const blockTime = new Date(parsedBlock.header.timestamp);

          const plannedEvents = entrypoint.getPlannedEvents(parsedBlock.block);

          let eventsProcessed = 0;

          assertRollbackDepthAllowed({
            chainId,
            from: expectedCursor,
            to: blockNumber - 1,
            maxReorgDepth,
          });
          currentCursor = await dao.begin(async (dao) => {
            await dao.deleteOldBlockNumbers(blockNumber);

            await dao.insertBlock({
              number: parsedBlock.header.number,
              hash: parsedBlock.header.hash,
              time: blockTime,
              baseFeePerGas: parsedBlock.header.baseFeePerGas,
              numEvents: plannedEvents,
            });

            eventsProcessed = await entrypoint.processBlock({
              previousCursor: expectedCursor,
              block: parsedBlock.block,
              blockNumber,
              dao,
            });

            // endCursor is what we write so when we restart we delete any pending block information
            // The head rides along: an empty block writes no blocks row,
            // so this is the only record that the chain advanced.
            return dao.writeCursor(endCursor, expectedCursor, {
              number: parsedBlock.header.number,
              hash: parsedBlock.header.hash,
              time: blockTime,
              baseFeePerGas: parsedBlock.header.baseFeePerGas,
            });
          });

          const nowMs = Date.now();
          const lagMs = Math.max(0, nowMs - parsedBlock.header.timestamp);

          blockProcessingTimer.done({
            bNo: blockNumber,
            bTs: blockTime,
            evts: eventsProcessed,
            lag: msToHumanShort(lagMs, 2),
            expectedCursor,
            writtenCursor: currentCursor,
          });

          break;
        }
      }
    }
  })()
    .then(() => {
      logger.info("Stream closed gracefully");
      process.exit(0);
    })
    .catch((error) => {
      logger.error(error);
      process.exit(1);
    })
    .finally(async () => {
      await dao.releaseLock();
      await dao.end();
    });
}
