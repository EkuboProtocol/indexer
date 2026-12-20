import { createPublicClient, http } from "viem";
import type { DAO } from "./_shared/dao";
import {
  advanceLimitOrdersSyncState,
  catchUpLimitOrdersOnStartup,
  configuredLimitOrdersEmitters,
} from "./evm/limitOrdersCatchUp";
import {
  logStreamFilters,
  processEvmBlock,
  type EvmLogProcessor,
} from "./evm/logProcessorsShared";
import type { NetworkEntrypoint, StreamOptions } from "./types";

import { runIndexer, type ParsedRuntimeBlock } from "./runtime";

export { processEvmBlock };
import { logger } from "./_shared/logger";
import { parseCommonBlockHeader } from "./_shared/parseBlockHeader";
import {
  loadHexAddresses,
  loadOptionalHexAddress,
  type HexAddress,
} from "./_shared/loadHexAddresses";
import { withNullBlockRetry } from "./_shared/nullBlockRetry";
import { BLOCK_STREAM_DEFAULTS } from "./_shared/blockStream";
import {
  assertAlchemyLogRange,
  requireEvmRpcUrls,
} from "./_shared/streamEndpoints";
import { createLogStream, type StreamBlock as EvmBlock } from "./evm/logStream";
import { createLogProcessorsV2 } from "./evm/logProcessorsV2";
import { StickyRpc } from "./evm/stickyRpc";
import { createLogProcessorsV3 } from "./evm/logProcessorsV3";
import { parsePositionsProtocolFeeConfigs } from "./evm/positionsProtocolFeeConfig";
import { resolveZeroSeedLaunchPin } from "./evm/zeroSeedLaunchConfig";
import { zeroSeedLaunchCatchUpGuard } from "./evm/zeroSeedLaunchProcessors";
import { isProduction } from "./config";
import {
  loadMevCaptureV21Address,
  recordMevCaptureV21BlockState,
} from "./evm/mevCaptureV21";
import {
  loadUiMultiplierRefresherConfig,
  startUiMultiplierRefresher,
} from "./evm/uiMultiplier";

function requireAtLeastOneAddress(
  label: string,
  envNames: string[],
): HexAddress[] {
  const addresses = envNames
    .map((envName) => loadOptionalHexAddress(envName))
    .filter((address): address is HexAddress => Boolean(address));

  if (addresses.length === 0) {
    throw new Error(
      `Missing ${label}. Set at least one of: ${envNames.join(", ")}`,
    );
  }

  return addresses;
}

export function parseEvmBlockHeader(
  block: unknown,
): ParsedRuntimeBlock<EvmBlock> | null {
  if (!block || typeof block !== "object") return null;

  const evmBlock = block as Partial<EvmBlock>;
  if (!evmBlock.header || !Array.isArray(evmBlock.logs)) return null;

  const { header } = evmBlock;
  const common = parseCommonBlockHeader(header);
  if (!common) return null;

  return {
    block: evmBlock as EvmBlock,
    header: {
      ...common,
      baseFeePerGas: header.baseFeePerGas ?? null,
    },
  };
}

function logIndexedContracts({
  evmV2AddressConfig,
  evmV3AddressConfig,
  positionsV3ProtocolFeeConfigs,
  evmV3Ve33AddressConfig,
}: {
  evmV2AddressConfig: unknown;
  evmV3AddressConfig: unknown;
  positionsV3ProtocolFeeConfigs: { length: number } | null | undefined;
  evmV3Ve33AddressConfig: {
    ve33Address: unknown;
    veTokenAddress: unknown;
    ve33PositionsAddress: unknown;
  };
}): void {
  if (evmV2AddressConfig)
    logger.info(`Indexing V2 EVM contracts`, { evmV2AddressConfig });
  if (evmV3AddressConfig)
    logger.info(`Indexing V3 EVM contracts`, { evmV3AddressConfig });
  if (positionsV3ProtocolFeeConfigs?.length)
    logger.info(`Loaded V3 positions protocol fee configs`, {
      positionsV3ProtocolFeeConfigs,
    });
  if (
    evmV3Ve33AddressConfig.ve33Address ||
    evmV3Ve33AddressConfig.veTokenAddress ||
    evmV3Ve33AddressConfig.ve33PositionsAddress
  )
    logger.info(`Indexing V3 Ve33 contracts`, { evmV3Ve33AddressConfig });
}

/**
 * The configured contracts' log processors, in filter-id order. Exported so an
 * audit can build exactly the filters the stream uses.
 */
export function createEvmProcessors(): EvmLogProcessor[] {
  return createEvmIndexing().processors;
}

/** The pinned launch instance named by the environment, if launch support is on. */
function resolveConfiguredZeroSeedLaunchPin(
  coreAddress: `0x${string}` | undefined,
) {
  const pin = resolveZeroSeedLaunchPin({
    coreAddress,
    chainId: process.env.CHAIN_ID ? BigInt(process.env.CHAIN_ID) : undefined,
    address: loadOptionalHexAddress("ZERO_SEED_LAUNCH_ADDRESS"),
    runtimeCodehash: process.env.ZERO_SEED_LAUNCH_RUNTIME_CODEHASH as
      | `0x${string}`
      | undefined,
    production: isProduction(),
    warn: (message) => logger.warn(message),
  });
  if (pin)
    logger.info(`Indexing ZeroSeedLaunch`, {
      zeroSeedLaunchAddress: pin.address,
    });
  return pin;
}

/**
 * The processors, with the MEVCapture v2.1 extension and the launch instance
 * they index when either is configured.
 */
function createEvmIndexing() {
  const evmV2AddressConfig = loadHexAddresses({
    mevCaptureAddress: "MEV_CAPTURE_ADDRESS",
    coreAddress: "CORE_ADDRESS",
    positionsAddress: "POSITIONS_ADDRESS",
    oracleAddress: "ORACLE_ADDRESS",
    twammAddress: "TWAMM_ADDRESS",
    ordersAddress: "ORDERS_ADDRESS",
    incentivesAddress: "INCENTIVES_ADDRESS",
    tokenWrapperFactoryAddress: "TOKEN_WRAPPER_FACTORY_ADDRESS",
  });

  const evmV3AddressConfig = loadHexAddresses({
    mevCaptureAddress: "MEV_CAPTURE_V3_ADDRESS",
    boostedFeesConcentratedAddress: "BOOSTED_FEES_CONCENTRATED_V3_ADDRESS",
    boostedFeesStableswapAddress: "BOOSTED_FEES_STABLESWAP_V3_ADDRESS",
    coreAddress: "CORE_V3_ADDRESS",
    oracleAddress: "ORACLE_V3_ADDRESS",
    incentivesAddress: "INCENTIVES_V3_ADDRESS",
    tokenWrapperFactoryAddress: "TOKEN_WRAPPER_FACTORY_V3_ADDRESS",
    auctionsAddress: "AUCTIONS_V3_ADDRESS",
  });

  const positionsV3ProtocolFeeConfigs = parsePositionsProtocolFeeConfigs(
    process.env.POSITIONS_V3_PROTOCOL_FEE_CONFIGS,
  );

  const evmV3Ve33AddressConfig = {
    ve33Address: loadOptionalHexAddress("VE33_V3_ADDRESS"),
    veTokenAddress: loadOptionalHexAddress("VE_TOKEN_V3_ADDRESS"),
    ve33PositionsAddress: loadOptionalHexAddress("VE33_POSITIONS_V3_ADDRESS"),
  };

  const zeroSeedLaunchPin = resolveConfiguredZeroSeedLaunchPin(
    evmV3AddressConfig?.coreAddress,
  );

  if (!evmV2AddressConfig && !evmV3AddressConfig) {
    throw new Error("No config for either V2 or V3 contracts");
  }

  const mevCaptureV21 = mevCaptureV21Config(
    evmV2AddressConfig?.mevCaptureAddress,
    evmV3AddressConfig,
  );
  const evmV3LimitOrdersConfig = limitOrdersConfig(evmV3AddressConfig);

  logIndexedContracts({
    evmV2AddressConfig,
    evmV3AddressConfig,
    positionsV3ProtocolFeeConfigs,
    evmV3Ve33AddressConfig,
  });

  const processors = [
    ...(evmV2AddressConfig ? createLogProcessorsV2(evmV2AddressConfig) : []),
    ...(evmV3AddressConfig
      ? createLogProcessorsV3({
          ...evmV3AddressConfig,
          mevCaptureV21Address: mevCaptureV21?.extension,
          twammAddresses: requireAtLeastOneAddress("V3 TWAMM address", [
            "TWAMM_V3_ADDRESS",
            "LEGACY_TWAMM_V3_ADDRESS",
          ]),
          ordersAddresses: requireAtLeastOneAddress("V3 Orders address", [
            "ORDERS_V3_ADDRESS",
            "LEGACY_ORDERS_V3_ADDRESS",
            "RECOMPILED_ORDERS_V3_ADDRESS",
          ]),
          ...evmV3Ve33AddressConfig,
          ...evmV3LimitOrdersConfig,
          zeroSeedLaunchPins: zeroSeedLaunchPin ? [zeroSeedLaunchPin] : [],
          positionsContracts: positionsV3ProtocolFeeConfigs ?? [],
        })
      : []),
  ];
  return {
    processors,
    mevCaptureV21,
    zeroSeedLaunchPin,
    evmV3LimitOrdersConfig,
  };
}

/**
 * MEVCapture v2.1 is optional and V3-only. Unset leaves indexing exactly as it
 * was; set, it needs the V3 core and must not be a v1 MEVCapture address.
 */
export function mevCaptureV21Config(
  v2MevCaptureAddress: HexAddress | undefined,
  evmV3AddressConfig:
    | { coreAddress: HexAddress; mevCaptureAddress: HexAddress }
    | null
    | undefined,
): { extension: HexAddress; coreAddress: HexAddress } | null {
  const extension = loadMevCaptureV21Address(
    loadOptionalHexAddress("MEV_CAPTURE_V21_V3_ADDRESS"),
    [v2MevCaptureAddress, evmV3AddressConfig?.mevCaptureAddress],
  );
  if (!extension) return null;
  if (!evmV3AddressConfig) {
    throw new Error(
      "MEV_CAPTURE_V21_V3_ADDRESS needs the V3 contracts to be configured",
    );
  }
  logger.info("Indexing MEVCapture v2.1", { extension });
  return { extension, coreAddress: evmV3AddressConfig.coreAddress };
}

/**
 * LimitOrders and LimitOrdersManager are optional and V3-only. Unset leaves
 * filters and RPC requests untouched on chains without the book deployed.
 */
export function limitOrdersConfig(
  evmV3AddressConfig: { coreAddress: HexAddress } | null | undefined,
): {
  limitOrdersAddress?: HexAddress;
  limitOrdersManagerAddress?: HexAddress;
} {
  const limitOrdersAddress = loadOptionalHexAddress("LIMIT_ORDERS_V3_ADDRESS");
  const limitOrdersManagerAddress = loadOptionalHexAddress(
    "LIMIT_ORDERS_MANAGER_V3_ADDRESS",
  );
  if (!limitOrdersAddress && !limitOrdersManagerAddress) return {};
  if (!evmV3AddressConfig) {
    throw new Error(
      "LIMIT_ORDERS_V3_ADDRESS and LIMIT_ORDERS_MANAGER_V3_ADDRESS need the V3 contracts to be configured",
    );
  }
  logger.info("Indexing V3 LimitOrders", {
    limitOrdersAddress,
    limitOrdersManagerAddress,
  });
  return { limitOrdersAddress, limitOrdersManagerAddress };
}

function positiveInt(name: string, fallbackValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallbackValue;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got ${raw}`);
  }
  return parsed;
}

function nonNegativeInt(name: string, fallbackValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallbackValue;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${raw}`);
  }
  return parsed;
}

function suspectLogCounts(endpoints: number): number[] {
  const raw = process.env.SUSPECT_LOG_COUNT ?? "";
  const values =
    raw === "" ? ["10000"] : raw.split(",").map((value) => value.trim());
  if (values.length !== 1 && values.length !== endpoints) {
    throw new Error(
      `SUSPECT_LOG_COUNT must have one value or one per EVM_RPC_URL entry (${endpoints}), got ${values.length}`,
    );
  }
  return Array.from({ length: endpoints }, (_, i) => {
    const value = Number(values[values.length === 1 ? 0 : i]);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(
        `SUSPECT_LOG_COUNT entries must be positive integers, got ${raw}`,
      );
    }
    return value;
  });
}

function createStickyRpc(chainId: bigint): StickyRpc {
  const urls = requireEvmRpcUrls(process.env.EVM_RPC_URL);
  const caps = suspectLogCounts(urls.length);
  return new StickyRpc(
    urls.map((url, i) => ({
      label: new URL(url).origin,
      rpc: createPublicClient({
        transport: withNullBlockRetry(http(url, { retryCount: 2 }), { url }),
      }),
      suspectLogCount: caps[i]!,
    })),
    {
      chainId,
      staleHeadMs: positiveInt("RPC_STALE_HEAD_SECONDS", 120) * 1_000,
      failbackMs: positiveInt("RPC_FAILBACK_MINUTES", 15) * 60_000,
      probeIntervalMs: positiveInt("RPC_PROBE_INTERVAL_SECONDS", 30) * 1_000,
      onWarning: (message, detail) => logger.warn({ message, ...detail }),
    },
  );
}

export async function createEvmEntrypoint(
  chainId: bigint,
): Promise<NetworkEntrypoint<EvmBlock>> {
  const {
    processors,
    mevCaptureV21,
    zeroSeedLaunchPin,
    evmV3LimitOrdersConfig,
  } = createEvmIndexing();
  const limitOrdersEmitters = configuredLimitOrdersEmitters(
    evmV3LimitOrdersConfig,
  );
  const launchCatchUp = zeroSeedLaunchCatchUpGuard(
    zeroSeedLaunchPin ? [zeroSeedLaunchPin] : [],
  );
  let mevCaptureV21PoolsRegistered = false;

  const rpcUrls = requireEvmRpcUrls(process.env.EVM_RPC_URL);
  const maxLogRangeBlocks = positiveInt("GET_LOGS_RANGE_SIZE", 1_000);
  assertAlchemyLogRange(rpcUrls, maxLogRangeBlocks, "GET_LOGS_RANGE_SIZE");

  const rpc = createStickyRpc(chainId);
  await rpc.startWithin(
    BLOCK_STREAM_DEFAULTS.providerOutageBudgetMs,
    positiveInt("POLL_INTERVAL_MS", 2_000),
    positiveInt("MAX_POLL_INTERVAL_MS", 30_000),
  );

  const filters = logStreamFilters(processors);

  return {
    async prepareStartup(dao, cursor, options) {
      await catchUpLimitOrdersOnStartup({
        chainId,
        dao,
        rpc,
        cursor,
        initializedFreshCursor: options?.initializedFreshCursor,
        ...evmV3LimitOrdersConfig,
        getLogsRangeSize: maxLogRangeBlocks,
        suspectLogCount: () => rpc.current.suspectLogCount,
        startingCursorBlockNumber: nonNegativeInt(
          "STARTING_CURSOR_BLOCK_NUMBER",
          Number(cursor.orderKey),
        ),
        deployBlockOverride: process.env.LIMIT_ORDERS_DEPLOY_BLOCK,
      });
    },
    createStream(streamOptions: StreamOptions) {
      return createLogStream({
        rpc,
        filters,
        startingCursor: streamOptions.startingCursor,
        loadPreviousCursor: streamOptions.loadPreviousCursor,
        loadStoredBlocks: streamOptions.loadStoredBlocks,
        loadDiscoveredAddresses: streamOptions.loadDiscoveredAddresses,
        endpoints: rpc,
        options: {
          pollIntervalMs: positiveInt("POLL_INTERVAL_MS", 2_000),
          maxPollIntervalMs: positiveInt("MAX_POLL_INTERVAL_MS", 30_000),
          quietPollsBeforeBackoff: positiveInt(
            "QUIET_POLLS_BEFORE_BACKOFF",
            30,
          ),
          maxLogRangeBlocks,
          reorgWindowSeconds: positiveInt("REORG_WINDOW_SECONDS", 120),
          suspectLogCount: () => rpc.current.suspectLogCount,
          heartbeatIntervalMs: Number(
            streamOptions.heartbeatInterval.seconds * 1000n,
          ),
          onWarning: (message, detail) => logger.warn({ message, ...detail }),
        },
      });
    },
    getPlannedEvents(block: EvmBlock) {
      return block.logs.reduce((total, log) => total + log.filterIds.length, 0);
    },
    async processBlock({ block, blockNumber, dao }) {
      await launchCatchUp(dao, blockNumber);
      // Pools initialized before the v2.1 address was configured. Only marked
      // done once a block finds nothing left to register, so a rolled-back
      // block registers them again.
      let registeredPools: Awaited<
        ReturnType<DAO["registerIndexedMEVCaptureV21Pools"]>
      > = [];
      if (mevCaptureV21 && !mevCaptureV21PoolsRegistered) {
        registeredPools = await dao.registerIndexedMEVCaptureV21Pools(
          mevCaptureV21.extension,
          mevCaptureV21.coreAddress,
        );
        if (registeredPools.length === 0) mevCaptureV21PoolsRegistered = true;
      }
      const eventsProcessed = await processEvmBlock(
        processors,
        block,
        blockNumber,
        dao,
      );
      await advanceLimitOrdersSyncState(dao, limitOrdersEmitters, blockNumber);
      // After the block's Core and gate events are written, in the same
      // transaction. A gate failure on a no-op swap has no Core log.
      if (
        mevCaptureV21 &&
        (registeredPools.length > 0 ||
          hasLogFrom(block, [
            mevCaptureV21.coreAddress,
            mevCaptureV21.extension,
          ]))
      ) {
        await recordMevCaptureV21BlockState({
          rpc,
          dao,
          ...mevCaptureV21,
          blockNumber,
          blockHash: block.header.blockHash,
          registeredPools,
        });
      }
      return eventsProcessed;
    },
  };
}

function hasLogFrom(block: EvmBlock, addresses: HexAddress[]): boolean {
  const wanted = new Set(addresses.map((address) => BigInt(address)));
  return block.logs.some((log) => wanted.has(BigInt(log.address)));
}

/**
 * Token UI multipliers are refreshed beside indexing, once this process holds
 * the chain's lock, from the primary RPC endpoint. Not part of
 * `createEvmEntrypoint`, so scripts that build one (backfills) do not start it.
 */
function startUiMultipliers(chainId: bigint): void {
  const config = loadUiMultiplierRefresherConfig();
  if (!config) {
    logger.info({ message: "Token UI multiplier refresh is disabled" });
    return;
  }
  const [url] = requireEvmRpcUrls(process.env.EVM_RPC_URL);
  startUiMultiplierRefresher({
    chainId,
    pgConnectionString: process.env.PG_CONNECTION_STRING!,
    client: createPublicClient({ transport: http(url, { retryCount: 2 }) }),
    config,
  });
}

if (import.meta.main) {
  await runIndexer({
    networkType: "evm",
    createEntrypoint: async (chainId) => {
      const entrypoint = await createEvmEntrypoint(chainId);
      startUiMultipliers(chainId);
      return entrypoint;
    },
    parseBlockHeader: parseEvmBlockHeader,
  });
}
