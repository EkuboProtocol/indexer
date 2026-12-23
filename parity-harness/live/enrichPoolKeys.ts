import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { decodeEventLog } from "viem";
import { CORE_ABI as CORE_V3 } from "../../src/evm/abis_v3";
import { parseSwapEvent, parseSwapEventV3 } from "../../src/evm/swapEvent";
import {
  createEventProcessors,
  type StarknetEventProcessorConfig,
} from "../../src/starknet/eventProcessors";
import { computeKeyHash } from "../../src/starknet/poolKeyHash";
import type { PoolKey } from "../../src/starknet/core";
import {
  LIVE_FIXTURES_DIR,
  type LiveEvmFixture,
  type LiveEvmRawLog,
  type LiveStarknetFixture,
  type SeedPoolKey,
} from "./envConfig";

const EVM_FEE_DENOMINATOR = (1n << 64n).toString();
const STARKNET_FEE_DENOMINATOR = (1n << 128n).toString();

interface ApiPoolKeyResponse {
  pool_id: string;
  pool_key: {
    token0: string;
    token1: string;
    fee: string;
    tick_spacing: string | null;
    extension: string;
    stableswap_params: {
      center_tick: number;
      amplification: number;
    } | null;
    config: string | null;
  };
  state?: {
    sqrt_ratio: string;
    tick: number;
    liquidity: string;
  };
}

function extractPoolIdFromLog(
  log: LiveEvmRawLog,
  env: Record<string, string>,
): string | null {
  const addr = log.address.toLowerCase();
  const coreV3 = env.CORE_V3_ADDRESS?.toLowerCase();
  const coreV2 = env.CORE_ADDRESS?.toLowerCase();
  if (addr === coreV3) {
    if (log.topics.length === 0) return parseSwapEventV3(log.data).poolId;
    const topics = log.topics as [`0x${string}`, ...`0x${string}`[]];
    const decoded = decodeEventLog({ abi: CORE_V3, topics, data: log.data });
    const args = decoded.args as { poolId?: string } | undefined;
    return args?.poolId ?? null;
  }
  if (addr === coreV2 && log.topics.length === 0) {
    return parseSwapEvent(log.data).poolId;
  }
  return null;
}

function collectEvmPoolRefs(
  fixture: LiveEvmFixture,
): { coreAddress: string; poolId: string }[] {
  const seen = new Set<string>();
  const out: { coreAddress: string; poolId: string }[] = [];
  for (const log of fixture.logs) {
    const poolId = extractPoolIdFromLog(log, fixture.env);
    if (!poolId) continue;
    const core = log.address.toLowerCase();
    const pid = poolId.toLowerCase();
    const key = `${core}:${pid}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ coreAddress: core, poolId: pid });
    }
  }
  return out.sort((a, b) =>
    `${a.coreAddress}:${a.poolId}`.localeCompare(
      `${b.coreAddress}:${b.poolId}`,
    ),
  );
}

function apiStateFields(state: ApiPoolKeyResponse["state"]) {
  return {
    tick: state?.tick ?? 0,
    sqrtRatio: state?.sqrt_ratio ?? (1n << 96n).toString(),
    liquidity: state?.liquidity ?? "0",
  };
}

function apiStableFields(
  stable: ApiPoolKeyResponse["pool_key"]["stableswap_params"],
) {
  return {
    poolConfigType: stable !== null ? "stableswap" : "concentrated",
    stableswapCenterTick: stable?.center_tick ?? null,
    stableswapAmplification: stable?.amplification ?? null,
  } as const;
}

function apiPoolKeyToSeed(
  coreAddress: string,
  poolIdHex: string,
  body: ApiPoolKeyResponse,
): SeedPoolKey {
  const pk = body.pool_key;
  return {
    coreAddress,
    poolId: poolIdHex,
    token0: pk.token0,
    token1: pk.token1,
    fee: BigInt(pk.fee).toString(),
    tickSpacing:
      pk.tick_spacing !== null ? Number(BigInt(pk.tick_spacing)) : null,
    poolExtension: pk.extension,
    feeDenominator: EVM_FEE_DENOMINATOR,
    poolConfig: pk.config,
    ...apiStableFields(pk.stableswap_params),
    ...apiStateFields(body.state),
  };
}

async function fetchPoolKeyFromApi(
  chainId: string,
  coreAddress: string,
  poolIdHex: string,
): Promise<SeedPoolKey> {
  const poolIdDec = BigInt(poolIdHex).toString();
  const url = `https://prod-api.ekubo.org/poolKeys/${chainId}/${coreAddress}/${poolIdDec}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`Failed ${url}: HTTP ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as ApiPoolKeyResponse;
  return apiPoolKeyToSeed(coreAddress, poolIdHex, body);
}

async function enrichEvmFixture(fileName: string): Promise<void> {
  const path = resolve(LIVE_FIXTURES_DIR, fileName);
  const fixture = JSON.parse(readFileSync(path, "utf8")) as LiveEvmFixture;
  const refs = collectEvmPoolRefs(fixture);
  console.log(
    `[${fixture.chain}] Fetching ${refs.length} real pool_keys from prod-api.ekubo.org...`,
  );
  const keys: SeedPoolKey[] = [];
  for (const ref of refs) {
    keys.push(
      await fetchPoolKeyFromApi(fixture.chainId, ref.coreAddress, ref.poolId),
    );
  }
  fixture.seedPoolKeys = keys;
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  console.log(
    `[${fixture.chain}] Saved ${keys.length} seedPoolKeys to ${path}`,
  );
}

function toHexFelt(val: string | bigint): string {
  return `0x${BigInt(val).toString(16)}`;
}

function toStarknetSeedPoolKey(coreAddress: string, pk: PoolKey): SeedPoolKey {
  const poolIdHex = `0x${computeKeyHash(pk).toString(16)}`;
  return {
    coreAddress,
    poolId: poolIdHex,
    token0: toHexFelt(pk.token0),
    token1: toHexFelt(pk.token1),
    fee: BigInt(pk.fee).toString(),
    tickSpacing: Number(BigInt(pk.tick_spacing)),
    poolExtension: toHexFelt(pk.extension),
    feeDenominator: STARKNET_FEE_DENOMINATOR,
    poolConfig: null,
    poolConfigType: "concentrated",
    stableswapCenterTick: null,
    stableswapAmplification: null,
    tick: 0,
    sqrtRatio: (1n << 96n).toString(),
    liquidity: "0",
  };
}

function envAddr(env: Record<string, string>, key: string): `0x${string}` {
  return (env[key] ?? "0x0") as `0x${string}`;
}

function buildStarknetConfig(
  env: Record<string, string>,
): StarknetEventProcessorConfig {
  return {
    nftAddress: envAddr(env, "NFT_ADDRESS"),
    coreAddress: envAddr(env, "CORE_ADDRESS"),
    positionsAddress: envAddr(env, "POSITIONS_ADDRESS"),
    tokenRegistryAddress: envAddr(env, "TOKEN_REGISTRY_ADDRESS"),
    tokenRegistryV2Address: envAddr(env, "TOKEN_REGISTRY_V2_ADDRESS"),
    tokenRegistryV3Address: envAddr(env, "TOKEN_REGISTRY_V3_ADDRESS"),
    twammAddress: envAddr(env, "TWAMM_ADDRESS"),
    stakerAddress: envAddr(env, "STAKER_ADDRESS"),
    governorAddress: envAddr(env, "GOVERNOR_ADDRESS"),
    oracleAddress: envAddr(env, "ORACLE_ADDRESS"),
    limitOrdersAddress: envAddr(env, "LIMIT_ORDERS_ADDRESS"),
    splineLiquidityProviderAddress: envAddr(
      env,
      "SPLINE_LIQUIDITY_PROVIDER_ADDRESS",
    ),
  };
}

function extractStarknetPoolKey(parsed: unknown): PoolKey | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  if ("pool_key" in parsed) {
    return (parsed as { pool_key: PoolKey }).pool_key;
  }
  return null;
}

function processorMatchesEvent(
  proc: ReturnType<typeof createEventProcessors>[number],
  evAddr: bigint,
  evKey0: bigint | null,
): boolean {
  const expected = proc.filter.keys[0];
  if (expected === undefined || evKey0 === null) return false;
  return (
    BigInt(proc.filter.fromAddress) === evAddr && BigInt(expected) === evKey0
  );
}

function collectStarknetEventPoolKeys(
  fixture: LiveStarknetFixture,
): SeedPoolKey[] {
  const processors = createEventProcessors(buildStarknetConfig(fixture.env));
  const coreAddress = fixture.env.CORE_ADDRESS ?? "0x0";
  const byPoolId = new Map<string, SeedPoolKey>();

  for (const ev of fixture.events) {
    const evAddr = BigInt(ev.from_address);
    const evKey0 = ev.keys[0] ? BigInt(ev.keys[0]) : null;
    for (const proc of processors) {
      if (!processorMatchesEvent(proc, evAddr, evKey0)) continue;
      const pk = extractStarknetPoolKey(proc.parser(ev.data, 0).value);
      if (!pk) continue;
      const seed = toStarknetSeedPoolKey(coreAddress, pk);
      const id = BigInt(seed.poolId).toString();
      if (!byPoolId.has(id)) byPoolId.set(id, seed);
    }
  }
  return [...byPoolId.values()].sort((a, b) =>
    BigInt(a.poolId) < BigInt(b.poolId) ? -1 : 1,
  );
}

function enrichStarknetFixture(fileName: string): void {
  const path = resolve(LIVE_FIXTURES_DIR, fileName);
  const fixture = JSON.parse(readFileSync(path, "utf8")) as LiveStarknetFixture;
  const keys = collectStarknetEventPoolKeys(fixture);
  fixture.seedPoolKeys = keys;
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  console.log(
    `[${fixture.chain}] Saved ${keys.length} seedPoolKeys (from real events) to ${path}`,
  );
}

await enrichEvmFixture("eth-mainnet.json");
await enrichEvmFixture("arb-mainnet.json");
enrichStarknetFixture("starknet-mainnet.json");
