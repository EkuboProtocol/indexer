import {
  encodeAbiParameters,
  encodeEventTopics,
  numberToHex,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
} from "viem";
import { CORE_ABI as CORE_ABI_V2 } from "../../src/evm/abis_v2";
import { toPoolConfigV2, toPoolId } from "../../src/evm/poolKey";
import type { RawLog } from "../../src/evm/logStream";

export const SCENARIO_BC_CHAIN_ID = 8453n;

export const SCENARIO_BC_ADDR = {
  mevCaptureV2: "0x2000000000000000000000000000000000000001" as Address,
  coreV2: "0x2000000000000000000000000000000000000002" as Address,
  positionsV2: "0x2000000000000000000000000000000000000003" as Address,
  oracleV2: "0x2000000000000000000000000000000000000004" as Address,
  twammV2: "0x2000000000000000000000000000000000000005" as Address,
  ordersV2: "0x2000000000000000000000000000000000000006" as Address,
  incentivesV2: "0x2000000000000000000000000000000000000007" as Address,
  tokenWrapperFactoryV2:
    "0x2000000000000000000000000000000000000008" as Address,
  token0: "0x0000000000000000000000000000000000000100" as Address,
  token1: "0x0000000000000000000000000000000000000200" as Address,
  actor: "0x000000000000000000000000000000000000abcd" as Address,
  zeroAddr: "0x0000000000000000000000000000000000000000" as Address,
};

export interface SimpleEvmBlock {
  number: number;
  hash: Hex;
  timestamp: number;
  baseFeePerGas: bigint;
  logs: RawLog[];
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
  if (!ev) throw new Error(`Event ${eventName} not found`);
  const topics = encodeEventTopics({ abi: [ev], eventName, args }) as Hex[];
  const nonIndexed = ev.inputs.filter((i) => !i.indexed);
  const data =
    nonIndexed.length === 0
      ? ("0x" as Hex)
      : encodeAbiParameters(
          nonIndexed,
          nonIndexed.map((i) => args[i.name!]),
        );
  return { topics, data };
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
  return `0x${locker.toLowerCase().slice(2).padStart(40, "0")}${poolId
    .toLowerCase()
    .slice(2)
    .padStart(64, "0")}${BigInt.asUintN(128, delta0)
    .toString(16)
    .padStart(32, "0")}${BigInt.asUintN(128, delta1)
    .toString(16)
    .padStart(32, "0")}${BigInt.asUintN(128, liquidityAfter)
    .toString(16)
    .padStart(32, "0")}${BigInt.asUintN(96, sqrtRatioCompact)
    .toString(16)
    .padStart(24, "0")}${BigInt.asUintN(32, BigInt(tickAfter))
    .toString(16)
    .padStart(8, "0")}` as Hex;
}

const poolKey = {
  token0: SCENARIO_BC_ADDR.token0,
  token1: SCENARIO_BC_ADDR.token1,
  config: toPoolConfigV2({
    fee: 3000n,
    tickSpacing: 60,
    extension: SCENARIO_BC_ADDR.zeroAddr,
  }),
};
const poolId = toPoolId(poolKey);
const sqrtRatioCompact = 0x100000000000000000000000n;

function makeLog(
  blockNumber: number,
  blockHash: Hex,
  timestamp: number,
  txIndex: number,
  logIndex: number,
  address: Address,
  topics: Hex[],
  data: Hex,
): RawLog {
  return {
    address,
    topics,
    data,
    blockHash,
    blockNumber: numberToHex(BigInt(blockNumber)),
    blockTimestamp: numberToHex(BigInt(timestamp)),
    transactionHash: numberToHex(BigInt(blockNumber * 100 + txIndex), {
      size: 32,
    }),
    transactionIndex: numberToHex(BigInt(txIndex)),
    logIndex: numberToHex(BigInt(logIndex)),
  };
}

export interface ScenarioBFixture {
  chainId: bigint;
  startingCursor: number;
  step1Blocks: Map<number, SimpleEvmBlock>;
  step1Finalized: number;
  step2Blocks: Map<number, SimpleEvmBlock>;
  step2Finalized: number;
  env: Record<string, string>;
}

export function buildScenarioBFixture(): ScenarioBFixture {
  const baseTs = 1_796_000_000;
  const initEv = encodeAbiEvent(CORE_ABI_V2, "PoolInitialized", {
    poolId,
    poolKey,
    tick: 60,
    sqrtRatio: sqrtRatioCompact,
  });
  const posEv = encodeAbiEvent(CORE_ABI_V2, "PositionUpdated", {
    locker: SCENARIO_BC_ADDR.positionsV2,
    poolId,
    params: {
      salt: numberToHex(1n, { size: 32 }),
      bounds: { lower: -600, upper: 600 },
      liquidityDelta: 5_000_000n,
    },
    delta0: 100_000n,
    delta1: 100_000n,
  });

  const h = (seed: number) => numberToHex(BigInt(seed), { size: 32 });

  const b99: SimpleEvmBlock = {
    number: 99,
    hash: h(0xb99),
    timestamp: baseTs - 12,
    baseFeePerGas: 1_000_000_000n,
    logs: [],
  };

  // Step 1: blocks 100..103 (100=init, 101=position, 102=original swap, 103=EMPTY!)
  const b100: SimpleEvmBlock = {
    number: 100,
    hash: h(0xb100),
    timestamp: baseTs,
    baseFeePerGas: 1_000_000_000n,
    logs: [
      makeLog(
        100,
        h(0xb100),
        baseTs,
        0,
        0,
        SCENARIO_BC_ADDR.coreV2,
        initEv.topics,
        initEv.data,
      ),
    ],
  };
  const b101: SimpleEvmBlock = {
    number: 101,
    hash: h(0xb101),
    timestamp: baseTs + 12,
    baseFeePerGas: 1_000_000_000n,
    logs: [
      makeLog(
        101,
        h(0xb101),
        baseTs + 12,
        0,
        0,
        SCENARIO_BC_ADDR.coreV2,
        posEv.topics,
        posEv.data,
      ),
    ],
  };
  const b102Orig: SimpleEvmBlock = {
    number: 102,
    hash: h(0xb102a),
    timestamp: baseTs + 24,
    baseFeePerGas: 1_000_000_000n,
    logs: [
      makeLog(
        102,
        h(0xb102a),
        baseTs + 24,
        0,
        0,
        SCENARIO_BC_ADDR.coreV2,
        [],
        encodeSwapV2({
          locker: SCENARIO_BC_ADDR.actor,
          poolId,
          delta0: 1_000n,
          delta1: -990n,
          liquidityAfter: 5_000_000n,
          sqrtRatioCompact,
          tickAfter: 61,
        }),
      ),
    ],
  };
  const b103OrigEmpty: SimpleEvmBlock = {
    number: 103,
    hash: h(0xb103a),
    timestamp: baseTs + 36,
    baseFeePerGas: 1_000_000_000n,
    logs: [],
  };

  // Step 2: 2-block reorg at 102..103 with NEW hashes + changed swap at 102 + new head 104!
  const b102Reorg: SimpleEvmBlock = {
    number: 102,
    hash: h(0xb102b),
    timestamp: baseTs + 24,
    baseFeePerGas: 1_200_000_000n,
    logs: [
      makeLog(
        102,
        h(0xb102b),
        baseTs + 24,
        0,
        0,
        SCENARIO_BC_ADDR.coreV2,
        [],
        encodeSwapV2({
          locker: SCENARIO_BC_ADDR.actor,
          poolId,
          delta0: 7_777n,
          delta1: -7_500n,
          liquidityAfter: 5_000_000n,
          sqrtRatioCompact,
          tickAfter: 72,
        }),
      ),
    ],
  };
  const b103Reorg: SimpleEvmBlock = {
    number: 103,
    hash: h(0xb103b),
    timestamp: baseTs + 36,
    baseFeePerGas: 1_200_000_000n,
    logs: [],
  };
  const b104Reorg: SimpleEvmBlock = {
    number: 104,
    hash: h(0xb104b),
    timestamp: baseTs + 48,
    baseFeePerGas: 1_200_000_000n,
    logs: [
      makeLog(
        104,
        h(0xb104b),
        baseTs + 48,
        0,
        0,
        SCENARIO_BC_ADDR.coreV2,
        [],
        encodeSwapV2({
          locker: SCENARIO_BC_ADDR.actor,
          poolId,
          delta0: -2_000n,
          delta1: 1_950n,
          liquidityAfter: 5_000_000n,
          sqrtRatioCompact,
          tickAfter: 68,
        }),
      ),
    ],
  };

  const step1Blocks = new Map<number, SimpleEvmBlock>([
    [99, b99],
    [100, b100],
    [101, b101],
    [102, b102Orig],
    [103, b103OrigEmpty],
  ]);
  const step2Blocks = new Map<number, SimpleEvmBlock>([
    [99, b99],
    [100, b100],
    [101, b101],
    [102, b102Reorg],
    [103, b103Reorg],
    [104, b104Reorg],
  ]);

  return {
    chainId: SCENARIO_BC_CHAIN_ID,
    startingCursor: 99,
    step1Blocks,
    step1Finalized: 101,
    step2Blocks,
    step2Finalized: 101,
    env: commonV2Env("parity-b", SCENARIO_BC_CHAIN_ID, 99),
  };
}

export interface ScenarioCFixture {
  chainId: bigint;
  startingCursor: number;
  blocks: Map<number, SimpleEvmBlock>;
  finalized: number;
  env: Record<string, string>;
}

export function buildScenarioCFixture(): ScenarioCFixture {
  const nowSec = Math.floor(Date.now() / 1000) - 5;
  const h = (seed: number) => numberToHex(BigInt(seed), { size: 32 });
  const initEv = encodeAbiEvent(CORE_ABI_V2, "PoolInitialized", {
    poolId,
    poolKey,
    tick: 120,
    sqrtRatio: sqrtRatioCompact,
  });

  const blocks = new Map<number, SimpleEvmBlock>([
    [
      199,
      {
        number: 199,
        hash: h(0xc199),
        timestamp: nowSec - 36,
        baseFeePerGas: 1_000_000_000n,
        logs: [],
      },
    ],
    [
      200,
      {
        number: 200,
        hash: h(0xc200),
        timestamp: nowSec - 24,
        baseFeePerGas: 1_000_000_000n,
        logs: [
          makeLog(
            200,
            h(0xc200),
            nowSec - 24,
            0,
            0,
            SCENARIO_BC_ADDR.coreV2,
            initEv.topics,
            initEv.data,
          ),
        ],
      },
    ],
    [
      201,
      {
        number: 201,
        hash: h(0xc201),
        timestamp: nowSec - 12,
        baseFeePerGas: 1_000_000_000n,
        logs: [
          makeLog(
            201,
            h(0xc201),
            nowSec - 12,
            0,
            0,
            SCENARIO_BC_ADDR.coreV2,
            [],
            encodeSwapV2({
              locker: SCENARIO_BC_ADDR.actor,
              poolId,
              delta0: 3_000n,
              delta1: -2_900n,
              liquidityAfter: 1_000_000n,
              sqrtRatioCompact,
              tickAfter: 121,
            }),
          ),
        ],
      },
    ],
    [
      202,
      {
        number: 202,
        hash: h(0xc202),
        timestamp: nowSec,
        baseFeePerGas: 1_000_000_000n,
        logs: [
          makeLog(
            202,
            h(0xc202),
            nowSec,
            0,
            0,
            SCENARIO_BC_ADDR.coreV2,
            [],
            encodeSwapV2({
              locker: SCENARIO_BC_ADDR.actor,
              poolId,
              delta0: -500n,
              delta1: 495n,
              liquidityAfter: 1_000_000n,
              sqrtRatioCompact,
              tickAfter: 120,
            }),
          ),
        ],
      },
    ],
  ]);

  return {
    chainId: 10n,
    startingCursor: 199,
    blocks,
    finalized: 201,
    env: {
      ...commonV2Env("parity-c", 10n, 199),
      RPC_STALE_HEAD_SECONDS: "60",
      RPC_FAILBACK_MINUTES: "15",
      RPC_PROBE_INTERVAL_SECONDS: "1",
    },
  };
}

function commonV2Env(
  network: string,
  chainId: bigint,
  startingCursor: number,
): Record<string, string> {
  return {
    NETWORK: network,
    CHAIN_ID: String(chainId),
    STARTING_CURSOR_BLOCK_NUMBER: String(startingCursor),
    MEV_CAPTURE_ADDRESS: SCENARIO_BC_ADDR.mevCaptureV2,
    CORE_ADDRESS: SCENARIO_BC_ADDR.coreV2,
    POSITIONS_ADDRESS: SCENARIO_BC_ADDR.positionsV2,
    ORACLE_ADDRESS: SCENARIO_BC_ADDR.oracleV2,
    TWAMM_ADDRESS: SCENARIO_BC_ADDR.twammV2,
    ORDERS_ADDRESS: SCENARIO_BC_ADDR.ordersV2,
    INCENTIVES_ADDRESS: SCENARIO_BC_ADDR.incentivesV2,
    TOKEN_WRAPPER_FACTORY_ADDRESS: SCENARIO_BC_ADDR.tokenWrapperFactoryV2,
    GET_LOGS_RANGE_SIZE: "100",
    POLL_INTERVAL_MS: "100",
    MAX_POLL_INTERVAL_MS: "200",
    QUIET_POLLS_BEFORE_BACKOFF: "100",
    REORG_WINDOW_SECONDS: "120",
    NO_BLOCKS_TIMEOUT_MS: "0",
    LOG_LEVEL: "error",
  };
}
