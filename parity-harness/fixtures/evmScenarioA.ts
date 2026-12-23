import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  numberToHex,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
} from "viem";
import {
  CORE_ABI as CORE_ABI_V2,
  INCENTIVES_ABI as INCENTIVES_ABI_V2,
  ORDERS_ABI as ORDERS_ABI_V2,
  POSITIONS_ABI as POSITIONS_ABI_V2,
  TOKEN_WRAPPER_FACTORY_ABI as TOKEN_WRAPPER_FACTORY_ABI_V2,
  TWAMM_ABI as TWAMM_ABI_V2,
} from "../../src/evm/abis_v2";
import {
  AUCTIONS_ABI as AUCTIONS_ABI_V3,
  BOOSTED_FEES_ABI as BOOSTED_FEES_ABI_V3,
  CORE_ABI as CORE_ABI_V3,
  INCENTIVES_ABI as INCENTIVES_ABI_V3,
  ORDERS_ABI as ORDERS_ABI_V3,
  POSITIONS_ABI as POSITIONS_ABI_V3,
  TOKEN_WRAPPER_FACTORY_ABI as TOKEN_WRAPPER_FACTORY_ABI_V3,
  TWAMM_ABI as TWAMM_ABI_V3,
  VE33_ABI as VE33_ABI_V3,
} from "../../src/evm/abis_v3";
import {
  LAUNCH_TOKEN_ABI,
  ZERO_SEED_LAUNCH_ABI,
  ZERO_SEED_LAUNCH_PERIPHERY_ABI,
} from "../../src/evm/abis_zero_seed_launch";
import {
  encodeLimitOrderSetBatchLog,
  encodeLimitOrderTakeLog,
  encodePoolBalanceUpdateWord,
} from "../../src/evm/limitOrdersEvent";
import { LIMIT_ORDERS_MANAGER_ABI } from "../../src/evm/limitOrdersProcessors";
import {
  ANCHOR_GATE_FAILED_TOPIC,
  encodeMevCaptureV21Anchor,
  getAnchorCalldata,
  GET_CONFIG_CALLDATA,
  MEV_CAPTURE_V21_ABI,
  type MevCaptureV21Anchor,
  type MevCaptureV21Config,
} from "../../src/evm/mevCaptureV21";
import { toPoolConfigV2, toPoolId } from "../../src/evm/poolKey";
import {
  alignLaunchRange,
  launchPoolBounds,
} from "../../src/evm/zeroSeedLaunchProcessors";
import type { RawLog } from "../../src/evm/logStream";

// Mainnet CHAIN_ID=1 so production ZeroSeedLaunch pin activates unmodified in src/evm.ts.
export const SCENARIO_A_CHAIN_ID = 1n;
// ZeroSeedLaunch deployment block on mainnet is 26572476.
export const SCENARIO_A_START_CURSOR = 26_572_475;
export const SCENARIO_A_LIMIT_ORDERS_DEPLOY_BLOCK = 26_572_474;

export const SCENARIO_A_ADDR = {
  // V2 contracts
  mevCaptureV2: "0x1000000000000000000000000000000000000001" as Address,
  coreV2: "0x1000000000000000000000000000000000000002" as Address,
  positionsV2: "0x1000000000000000000000000000000000000003" as Address,
  oracleV2: "0x1000000000000000000000000000000000000004" as Address,
  twammV2: "0x1000000000000000000000000000000000000005" as Address,
  ordersV2: "0x1000000000000000000000000000000000000006" as Address,
  incentivesV2: "0x1000000000000000000000000000000000000007" as Address,
  tokenWrapperFactoryV2:
    "0x1000000000000000000000000000000000000008" as Address,

  // V3 contracts (CORE_V3 matches mainnet ZeroSeedLaunch pin)
  coreV3: "0x00000000000014aA86C5d3c41765bb24e11bd701" as Address,
  mevCaptureV3: "0x3000000000000000000000000000000000000001" as Address,
  mevCaptureV21V3: "0x3000000000000000000000000000000000000099" as Address,
  boostedFeesConcentratedV3:
    "0x3000000000000000000000000000000000000002" as Address,
  boostedFeesStableswapV3:
    "0x3000000000000000000000000000000000000003" as Address,
  oracleV3: "0x3000000000000000000000000000000000000004" as Address,
  twammV3: "0x3000000000000000000000000000000000000005" as Address,
  ordersV3: "0x3000000000000000000000000000000000000006" as Address,
  incentivesV3: "0x3000000000000000000000000000000000000007" as Address,
  tokenWrapperFactoryV3:
    "0x3000000000000000000000000000000000000008" as Address,
  auctionsV3: "0x3000000000000000000000000000000000000009" as Address,
  ve33V3: "0x300000000000000000000000000000000000000a" as Address,
  veTokenV3: "0x300000000000000000000000000000000000000b" as Address,
  ve33PositionsV3: "0x300000000000000000000000000000000000000c" as Address,
  positionsV3: "0x300000000000000000000000000000000000000d" as Address,
  limitOrdersV3: "0x3000000000000000000000000000000000000010" as Address,
  limitOrdersManagerV3: "0x3000000000000000000000000000000000000011" as Address,

  // Production ZeroSeedLaunch pin (evm-contracts 853b608, chainId=1)
  zeroSeedLaunch: "0x517621Ea1bf51F31826819b118fa4dfEb4D198D2" as Address,
  zeroSeedLaunchPeriphery:
    "0x52378E3Cf26554bc83bBA4fa9ADe6d70Cfa23921" as Address,
  zeroSeedLaunchCodehash:
    "0xa66e365089d80b017edeb98237831260bf9e1b7d5f3965d42be5672de6b0d70e" as Hex,

  // Tokens & actors
  nativeToken: "0x0000000000000000000000000000000000000000" as Address,
  tokenA: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address, // USDC
  tokenB: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address, // WETH
  tokenC: "0xdAC17F958D2ee523a2206206994597C13D831ec7" as Address, // USDT
  actor1: "0x2190d584e30f4a2396c1487aa784428f2068cbe8" as Address,
  actor2: "0x5615deb798bb3e4dfa0139dfa1b3d433cc23b72f" as Address,
  wrapperToken: "0x9000000000000000000000000000000000000001" as Address,
  wrapperTokenV3: "0x9000000000000000000000000000000000000002" as Address,
  zeroAddr: "0x0000000000000000000000000000000000000000" as Address,
};

export const SCENARIO_A_POSITIONS_V3_FEE_CONFIGS = `${SCENARIO_A_ADDR.positionsV3}:${(1n << 60n).toString()}:1000`;

export interface ScenarioABlock {
  number: number;
  hash: Hex;
  timestamp: number;
  baseFeePerGas: bigint;
  logs: RawLog[];
}

export interface ScenarioAFixture {
  chainId: bigint;
  startingCursor: number;
  limitOrdersDeployBlock: number;
  finalizedBlock: number;
  blocks: Map<number, ScenarioABlock>;
  ethCalls: Map<string, Hex>; // `${blockHash}:${to}:${data}` (lowercase) -> result
  env: Record<string, string>;
}

const ROOT = resolve(import.meta.dir, "../..");

function encodeV3PoolConfigConcentrated(
  fee: bigint,
  tickSpacing: number,
  extension: Address,
): Hex {
  const typeConfig = 0x80000000n | BigInt(tickSpacing & 0x7fffffff);
  return numberToHex((BigInt(extension) << 96n) | (fee << 32n) | typeConfig, {
    size: 32,
  });
}

function encodeV3PoolConfigStableswap(
  fee: bigint,
  centerTick: number,
  amplification: number,
  extension: Address,
): Hex {
  const ct24 = BigInt.asUintN(24, BigInt(Math.trunc(centerTick / 16)));
  const amp7 = BigInt(amplification & 0x7f);
  const typeConfig = (amp7 << 24n) | ct24;
  return numberToHex((BigInt(extension) << 96n) | (fee << 32n) | typeConfig, {
    size: 32,
  });
}

function encodePositionId(salt: bigint, lower: number, upper: number): Hex {
  const val =
    (BigInt.asUintN(192, salt) << 64n) |
    (BigInt.asUintN(32, BigInt(lower)) << 32n) |
    BigInt.asUintN(32, BigInt(upper));
  return numberToHex(val, { size: 32 });
}

function encodeStakeId(salt: bigint, endTime: bigint): Hex {
  return numberToHex(
    (BigInt.asUintN(192, salt) << 64n) | BigInt.asUintN(64, endTime),
    { size: 32 },
  );
}

function encodeOrderConfig({
  fee,
  isToken1,
  salt,
  startTime,
  endTime,
}: {
  fee: bigint;
  isToken1: boolean;
  salt: bigint;
  startTime: bigint;
  endTime: bigint;
}): Hex {
  const val =
    (fee << 192n) |
    ((isToken1 ? 1n : 0n) << 184n) |
    ((salt & ((1n << 56n) - 1n)) << 128n) |
    (startTime << 64n) |
    endTime;
  return numberToHex(val, { size: 32 });
}

function encodeSwapV2({
  locker,
  poolId,
  delta0,
  delta1,
  liquidityAfter,
  sqrtRatioCompact,
  tickAfter,
}: {
  locker: Address;
  poolId: Hex;
  delta0: bigint;
  delta1: bigint;
  liquidityAfter: bigint;
  sqrtRatioCompact: bigint;
  tickAfter: number;
}): Hex {
  const parts = [
    locker.toLowerCase().slice(2).padStart(40, "0"),
    poolId.toLowerCase().slice(2).padStart(64, "0"),
    BigInt.asUintN(128, delta0).toString(16).padStart(32, "0"),
    BigInt.asUintN(128, delta1).toString(16).padStart(32, "0"),
    BigInt.asUintN(128, liquidityAfter).toString(16).padStart(32, "0"),
    BigInt.asUintN(96, sqrtRatioCompact).toString(16).padStart(24, "0"),
    BigInt.asUintN(32, BigInt(tickAfter)).toString(16).padStart(8, "0"),
  ];
  return `0x${parts.join("")}`;
}

function encodeSwapV3({
  locker,
  poolId,
  delta0,
  delta1,
  liquidityAfter,
  sqrtRatioCompact,
  tickAfter,
}: {
  locker: Address;
  poolId: Hex;
  delta0: bigint;
  delta1: bigint;
  liquidityAfter: bigint;
  sqrtRatioCompact: bigint;
  tickAfter: number;
}): Hex {
  const balanceUpdate = encodePoolBalanceUpdateWord(delta0, delta1);
  const stateAfter =
    (BigInt.asUintN(96, sqrtRatioCompact) << 160n) |
    (BigInt.asUintN(32, BigInt(tickAfter)) << 128n) |
    BigInt.asUintN(128, liquidityAfter);
  return `0x${locker.toLowerCase().slice(2).padStart(40, "0")}${poolId
    .toLowerCase()
    .slice(2)
    .padStart(64, "0")}${balanceUpdate
    .toString(16)
    .padStart(64, "0")}${stateAfter.toString(16).padStart(64, "0")}` as Hex;
}

function encodeOracleLog(
  token: Address,
  timestamp: bigint,
  secondsPerLiquidityCumulative: bigint,
  tickCumulative: bigint,
): Hex {
  const snapshot =
    (BigInt.asUintN(64, tickCumulative) << 192n) |
    (BigInt.asUintN(160, secondsPerLiquidityCumulative) << 32n) |
    BigInt.asUintN(32, timestamp);
  return `0x${token.toLowerCase().slice(2).padStart(40, "0")}${snapshot
    .toString(16)
    .padStart(64, "0")}` as Hex;
}

function encodeTwammExecuted(
  poolId: Hex,
  saleRateToken0: bigint,
  saleRateToken1: bigint,
): Hex {
  return `0x${poolId.toLowerCase().slice(2).padStart(64, "0")}${BigInt.asUintN(
    112,
    saleRateToken0,
  )
    .toString(16)
    .padStart(28, "0")}${BigInt.asUintN(112, saleRateToken1)
    .toString(16)
    .padStart(28, "0")}` as Hex;
}

function encodeAbiEvent(
  abi: Abi,
  eventName: string,
  args: Record<string, unknown>,
): { topics: Hex[]; data: Hex } {
  const ev = abi.find(
    (item): item is AbiEvent =>
      item.type === "event" && item.name === eventName,
  );
  if (!ev) throw new Error(`Event ${eventName} not found in ABI`);
  const topics = encodeEventTopics({
    abi: [ev],
    eventName,
    args,
  }) as Hex[];
  const nonIndexed = ev.inputs.filter((input) => !input.indexed);
  const data =
    nonIndexed.length === 0
      ? ("0x" as Hex)
      : encodeAbiParameters(
          nonIndexed,
          nonIndexed.map((input) => args[input.name!]),
        );
  return { topics, data };
}

function packSoladyOne(str: string): Hex {
  const bytes = Buffer.from(str, "utf8");
  if (bytes.length < 1 || bytes.length > 31) {
    throw new Error(`packSoladyOne length out of range: ${bytes.length}`);
  }
  const out = Buffer.alloc(32, 0);
  out[0] = bytes.length;
  bytes.copy(out, 1);
  return `0x${out.toString("hex")}`;
}

function blockHashFor(num: number): Hex {
  return numberToHex(0xaa000000n + BigInt(num), { size: 32 });
}

export function buildScenarioAFixture(): ScenarioAFixture {
  const blocks = new Map<number, ScenarioABlock>();
  const ethCalls = new Map<string, Hex>();

  const baseTs = 1_795_000_000;
  const addBlock = (num: number, offsetSec: number): ScenarioABlock => {
    const b: ScenarioABlock = {
      number: num,
      hash: blockHashFor(num),
      timestamp: baseTs + offsetSec,
      baseFeePerGas: 12_000_000_000n,
      logs: [],
    };
    blocks.set(num, b);
    return b;
  };

  let txCounter = 0;
  const pushTx = (
    block: ScenarioABlock,
    entries: { address: Address; topics: Hex[]; data: Hex }[],
  ) => {
    const txIndex =
      block.logs.length === 0
        ? 0
        : block.logs.at(-1)
          ? parseInt(block.logs.at(-1)!.transactionIndex, 16) + 1
          : 0;
    const txHash = numberToHex(0x100000n + BigInt(++txCounter), { size: 32 });
    for (const entry of entries) {
      const logIndex = block.logs.length;
      block.logs.push({
        address: entry.address,
        topics: entry.topics,
        data: entry.data,
        blockHash: block.hash,
        blockNumber: numberToHex(BigInt(block.number)),
        blockTimestamp: numberToHex(BigInt(block.timestamp)),
        transactionHash: txHash,
        transactionIndex: numberToHex(BigInt(txIndex)),
        logIndex: numberToHex(BigInt(logIndex)),
      });
    }
  };

  // Fixed realistic sqrtRatio compact (float representation: ~1.0)
  const sqrtRatioCompact = 0x400000000000000000000000n >> 2n; // 0x100000000000000000000000n

  // Read anchor test vector from repo's frozen MEVCapture v2.1 fixture
  const mevVectors = JSON.parse(
    readFileSync(
      resolve(ROOT, "tests/data/mevcapture-v21/anchorUpdates.json"),
      "utf8",
    ),
  ) as {
    config: Record<string, string>;
    anchorUpdates: {
      expected: {
        lastUpdateTime: string;
        lRefTime: string;
        lastPosTime: string;
        lRefBits: string;
        snapBits: string;
        lRefRaiseTime: string;
        anchorX16: string;
      };
    }[];
  };

  const mevConfig: MevCaptureV21Config = {
    halfLife: Number(mevVectors.config.halfLife),
    slopeK: Number(mevVectors.config.slopeK),
    segmentExp: Number(mevVectors.config.segmentExp),
    segmentWidthMultiplier: 2 ** Number(mevVectors.config.segmentExp),
    jLin: Number(mevVectors.config.jLin),
    maxFee: BigInt(mevVectors.config.maxFee),
    clampTicks: Number(mevVectors.config.clampTicks),
    mGate: Number(mevVectors.config.mGate),
  };
  const anchorSample = mevVectors.anchorUpdates[2].expected;
  const mevAnchorBlock2: MevCaptureV21Anchor = {
    lastUpdateTime: Number(anchorSample.lastUpdateTime),
    lRefTime: Number(anchorSample.lRefTime),
    lastPosTime: Number(anchorSample.lastPosTime),
    lRefBits: Number(anchorSample.lRefBits),
    snapBits: Number(anchorSample.snapBits),
    lRefRaiseTime: Number(anchorSample.lRefRaiseTime),
    anchorX16: BigInt(anchorSample.anchorX16),
  };
  const mevAnchorBlock3: MevCaptureV21Anchor = {
    ...mevAnchorBlock2,
    lastUpdateTime: mevAnchorBlock2.lastUpdateTime + 12,
    anchorX16: mevAnchorBlock2.anchorX16 + 65536n,
  };

  const registerMevEthCalls = (
    blockHash: Hex,
    poolId: Hex,
    anchor: MevCaptureV21Anchor,
  ) => {
    const ext = SCENARIO_A_ADDR.mevCaptureV21V3.toLowerCase();
    const bh = blockHash.toLowerCase();
    const cfgEncoded = encodeFunctionResult({
      abi: MEV_CAPTURE_V21_ABI,
      functionName: "getConfig",
      result: mevConfig,
    });
    ethCalls.set(
      `${bh}:${ext}:${GET_CONFIG_CALLDATA.toLowerCase()}`,
      cfgEncoded,
    );
    ethCalls.set(
      `${bh}:${ext}:${getAnchorCalldata(poolId).toLowerCase()}`,
      encodeMevCaptureV21Anchor(anchor),
    );
  };

  // --- Catch-up block 26572474 (before STARTING_CURSOR_BLOCK_NUMBER=26572475) ---
  // Tests LimitOrders startup catch-up scanning historical LimitOrders & Manager logs!
  const bCatchup = addBlock(SCENARIO_A_LIMIT_ORDERS_DEPLOY_BLOCK, 0);
  pushTx(bCatchup, [
    {
      address: SCENARIO_A_ADDR.limitOrdersV3,
      topics: [],
      data: encodeLimitOrderSetBatchLog({
        owner: SCENARIO_A_ADDR.actor1,
        token0: SCENARIO_A_ADDR.tokenA,
        token1: SCENARIO_A_ADDR.tokenB,
        operations: [
          {
            salt: 77n,
            isToken1: false,
            level: -120,
            size: 500_000n,
            placed: true,
            previousLevel: 0,
            removed: 0n,
            filled: 0n,
          },
        ],
        delta0: 500_000n,
        delta1: 0n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.limitOrdersManagerV3,
      ...encodeAbiEvent(LIMIT_ORDERS_MANAGER_ABI, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor1,
        id: 77n,
      }),
    },
  ]);

  // Empty boundary block 26572475 (the starting cursor block)
  addBlock(SCENARIO_A_START_CURSOR, 12);

  // --- Block 26572476: V2 full suite + V3 pool initializations & ZeroSeedLaunch ---
  const b1 = addBlock(SCENARIO_A_START_CURSOR + 1, 24);

  // V2 Pool configs & IDs
  const v2ConcentratedKey = {
    token0: SCENARIO_A_ADDR.tokenA,
    token1: SCENARIO_A_ADDR.tokenB,
    config: toPoolConfigV2({
      fee: 1000n,
      tickSpacing: 60,
      extension: SCENARIO_A_ADDR.zeroAddr,
    }),
  };
  const v2ConcentratedPoolId = toPoolId(v2ConcentratedKey);

  const v2StableswapKey = {
    token0: SCENARIO_A_ADDR.tokenA,
    token1: SCENARIO_A_ADDR.tokenC,
    config: toPoolConfigV2({
      fee: 500n,
      tickSpacing: 0, // legacy stableswap
      extension: SCENARIO_A_ADDR.mevCaptureV2,
    }),
  };
  const v2StableswapPoolId = toPoolId(v2StableswapKey);

  const v2TwammKey = {
    token0: SCENARIO_A_ADDR.tokenA,
    token1: SCENARIO_A_ADDR.tokenB,
    config: toPoolConfigV2({
      fee: 3000n,
      tickSpacing: 0,
      extension: SCENARIO_A_ADDR.twammV2,
    }),
  };
  const v2TwammPoolId = toPoolId(v2TwammKey);

  const v2OracleKey = {
    token0: SCENARIO_A_ADDR.zeroAddr,
    token1: SCENARIO_A_ADDR.tokenA,
    config: toPoolConfigV2({
      fee: 0n,
      tickSpacing: 0,
      extension: SCENARIO_A_ADDR.oracleV2,
    }),
  };
  const v2OraclePoolId = toPoolId(v2OracleKey);

  // V2 Core, Positions, Oracle, TWAMM, Orders, Incentives, TokenWrapperFactory
  pushTx(b1, [
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "PoolInitialized", {
        poolId: v2OraclePoolId,
        poolKey: v2OracleKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "ExtensionRegistered", {
        extension: SCENARIO_A_ADDR.mevCaptureV2,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "PoolInitialized", {
        poolId: v2ConcentratedPoolId,
        poolKey: v2ConcentratedKey,
        tick: 120,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "PoolInitialized", {
        poolId: v2StableswapPoolId,
        poolKey: v2StableswapKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "PoolInitialized", {
        poolId: v2TwammPoolId,
        poolKey: v2TwammKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "PositionUpdated", {
        locker: SCENARIO_A_ADDR.positionsV2,
        poolId: v2ConcentratedPoolId,
        params: {
          salt: numberToHex(1n, { size: 32 }),
          bounds: { lower: -600, upper: 600 },
          liquidityDelta: 1_000_000n,
        },
        delta0: 50_000n,
        delta1: 25_000n,
      }),
    },
    // Negative liquidityDelta on non-zero fee V2 pool emits synthetic protocol_fees_paid
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "PositionUpdated", {
        locker: SCENARIO_A_ADDR.positionsV2,
        poolId: v2ConcentratedPoolId,
        params: {
          salt: numberToHex(1n, { size: 32 }),
          bounds: { lower: -600, upper: 600 },
          liquidityDelta: -100_000n,
        },
        delta0: -5_000n,
        delta1: -2_500n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      topics: [],
      data: encodeSwapV2({
        locker: SCENARIO_A_ADDR.actor1,
        poolId: v2ConcentratedPoolId,
        delta0: 10_000n,
        delta1: -4_950n,
        liquidityAfter: 1_000_000n,
        sqrtRatioCompact,
        tickAfter: 118,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "FeesAccumulated", {
        poolId: v2ConcentratedPoolId,
        amount0: 120n,
        amount1: 60n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "PositionFeesCollected", {
        poolId: v2ConcentratedPoolId,
        positionKey: {
          salt: numberToHex(1n, { size: 32 }),
          owner: SCENARIO_A_ADDR.positionsV2,
          bounds: { lower: -600, upper: 600 },
        },
        amount0: 90n,
        amount1: 45n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV2,
      ...encodeAbiEvent(CORE_ABI_V2, "ProtocolFeesWithdrawn", {
        recipient: SCENARIO_A_ADDR.actor2,
        token: SCENARIO_A_ADDR.tokenA,
        amount: 25n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.positionsV2,
      ...encodeAbiEvent(POSITIONS_ABI_V2, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor1,
        id: 1n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.oracleV2,
      topics: [],
      data: encodeOracleLog(
        SCENARIO_A_ADDR.tokenA,
        BigInt(b1.timestamp),
        123_456_789n,
        -98_765n,
      ),
    },
    {
      address: SCENARIO_A_ADDR.twammV2,
      ...encodeAbiEvent(TWAMM_ABI_V2, "OrderUpdated", {
        owner: SCENARIO_A_ADDR.actor1,
        salt: numberToHex(10n, { size: 32 }),
        orderKey: {
          sellToken: SCENARIO_A_ADDR.tokenA,
          buyToken: SCENARIO_A_ADDR.tokenB,
          fee: 3000n,
          startTime: BigInt(b1.timestamp),
          endTime: BigInt(b1.timestamp + 3600),
        },
        saleRateDelta: 1_000_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.twammV2,
      topics: [],
      data: encodeTwammExecuted(v2TwammPoolId, 1_000_000n, 0n),
    },
    {
      address: SCENARIO_A_ADDR.twammV2,
      ...encodeAbiEvent(TWAMM_ABI_V2, "OrderProceedsWithdrawn", {
        owner: SCENARIO_A_ADDR.actor1,
        salt: numberToHex(10n, { size: 32 }),
        orderKey: {
          sellToken: SCENARIO_A_ADDR.tokenA,
          buyToken: SCENARIO_A_ADDR.tokenB,
          fee: 3000n,
          startTime: BigInt(b1.timestamp),
          endTime: BigInt(b1.timestamp + 3600),
        },
        amount: 555n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ordersV2,
      ...encodeAbiEvent(ORDERS_ABI_V2, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor1,
        id: 10n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.incentivesV2,
      ...encodeAbiEvent(INCENTIVES_ABI_V2, "Funded", {
        key: {
          owner: SCENARIO_A_ADDR.actor1,
          token: SCENARIO_A_ADDR.tokenA,
          root: numberToHex(0xabc1n, { size: 32 }),
        },
        amountNext: 100_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.incentivesV2,
      ...encodeAbiEvent(INCENTIVES_ABI_V2, "Refunded", {
        key: {
          owner: SCENARIO_A_ADDR.actor1,
          token: SCENARIO_A_ADDR.tokenA,
          root: numberToHex(0xabc1n, { size: 32 }),
        },
        refundAmount: 10_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.tokenWrapperFactoryV2,
      ...encodeAbiEvent(TOKEN_WRAPPER_FACTORY_ABI_V2, "TokenWrapperDeployed", {
        underlyingToken: SCENARIO_A_ADDR.tokenA,
        unlockTime: BigInt(b1.timestamp + 86400),
        tokenWrapper: SCENARIO_A_ADDR.wrapperToken,
      }),
    },
  ]);

  // --- Block 26572477: V3 Core, Positions (with protocol fees), BoostedFees, TWAMM, Orders, Auctions, Ve33, LimitOrders, MEVCapture v2.1 ---
  const b2 = addBlock(SCENARIO_A_START_CURSOR + 2, 36);

  const v3ConcentratedKey = {
    token0: SCENARIO_A_ADDR.tokenA,
    token1: SCENARIO_A_ADDR.tokenB,
    config: encodeV3PoolConfigConcentrated(
      1n << 52n,
      60,
      SCENARIO_A_ADDR.mevCaptureV21V3,
    ),
  };
  const v3ConcentratedPoolId = toPoolId(v3ConcentratedKey);

  const v3StableswapKey = {
    token0: SCENARIO_A_ADDR.tokenA,
    token1: SCENARIO_A_ADDR.tokenC,
    config: encodeV3PoolConfigStableswap(
      1n << 50n,
      0,
      10,
      SCENARIO_A_ADDR.mevCaptureV3,
    ),
  };
  const v3StableswapPoolId = toPoolId(v3StableswapKey);

  const v3TwammKey = {
    token0: SCENARIO_A_ADDR.tokenA,
    token1: SCENARIO_A_ADDR.tokenB,
    config: toPoolConfigV2({
      fee: 1000n,
      tickSpacing: 0,
      extension: SCENARIO_A_ADDR.twammV3,
    }),
  };
  const v3TwammPoolId = toPoolId(v3TwammKey);

  const v3PositionId = encodePositionId(5n, -600, 600);
  const v3StakeId = encodeStakeId(9n, BigInt(b2.timestamp + 86400 * 30));
  const v3OrderConfig = encodeOrderConfig({
    fee: 1000n,
    isToken1: true,
    salt: 42n,
    startTime: BigInt(b2.timestamp),
    endTime: BigInt(b2.timestamp + 7200),
  });

  registerMevEthCalls(b2.hash, v3ConcentratedPoolId, mevAnchorBlock2);

  const v3OracleKey = {
    token0: SCENARIO_A_ADDR.zeroAddr,
    token1: SCENARIO_A_ADDR.tokenB,
    config: encodeV3PoolConfigStableswap(0n, 0, 10, SCENARIO_A_ADDR.oracleV3),
  };
  const v3OraclePoolId = toPoolId(v3OracleKey);

  pushTx(b2, [
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PoolInitialized", {
        poolId: v3OraclePoolId,
        poolKey: v3OracleKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "ExtensionRegistered", {
        extension: SCENARIO_A_ADDR.mevCaptureV21V3,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PoolInitialized", {
        poolId: v3ConcentratedPoolId,
        poolKey: v3ConcentratedKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PoolInitialized", {
        poolId: v3StableswapPoolId,
        poolKey: v3StableswapKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PoolInitialized", {
        poolId: v3TwammPoolId,
        poolKey: v3TwammKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    // Position deposit
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PositionUpdated", {
        locker: SCENARIO_A_ADDR.positionsV3,
        poolId: v3ConcentratedPoolId,
        positionId: v3PositionId,
        liquidityDelta: 2_000_000n,
        balanceUpdate: numberToHex(
          encodePoolBalanceUpdateWord(100_000n, 50_000n),
          { size: 32 },
        ),
        stateAfter: numberToHex((sqrtRatioCompact << 160n) | 2_000_000n, {
          size: 32,
        }),
      }),
    },
    // Partial withdrawal triggering withdrawalProtocolFeeDivisor withholding!
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PositionUpdated", {
        locker: SCENARIO_A_ADDR.positionsV3,
        poolId: v3ConcentratedPoolId,
        positionId: v3PositionId,
        liquidityDelta: -200_000n,
        balanceUpdate: numberToHex(
          encodePoolBalanceUpdateWord(-10_000n, -5_000n),
          { size: 32 },
        ),
        stateAfter: numberToHex((sqrtRatioCompact << 160n) | 1_800_000n, {
          size: 32,
        }),
      }),
    },
    // V3 packed swap + MEVCapture v2.1 surcharge FeesAccumulated
    // (locker must be mevCaptureV21V3 so surcharge attribution links them)
    {
      address: SCENARIO_A_ADDR.coreV3,
      topics: [],
      data: encodeSwapV3({
        locker: SCENARIO_A_ADDR.mevCaptureV21V3,
        poolId: v3ConcentratedPoolId,
        delta0: 20_000n,
        delta1: -9_900n,
        liquidityAfter: 1_800_000n,
        sqrtRatioCompact,
        tickAfter: 24,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "FeesAccumulated", {
        poolId: v3ConcentratedPoolId,
        amount0: 320n,
        amount1: 160n,
      }),
    },
    // MEVCapture v2.1 AnchorGateFailed
    {
      address: SCENARIO_A_ADDR.mevCaptureV21V3,
      topics: [ANCHOR_GATE_FAILED_TOPIC, v3ConcentratedPoolId],
      data: encodeAbiParameters(
        [{ type: "uint8" }, { type: "uint8" }],
        [1, 63],
      ),
    },
    // PositionFeesCollected triggering swapProtocolFee withholding!
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PositionFeesCollected", {
        locker: SCENARIO_A_ADDR.positionsV3,
        poolId: v3ConcentratedPoolId,
        positionId: v3PositionId,
        amount0: 160n,
        amount1: 80n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.positionsV3,
      ...encodeAbiEvent(POSITIONS_ABI_V3, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor1,
        id: 5n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.oracleV3,
      topics: [],
      data: encodeOracleLog(
        SCENARIO_A_ADDR.tokenB,
        BigInt(b2.timestamp),
        222_333_444n,
        55_555n,
      ),
    },
    {
      address: SCENARIO_A_ADDR.incentivesV3,
      ...encodeAbiEvent(INCENTIVES_ABI_V3, "Funded", {
        key: {
          owner: SCENARIO_A_ADDR.actor1,
          token: SCENARIO_A_ADDR.tokenB,
          root: numberToHex(0xabc2n, { size: 32 }),
        },
        amountNext: 200_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.tokenWrapperFactoryV3,
      ...encodeAbiEvent(TOKEN_WRAPPER_FACTORY_ABI_V3, "TokenWrapperDeployed", {
        underlyingToken: SCENARIO_A_ADDR.tokenB,
        unlockTime: BigInt(b2.timestamp + 86400),
        tokenWrapper: SCENARIO_A_ADDR.wrapperTokenV3,
      }),
    },
    // BoostedFees concentrated & stableswap
    {
      address: SCENARIO_A_ADDR.boostedFeesConcentratedV3,
      topics: [],
      data: encodeTwammExecuted(v3ConcentratedPoolId, 50_000n, 25_000n),
    },
    {
      address: SCENARIO_A_ADDR.boostedFeesConcentratedV3,
      ...encodeAbiEvent(BOOSTED_FEES_ABI_V3, "PoolBoosted", {
        poolId: v3ConcentratedPoolId,
        startTime: BigInt(b2.timestamp),
        endTime: BigInt(b2.timestamp + 3600),
        rate0: 100n,
        rate1: 200n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.boostedFeesStableswapV3,
      topics: [],
      data: encodeTwammExecuted(v3StableswapPoolId, 10_000n, 5_000n),
    },
    // V3 TWAMM & Orders
    {
      address: SCENARIO_A_ADDR.twammV3,
      ...encodeAbiEvent(TWAMM_ABI_V3, "OrderUpdated", {
        owner: SCENARIO_A_ADDR.actor2,
        salt: numberToHex(42n, { size: 32 }),
        orderKey: {
          token0: SCENARIO_A_ADDR.tokenA,
          token1: SCENARIO_A_ADDR.tokenB,
          config: v3OrderConfig,
        },
        saleRateDelta: 750_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.twammV3,
      topics: [],
      data: encodeTwammExecuted(v3TwammPoolId, 0n, 750_000n),
    },
    {
      address: SCENARIO_A_ADDR.twammV3,
      ...encodeAbiEvent(TWAMM_ABI_V3, "OrderProceedsWithdrawn", {
        owner: SCENARIO_A_ADDR.actor2,
        salt: numberToHex(42n, { size: 32 }),
        orderKey: {
          token0: SCENARIO_A_ADDR.tokenA,
          token1: SCENARIO_A_ADDR.tokenB,
          config: v3OrderConfig,
        },
        amount: 333n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ordersV3,
      ...encodeAbiEvent(ORDERS_ABI_V3, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor2,
        id: 42n,
      }),
    },
    // Auctions
    {
      address: SCENARIO_A_ADDR.auctionsV3,
      ...encodeAbiEvent(AUCTIONS_ABI_V3, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor1,
        id: 7n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.auctionsV3,
      ...encodeAbiEvent(AUCTIONS_ABI_V3, "AuctionCompleted", {
        tokenId: 7n,
        auctionKey: {
          token0: SCENARIO_A_ADDR.tokenA,
          token1: SCENARIO_A_ADDR.tokenB,
          config: v3OrderConfig,
        },
        creatorAmount: 12_345n,
        boostAmount: 2_345n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.auctionsV3,
      ...encodeAbiEvent(AUCTIONS_ABI_V3, "AuctionFundsAdded", {
        tokenId: 7n,
        auctionKey: {
          token0: SCENARIO_A_ADDR.tokenA,
          token1: SCENARIO_A_ADDR.tokenB,
          config: v3OrderConfig,
        },
        saleRate: 99_999n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.auctionsV3,
      ...encodeAbiEvent(AUCTIONS_ABI_V3, "BoostStarted", {
        auctionKey: {
          token0: SCENARIO_A_ADDR.tokenA,
          token1: SCENARIO_A_ADDR.tokenB,
          config: v3OrderConfig,
        },
        boostRate: 1_000n,
        boostEndTime: BigInt(b2.timestamp + 3600),
      }),
    },
    {
      address: SCENARIO_A_ADDR.auctionsV3,
      ...encodeAbiEvent(AUCTIONS_ABI_V3, "CreatorProceedsCollected", {
        tokenId: 7n,
        auctionKey: {
          token0: SCENARIO_A_ADDR.tokenA,
          token1: SCENARIO_A_ADDR.tokenB,
          config: v3OrderConfig,
        },
        recipient: SCENARIO_A_ADDR.actor1,
        amount: 4_567n,
      }),
    },
    // Ve33
    {
      address: SCENARIO_A_ADDR.ve33V3,
      ...encodeAbiEvent(VE33_ABI_V3, "StakeChanged", {
        owner: SCENARIO_A_ADDR.actor1,
        stakeId: v3StakeId,
        delta: 1_000_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ve33V3,
      ...encodeAbiEvent(VE33_ABI_V3, "VoteWeightApplied", {
        poolId: v3ConcentratedPoolId,
        owner: SCENARIO_A_ADDR.actor1,
        stakeId: v3StakeId,
        weight: 500_000n,
        votedSwapFee: 1000n,
        swapFee: 1000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ve33V3,
      ...encodeAbiEvent(VE33_ABI_V3, "PoolFeesAccounted", {
        poolId: v3ConcentratedPoolId,
        amount0: 100n,
        amount1: 50n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ve33V3,
      ...encodeAbiEvent(VE33_ABI_V3, "PoolFeesClaimed", {
        poolId: v3ConcentratedPoolId,
        owner: SCENARIO_A_ADDR.actor1,
        stakeId: v3StakeId,
        amount0: 40n,
        amount1: 20n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ve33V3,
      ...encodeAbiEvent(VE33_ABI_V3, "EmissionsScheduled", {
        funder: SCENARIO_A_ADDR.actor2,
        startTime: BigInt(b2.timestamp),
        endTime: BigInt(b2.timestamp + 86400 * 7),
        rewardRate: 1_000n,
        amount: 604_800_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ve33V3,
      ...encodeAbiEvent(VE33_ABI_V3, "PoolEmissionsAccrued", {
        poolId: v3ConcentratedPoolId,
        amount: 50_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ve33V3,
      ...encodeAbiEvent(VE33_ABI_V3, "RewardsClaimed", {
        poolId: v3ConcentratedPoolId,
        owner: SCENARIO_A_ADDR.actor1,
        positionId: v3PositionId,
        amount: 25_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.veTokenV3,
      ...encodeAbiEvent(POSITIONS_ABI_V3, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor1,
        id: 9n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.ve33PositionsV3,
      ...encodeAbiEvent(POSITIONS_ABI_V3, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.actor1,
        id: 5n,
      }),
    },
    // Live LimitOrders SetBatch + Exact-In Take + Exact-Out (amount < 0) Take
    {
      address: SCENARIO_A_ADDR.limitOrdersV3,
      topics: [],
      data: encodeLimitOrderTakeLog({
        token0: SCENARIO_A_ADDR.tokenA,
        token1: SCENARIO_A_ADDR.tokenB,
        amount: 100_000n,
        consumeAll: false,
        isToken1: true,
        startLevel: -120,
        limitLevel: -120,
        delta0: -90_000n,
        delta1: 100_000n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.limitOrdersV3,
      topics: [],
      data: encodeLimitOrderTakeLog({
        token0: SCENARIO_A_ADDR.tokenA,
        token1: SCENARIO_A_ADDR.tokenB,
        amount: -50_000n,
        consumeAll: false,
        isToken1: false,
        startLevel: -120,
        limitLevel: -120,
        delta0: -50_000n,
        delta1: 55_000n,
      }),
    },
  ]);

  // --- Block 26572478: ZeroSeedLaunch (frozen 853b608 values re-pinned to mainnet ZERO_SEED_LAUNCH) ---
  const b3 = addBlock(SCENARIO_A_START_CURSOR + 3, 48);
  registerMevEthCalls(b3.hash, v3ConcentratedPoolId, mevAnchorBlock3);

  const launchToken = "0x838047Be0779C59E69610451cCf3Fd71F5fB4A53" as Address;
  const quoteToken = SCENARIO_A_ADDR.nativeToken;
  const askTick = -13_798_330;
  const upperTick = -9_210_880;
  const {
    tickSpacing: zslSpacing,
    alignedAskTick,
    alignedUpperTick,
  } = alignLaunchRange(askTick, upperTick);
  const tokenIs1 = BigInt(launchToken) > BigInt(quoteToken);
  const [zslLower, zslUpper] = launchPoolBounds(
    tokenIs1,
    alignedAskTick,
    alignedUpperTick,
  );
  const zslPoolKey = {
    token0: tokenIs1 ? quoteToken : launchToken,
    token1: tokenIs1 ? launchToken : quoteToken,
    config: encodeV3PoolConfigConcentrated(
      0n,
      zslSpacing,
      SCENARIO_A_ADDR.zeroSeedLaunch,
    ),
  };
  const zslPoolId = toPoolId(zslPoolKey);
  const zslPositionId = encodePositionId(0n, zslLower, zslUpper);
  const zslSupply = 10n ** 27n;
  const zslSink = 441n;
  const zslInstalled = zslSupply - zslSink;
  const zslLiquidity =
    0x00000000000000000000000000000000000000000000ed8d74db520e3e09750fn;
  const zslFee = 0x0a65f6d53eb058c019dfn;

  // Creation tx (Core init + Core position + mints + LaunchCreated + periphery owner)
  pushTx(b3, [
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PoolInitialized", {
        poolId: zslPoolId,
        poolKey: zslPoolKey,
        tick: 0,
        sqrtRatio: sqrtRatioCompact,
      }),
    },
    {
      address: SCENARIO_A_ADDR.coreV3,
      ...encodeAbiEvent(CORE_ABI_V3, "PositionUpdated", {
        locker: SCENARIO_A_ADDR.zeroSeedLaunch,
        poolId: zslPoolId,
        positionId: zslPositionId,
        liquidityDelta: zslLiquidity,
        balanceUpdate: numberToHex(
          encodePoolBalanceUpdateWord(0n, zslInstalled),
          {
            size: 32,
          },
        ),
        stateAfter: numberToHex((sqrtRatioCompact << 160n) | zslLiquidity, {
          size: 32,
        }),
      }),
    },
    {
      address: launchToken,
      ...encodeAbiEvent(LAUNCH_TOKEN_ABI, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.coreV3,
        amount: zslInstalled,
      }),
    },
    {
      address: launchToken,
      ...encodeAbiEvent(LAUNCH_TOKEN_ABI, "Transfer", {
        from: SCENARIO_A_ADDR.zeroAddr,
        to: SCENARIO_A_ADDR.zeroAddr,
        amount: zslSink,
      }),
    },
    {
      address: SCENARIO_A_ADDR.zeroSeedLaunch,
      ...encodeAbiEvent(ZERO_SEED_LAUNCH_ABI, "LaunchCreated", {
        poolId: zslPoolId,
        token: launchToken,
        controller: SCENARIO_A_ADDR.zeroSeedLaunchPeriphery,
        poolKey: zslPoolKey,
        name: packSoladyOne("Zero Seed"),
        symbol: packSoladyOne("ZERO"),
        parameters: {
          quoteToken,
          name: packSoladyOne("Zero Seed"),
          symbol: packSoladyOne("ZERO"),
          supply: zslSupply,
          tradingStart: 0n,
          askTick,
          upperTick,
          decayRateX32: 68_913_100_933n,
          initialFee: 0x0cccccccccccccccn,
          finalFee: 0x00c49ba5e353f7cen,
          salt: "0xabfb2c1d8ee75c05313d7d3a63c0bb9e04715890c7020bc8528b61929317e982",
        },
        positionId: zslPositionId,
        liquidity: zslLiquidity,
        logoUrl: "https://example.invalid/logo.svg",
      }),
    },
    {
      address: SCENARIO_A_ADDR.zeroSeedLaunchPeriphery,
      ...encodeAbiEvent(ZERO_SEED_LAUNCH_PERIPHERY_ABI, "LaunchOwnerChanged", {
        poolId: zslPoolId,
        previousOwner: SCENARIO_A_ADDR.zeroAddr,
        newOwner: SCENARIO_A_ADDR.actor1,
      }),
    },
  ]);

  // Swap, approval, claim, owner change tx
  pushTx(b3, [
    {
      address: launchToken,
      ...encodeAbiEvent(LAUNCH_TOKEN_ABI, "Approval", {
        owner: SCENARIO_A_ADDR.actor1,
        spender: SCENARIO_A_ADDR.actor2,
        amount: (1n << 256n) - 1n,
      }),
    },
    {
      address: SCENARIO_A_ADDR.zeroSeedLaunch,
      ...encodeAbiEvent(ZERO_SEED_LAUNCH_ABI, "LaunchSwapped", {
        poolId: zslPoolId,
        locker: SCENARIO_A_ADDR.actor2,
        delta0: 10n ** 18n,
        delta1: -(10n ** 22n),
        feeRate: 0x0cccccccccccccccn,
        feeAmount: zslFee,
        feeIsToken1: true,
      }),
    },
    {
      address: SCENARIO_A_ADDR.zeroSeedLaunch,
      ...encodeAbiEvent(ZERO_SEED_LAUNCH_ABI, "CreatorFeesClaimed", {
        poolId: zslPoolId,
        controller: SCENARIO_A_ADDR.zeroSeedLaunchPeriphery,
        amount0: 0n,
        amount1: zslFee,
      }),
    },
    {
      address: SCENARIO_A_ADDR.zeroSeedLaunchPeriphery,
      ...encodeAbiEvent(ZERO_SEED_LAUNCH_PERIPHERY_ABI, "LaunchFeesClaimed", {
        poolId: zslPoolId,
        owner: SCENARIO_A_ADDR.actor1,
        recipient: SCENARIO_A_ADDR.actor1,
        amount0: 0n,
        amount1: zslFee,
      }),
    },
    {
      address: SCENARIO_A_ADDR.zeroSeedLaunchPeriphery,
      ...encodeAbiEvent(ZERO_SEED_LAUNCH_PERIPHERY_ABI, "LaunchOwnerChanged", {
        poolId: zslPoolId,
        previousOwner: SCENARIO_A_ADDR.actor1,
        newOwner: "0x000000000000000000000000000000000000bEEF",
      }),
    },
  ]);

  const env: Record<string, string> = {
    NETWORK: "parity-a",
    CHAIN_ID: String(SCENARIO_A_CHAIN_ID),
    STARTING_CURSOR_BLOCK_NUMBER: String(SCENARIO_A_START_CURSOR),
    LIMIT_ORDERS_DEPLOY_BLOCK: String(SCENARIO_A_LIMIT_ORDERS_DEPLOY_BLOCK),
    // V2
    MEV_CAPTURE_ADDRESS: SCENARIO_A_ADDR.mevCaptureV2,
    CORE_ADDRESS: SCENARIO_A_ADDR.coreV2,
    POSITIONS_ADDRESS: SCENARIO_A_ADDR.positionsV2,
    ORACLE_ADDRESS: SCENARIO_A_ADDR.oracleV2,
    TWAMM_ADDRESS: SCENARIO_A_ADDR.twammV2,
    ORDERS_ADDRESS: SCENARIO_A_ADDR.ordersV2,
    INCENTIVES_ADDRESS: SCENARIO_A_ADDR.incentivesV2,
    TOKEN_WRAPPER_FACTORY_ADDRESS: SCENARIO_A_ADDR.tokenWrapperFactoryV2,
    // V3
    MEV_CAPTURE_V3_ADDRESS: SCENARIO_A_ADDR.mevCaptureV3,
    MEV_CAPTURE_V21_V3_ADDRESS: SCENARIO_A_ADDR.mevCaptureV21V3,
    BOOSTED_FEES_CONCENTRATED_V3_ADDRESS:
      SCENARIO_A_ADDR.boostedFeesConcentratedV3,
    BOOSTED_FEES_STABLESWAP_V3_ADDRESS: SCENARIO_A_ADDR.boostedFeesStableswapV3,
    CORE_V3_ADDRESS: SCENARIO_A_ADDR.coreV3,
    ORACLE_V3_ADDRESS: SCENARIO_A_ADDR.oracleV3,
    TWAMM_V3_ADDRESS: SCENARIO_A_ADDR.twammV3,
    LEGACY_TWAMM_V3_ADDRESS: SCENARIO_A_ADDR.twammV3,
    ORDERS_V3_ADDRESS: SCENARIO_A_ADDR.ordersV3,
    LEGACY_ORDERS_V3_ADDRESS: SCENARIO_A_ADDR.ordersV3,
    RECOMPILED_ORDERS_V3_ADDRESS: SCENARIO_A_ADDR.ordersV3,
    INCENTIVES_V3_ADDRESS: SCENARIO_A_ADDR.incentivesV3,
    TOKEN_WRAPPER_FACTORY_V3_ADDRESS: SCENARIO_A_ADDR.tokenWrapperFactoryV3,
    AUCTIONS_V3_ADDRESS: SCENARIO_A_ADDR.auctionsV3,
    VE33_V3_ADDRESS: SCENARIO_A_ADDR.ve33V3,
    VE_TOKEN_V3_ADDRESS: SCENARIO_A_ADDR.veTokenV3,
    VE33_POSITIONS_V3_ADDRESS: SCENARIO_A_ADDR.ve33PositionsV3,
    POSITIONS_V3_PROTOCOL_FEE_CONFIGS: SCENARIO_A_POSITIONS_V3_FEE_CONFIGS,
    LIMIT_ORDERS_V3_ADDRESS: SCENARIO_A_ADDR.limitOrdersV3,
    LIMIT_ORDERS_MANAGER_V3_ADDRESS: SCENARIO_A_ADDR.limitOrdersManagerV3,
    ZERO_SEED_LAUNCH_ADDRESS: SCENARIO_A_ADDR.zeroSeedLaunch,
    ZERO_SEED_LAUNCH_RUNTIME_CODEHASH: SCENARIO_A_ADDR.zeroSeedLaunchCodehash,
    GET_LOGS_RANGE_SIZE: "100",
    POLL_INTERVAL_MS: "100",
    MAX_POLL_INTERVAL_MS: "200",
    QUIET_POLLS_BEFORE_BACKOFF: "100",
    REORG_WINDOW_SECONDS: "120",
    NO_BLOCKS_TIMEOUT_MS: "0",
    LOG_LEVEL: "error",
  };

  return {
    chainId: SCENARIO_A_CHAIN_ID,
    startingCursor: SCENARIO_A_START_CURSOR,
    limitOrdersDeployBlock: SCENARIO_A_LIMIT_ORDERS_DEPLOY_BLOCK,
    finalizedBlock: b3.number,
    blocks,
    ethCalls,
    env,
  };
}
