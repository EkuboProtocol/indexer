/**
 * Recorded chains the end-to-end scenarios replay.
 *
 * A covers every EVM processor, B a reorg, C an endpoint failure and D every
 * Starknet processor. The `live` files are real mainnet ranges.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";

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
