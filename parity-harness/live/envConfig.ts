import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";

export const INDEXER_ROOT = resolve(import.meta.dir, "../..");
export const LIVE_FIXTURES_DIR = resolve(import.meta.dir, "fixtures");

export interface LiveEvmBlockHeader {
  number: Hex;
  hash: Hex;
  parentHash: Hex;
  timestamp: Hex;
  baseFeePerGas: Hex | null;
}

export interface LiveEvmRawLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  blockTimestamp?: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
  removed?: boolean;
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
  poolConfigType: "concentrated" | "stableswap";
  stableswapCenterTick: number | null;
  stableswapAmplification: number | null;
  tick: number;
  sqrtRatio: string;
  liquidity: string;
}

export interface LiveEvmFixture {
  chain: "eth-mainnet" | "arb-mainnet";
  chainId: string;
  sourceRpcUrl: string;
  recordedAt: string;
  fromBlock: number;
  toBlock: number;
  startingCursor: number;
  env: Record<string, string>;
  addresses: string[];
  blocks: Record<string, LiveEvmBlockHeader>;
  logs: LiveEvmRawLog[];
  ethCalls: Record<string, string>;
  seedPoolKeys?: SeedPoolKey[];
  stats: {
    blockSpan: number;
    activeBlocks: number;
    totalLogs: number;
    logsByContract: Record<string, number>;
    ethCallCount: number;
  };
}

export interface LiveStarknetBlockHeader {
  block_hash: Hex;
  block_number: number;
  parent_hash?: Hex;
  timestamp: number;
  l2_gas_price?: { price_in_fri?: Hex; price_in_wei?: Hex };
  transactions: string[];
}

export interface LiveStarknetEvent {
  from_address: Hex;
  keys: Hex[];
  data: Hex[];
  block_hash: Hex;
  block_number: number;
  transaction_hash: Hex;
  transaction_index: number;
  event_index: number;
}

export interface LiveStarknetFixture {
  chain: "starknet-mainnet";
  chainId: string;
  specVersion: string;
  sourceRpcUrl: string;
  recordedAt: string;
  fromBlock: number;
  toBlock: number;
  startingCursor: number;
  env: Record<string, string>;
  blocks: Record<string, LiveStarknetBlockHeader>;
  events: LiveStarknetEvent[];
  classHashes: Record<string, string>;
  seedPoolKeys?: SeedPoolKey[];
  stats: {
    blockSpan: number;
    activeBlocks: number;
    totalEvents: number;
    eventsByContract: Record<string, number>;
    classHashCount: number;
  };
}

function stripQuotes(raw: string): string {
  const isDouble = raw.startsWith('"') && raw.endsWith('"');
  const isSingle = raw.startsWith("'") && raw.endsWith("'");
  return isDouble || isSingle ? raw.slice(1, -1) : raw;
}

export function parseDotenvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = stripQuotes(line.slice(eq + 1).trim());
    out[key] = val;
  }
  return out;
}

export function loadEvmNetworkEnv(network: string): Record<string, string> {
  const shared = parseDotenvFile(resolve(INDEXER_ROOT, ".env.evm"));
  const specific = parseDotenvFile(
    resolve(INDEXER_ROOT, `.env.evm.${network}`),
  );
  return { ...shared, ...specific };
}

export function loadStarknetMainnetEnv(): Record<string, string> {
  return parseDotenvFile(resolve(INDEXER_ROOT, ".env.starknet.mainnet"));
}

function parsePositionsFeeAddresses(raw: string | undefined): string[] {
  if (!raw) return [];
  const addrs: string[] = [];
  for (const entry of raw.split(",")) {
    const addr = entry.split(":")[0]?.trim() ?? "";
    if (addr.startsWith("0x")) addrs.push(addr);
  }
  return addrs;
}

export function collectEvmContractAddresses(
  env: Record<string, string>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (addr: string) => {
    const lower = addr.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(addr);
    }
  };
  for (const [k, v] of Object.entries(env)) {
    if (k.endsWith("_ADDRESS") && v.startsWith("0x")) add(v);
  }
  for (const addr of parsePositionsFeeAddresses(
    env.POSITIONS_V3_PROTOCOL_FEE_CONFIGS,
  )) {
    add(addr);
  }
  return out;
}

export function buildEvmAddressLabelMap(
  env: Record<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (k.endsWith("_ADDRESS") && v.startsWith("0x")) {
      map.set(v.toLowerCase(), k);
    }
  }
  const positions = parsePositionsFeeAddresses(
    env.POSITIONS_V3_PROTOCOL_FEE_CONFIGS,
  );
  for (let i = 0; i < positions.length; i++) {
    const addr = positions[i];
    if (addr) map.set(addr.toLowerCase(), `POSITIONS_V3_${i}`);
  }
  return map;
}

export function buildStarknetAddressLabelMap(
  env: Record<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (k.endsWith("_ADDRESS") && v.startsWith("0x")) {
      map.set(BigInt(v).toString(), k);
    }
  }
  return map;
}

export function makeEthCallKey(
  blockHash: string,
  to: string,
  data: string,
): string {
  return `${blockHash.toLowerCase()}:${to.toLowerCase()}:${data.toLowerCase()}`;
}
