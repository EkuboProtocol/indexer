import type { EventKey } from "./_shared/eventKey";
import { logger } from "./_shared/logger";
import { parseCommonBlockHeader } from "./_shared/parseBlockHeader";
import { loadHexAddresses } from "./_shared/loadHexAddresses";
import { requireStarknetRpcUrl } from "./_shared/streamEndpoints";
import { runIndexer, type ParsedRuntimeBlock } from "./runtime";
import { createEventProcessors } from "./starknet/eventProcessors";
import {
  createStarknetEventStream,
  createStarknetRpc,
  type StarknetStreamBlock,
  type StarknetStreamFilter,
} from "./starknet/eventStream";
import type { NetworkEntrypoint, StreamOptions } from "./types";
import {
  CORE,
  LAUNCHY_CHAIN,
  LAUNCHY_START,
} from "./starknet/launchyDeployments";
import { launchyFilters, processLaunchyBlock } from "./starknet/launchy";
import { prepareLaunchyWriter } from "./starknet/launchyStartup";

export function parseStarknetBlockHeader(
  block: unknown,
): ParsedRuntimeBlock<StarknetStreamBlock> | null {
  if (!block || typeof block !== "object") return null;

  const starknetBlock = block as Partial<StarknetStreamBlock>;
  if (!starknetBlock.header || !Array.isArray(starknetBlock.logs)) {
    return null;
  }

  const common = parseCommonBlockHeader(starknetBlock.header);
  if (!common) return null;

  return {
    block: starknetBlock as StarknetStreamBlock,
    header: {
      ...common,
      baseFeePerGas: starknetBlock.header.baseFeePerGas ?? null,
    },
  };
}

export function createStarknetProcessors() {
  const starknetAddressConfig = loadHexAddresses({
    nftAddress: "NFT_ADDRESS",
    coreAddress: "CORE_ADDRESS",
    positionsAddress: "POSITIONS_ADDRESS",
    tokenRegistryAddress: "TOKEN_REGISTRY_ADDRESS",
    tokenRegistryV2Address: "TOKEN_REGISTRY_V2_ADDRESS",
    tokenRegistryV3Address: "TOKEN_REGISTRY_V3_ADDRESS",
    twammAddress: "TWAMM_ADDRESS",
    stakerAddress: "STAKER_ADDRESS",
    governorAddress: "GOVERNOR_ADDRESS",
    oracleAddress: "ORACLE_ADDRESS",
    limitOrdersAddress: "LIMIT_ORDERS_ADDRESS",
    splineLiquidityProviderAddress: "SPLINE_LIQUIDITY_PROVIDER_ADDRESS",
  });

  if (!starknetAddressConfig) {
    throw new Error("Missing or invalid Starknet contract addresses");
  }

  logger.info(`Indexing Starknet contracts`, { starknetAddressConfig });

  return createEventProcessors(starknetAddressConfig);
}

function activeLaunchyFilters(
  firstId: number,
  ready: boolean,
  boundary: number | null,
) {
  if (ready) return launchyFilters(firstId);
  if (boundary === null) return [];
  // The seed window still verifies ordinary events below the handoff. New
  // selectors only count after the predecessor's last committed block.
  return launchyFilters(firstId).map((filter) => ({
    ...filter,
    fromBlock: boundary + 1,
  }));
}

export async function createStarknetEntrypoint(
  chainId: bigint,
): Promise<NetworkEntrypoint<StarknetStreamBlock>> {
  const processors = createStarknetProcessors();
  const rpc = createStarknetRpc(
    requireStarknetRpcUrl(process.env.STARKNET_RPC_URL),
  );

  const reportedChainId = await rpc.request<string>("starknet_chainId", []);
  if (BigInt(reportedChainId) !== chainId) {
    throw new Error(
      `Starknet RPC chain ID ${reportedChainId} conflicts with ${chainId}`,
    );
  }

  const filters: StarknetStreamFilter[] = processors.map((processor, ix) => ({
    id: ix + 1,
    fromAddress: processor.filter.fromAddress,
    keys: processor.filter.keys,
  }));

  const launchyEnabled =
    chainId === LAUNCHY_CHAIN &&
    filters.some((f) => BigInt(f.fromAddress!) === BigInt(CORE));
  let launchyReady = false;
  let captureBoundary: number | null = null;
  let captureHealthy = false;

  const positiveInt = (name: string, fallbackValue: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallbackValue;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`${name} must be a positive integer, got ${raw}`);
    }
    return parsed;
  };

  async function captureBeforeDecode({
    previousCursor,
    block,
    dao,
  }: Parameters<NetworkEntrypoint<StarknetStreamBlock>["processBlock"]>[0]) {
    if (captureBoundary === null || launchyReady || !previousCursor) return;
    try {
      captureHealthy =
        captureHealthy &&
        (await dao.captureLaunchyBlock(
          previousCursor,
          block,
          processors.length,
        ));
    } catch {
      captureHealthy = false;
    }
    if (!captureHealthy) {
      // A successful join removes the journal and publishes coverage atomically.
      launchyReady = await dao.hasReadyLaunchyCoverageAtCommit(BigInt(CORE));
      if (!launchyReady)
        logger.warn({
          message:
            "Launchy capture stopped; ordinary indexing continues without readiness",
        });
    }
  }

  return {
    async prepareStartup(dao, cursor) {
      if (!launchyEnabled) return;
      launchyReady = await prepareLaunchyWriter(dao, cursor);
      if (!launchyReady && process.env.LAUNCHY_SPLIT_CAPTURE === "1") {
        try {
          captureBoundary = await dao.openLaunchyCapture(cursor);
          captureHealthy = captureBoundary !== null;
        } catch {
          logger.warn({
            message:
              "Launchy capture unavailable; continuing ordinary indexing",
          });
        }
      }
    },
    createStream(streamOptions: StreamOptions) {
      return createStarknetEventStream({
        rpc,
        filters: [
          ...filters,
          ...activeLaunchyFilters(
            processors.length + 1,
            launchyReady,
            captureBoundary,
          ),
        ],
        startingCursor: streamOptions.startingCursor,
        loadPreviousCursor: streamOptions.loadPreviousCursor,
        loadStoredBlocks: streamOptions.loadStoredBlocks,
        options: {
          pollIntervalMs: positiveInt("POLL_INTERVAL_MS", 2_000),
          maxPollIntervalMs: positiveInt("MAX_POLL_INTERVAL_MS", 30_000),
          quietPollsBeforeBackoff: positiveInt(
            "QUIET_POLLS_BEFORE_BACKOFF",
            30,
          ),
          maxLogRangeBlocks: positiveInt("GET_LOGS_RANGE_SIZE", 500),
          reorgWindowSeconds: positiveInt("REORG_WINDOW_SECONDS", 120),
          heartbeatIntervalMs: Number(
            streamOptions.heartbeatInterval.seconds * 1000n,
          ),
          onWarning: (message, detail) => logger.warn({ message, ...detail }),
        },
      });
    },
    getPlannedEvents(block: StarknetStreamBlock) {
      return block.logs.reduce(
        (total, event) => total + (event.filterIds?.length ?? 0),
        0,
      );
    },
    async processBlock({ block, blockNumber, dao, previousCursor }) {
      let eventsProcessed = 0;

      for (const event of block.logs) {
        const eventKey: EventKey = {
          blockNumber,
          transactionIndex: event.transactionIndex,
          eventIndex: event.eventIndex,
          emitter: event.address,
          transactionHash: event.transactionHash,
        };

        await Promise.all(
          event.filterIds.map(async (matchingFilterId: number) => {
            eventsProcessed++;
            if (matchingFilterId > processors.length) return;
            const processor = processors[matchingFilterId - 1]!;
            const { value: parsed } = processor.parser(event.data, 0);
            await processor.handle(dao, { key: eventKey, parsed });
          }),
        );
      }

      await captureBeforeDecode({ previousCursor, block, blockNumber, dao });
      if (launchyReady && blockNumber >= LAUNCHY_START) {
        if (
          block.logs.some((event) =>
            event.filterIds.some((id) => id > processors.length),
          )
        ) {
          await processLaunchyBlock(dao, block, blockNumber, rpc);
        }
        if (previousCursor)
          await dao.advanceLaunchyCoverage(
            previousCursor,
            blockNumber,
            BigInt(block.header.blockHash),
          );
      }
      return eventsProcessed;
    },
  };
}

if (import.meta.main) {
  await runIndexer({
    networkType: "starknet",
    createEntrypoint: createStarknetEntrypoint,
    parseBlockHeader: parseStarknetBlockHeader,
  });
}
