/**
 * Recorded chains the end-to-end scenarios replay.
 *
 * A covers every EVM processor, B a reorg, C an endpoint failure and D every
 * Starknet processor. The `live` files are real mainnet ranges.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { concat, keccak256, numberToHex, pad, type Hex } from "viem";

export interface RawLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  blockTimestamp?: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
}

export interface EvmBlock {
  number: number;
  hash: Hex;
  timestamp: number;
  baseFeePerGas: bigint;
  logs: RawLog[];
}

export interface EvmFixture {
  chainId: bigint;
  startingCursor: number;
  finalizedBlock: number;
  blocks: Map<number, EvmBlock>;
  /** `${blockHash}:${to}:${data}` in lower case, to the call's result. */
  ethCalls: Map<string, Hex>;
  env: Record<string, string>;
}

export interface ReorgFixture {
  chainId: bigint;
  startingCursor: number;
  step1Blocks: Map<number, EvmBlock>;
  step1Finalized: number;
  step2Blocks: Map<number, EvmBlock>;
  step2Finalized: number;
  env: Record<string, string>;
}

export interface FailoverFixture {
  chainId: bigint;
  startingCursor: number;
  blocks: Map<number, EvmBlock>;
  finalized: number;
  env: Record<string, string>;
}

export interface StarknetEvent {
  from_address: Hex;
  keys: Hex[];
  data: Hex[];
  block_hash: Hex;
  block_number: number;
  transaction_hash: Hex;
  transaction_index?: number;
  event_index?: number;
}

export interface StarknetFixture {
  chainId: bigint;
  startingCursor: number;
  blocks: Map<
    number,
    {
      block_hash: Hex;
      block_number: number;
      parent_hash: Hex;
      timestamp: number;
      l2_gas_price: { price_in_fri: Hex };
    }
  >;
  finalizedBlock: number;
  /** Two pages, to exercise continuation tokens. */
  eventPages: StarknetEvent[][];
  classHashes: Map<string, Hex>;
  env: Record<string, string>;
}

const DIR = resolve(import.meta.dir, "fixtures");

/** Bigints are stored as `{"$bigint": "1"}`, maps as `{"$map": [[k, v]]}`. */
function revive(_key: string, value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if ("$bigint" in value) return BigInt(value.$bigint as string);
  if ("$map" in value) return new Map(value.$map as [unknown, unknown][]);
  return value;
}

function load<T>(name: string): T {
  return JSON.parse(readFileSync(resolve(DIR, name), "utf8"), revive) as T;
}

export const loadScenarios = () => ({
  a: load<EvmFixture>("evm-all-events.json"),
  b: load<ReorgFixture>("evm-reorg.json"),
  c: load<FailoverFixture>("evm-failover.json"),
  d: load<StarknetFixture>("starknet-all-events.json"),
});

interface LaunchBranch {
  blocks: { number: number; hash: Hex; timestamp: number }[];
  logs: RawLog[];
}

interface LaunchRecording {
  instances: { extension: Hex; periphery: Hex; deploymentBlock: number }[];
  launches: Record<
    string,
    { poolId: Hex; poolKey: { token0: Hex; token1: Hex; config: Hex } }
  >;
  branches: Record<"prefix" | "alternate" | "canonical", LaunchBranch>;
}

/**
 * What a local chain running evm-contracts 853b608 emitted, moved to the
 * deployment the indexer knows: its extension, periphery and first block.
 */
export function loadLaunches({
  extension,
  periphery,
  deploymentBlock,
}: {
  extension: string;
  periphery: string;
  deploymentBlock: number;
}) {
  const text = readFileSync(resolve(DIR, "zero-seed-launch.json"), "utf8");
  const recorded = JSON.parse(text) as LaunchRecording;
  const [local] = recorded.instances;
  const move = (json: string, from: string, to: string) =>
    json.replaceAll(new RegExp(from.slice(2), "gi"), to.slice(2).toLowerCase());
  let moved = move(text, local.extension, extension);
  moved = move(moved, local.periphery, periphery);
  // A pool's id commits to its extension.
  for (const { poolId, poolKey } of Object.values(recorded.launches)) {
    const { token0, token1, config } = poolKey;
    const words = [token0, token1, move(config, local.extension, extension)];
    const id = keccak256(
      concat(words.map((word) => pad(word as Hex, { size: 32 }))),
    );
    moved = move(moved, poolId, id);
  }
  const { prefix, alternate, canonical } = (
    JSON.parse(moved) as LaunchRecording
  ).branches;
  const offset = deploymentBlock - local.deploymentBlock;
  const chain = (...branches: LaunchBranch[]) =>
    new Map(
      branches.flatMap(({ blocks, logs }) =>
        blocks.map((block): [number, EvmBlock] => {
          const number = block.number + offset;
          return [
            number,
            {
              number,
              hash: block.hash,
              timestamp: block.timestamp,
              baseFeePerGas: 1n,
              logs: logs
                .filter((log) => Number(log.blockNumber) === block.number)
                .map((log) => ({ ...log, blockNumber: numberToHex(number) })),
            },
          ];
        }),
      ),
    );
  return {
    alternate: chain(prefix, alternate),
    canonical: chain(prefix, canonical),
  };
}

export interface SeedPoolKey {
  coreAddress: string;
  poolId: string;
  token0: string;
  token1: string;
  fee: string;
  tickSpacing: number | null;
  poolExtension: string;
  feeDenominator: string;
  poolConfig: string | null;
  poolConfigType: string | null;
  stableswapCenterTick: number | null;
  stableswapAmplification: number | null;
}

interface LiveFixture {
  chain: string;
  chainId: string;
  fromBlock: number;
  toBlock: number;
  startingCursor: number;
  env: Record<string, string>;
  seedPoolKeys?: SeedPoolKey[];
}

export interface LiveEvmFixture extends LiveFixture {
  blocks: Record<
    string,
    { number: Hex; hash: Hex; timestamp: Hex; baseFeePerGas: Hex | null }
  >;
  logs: RawLog[];
  /** `${blockHash}:${to}:${data}` in lower case, to the call's result. */
  ethCalls: Record<string, Hex>;
}

export interface LiveStarknetFixture extends LiveFixture {
  specVersion: string;
  blocks: Record<
    string,
    {
      block_hash: Hex;
      block_number: number;
      timestamp: number;
      l2_gas_price?: { price_in_fri?: Hex };
    }
  >;
  events: StarknetEvent[];
  classHashes: Record<string, Hex>;
}

export const loadLive = () => ({
  eth: load<LiveEvmFixture>("live/eth-mainnet.json"),
  arb: load<LiveEvmFixture>("live/arb-mainnet.json"),
  starknet: load<LiveStarknetFixture>("live/starknet-mainnet.json"),
});
