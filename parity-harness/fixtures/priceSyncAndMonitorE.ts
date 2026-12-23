import type { Sql } from "postgres";
import {
  encodeAbiParameters,
  encodeFunctionResult,
  type Address,
  type Hex,
} from "viem";
import { numberToHex } from "viem";
import { SCENARIO_BC_ADDR } from "./evmScenarioBC";

export const PRICE_SYNC_USDC =
  "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
export const PRICE_SYNC_WETH =
  "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
export const PRICE_SYNC_WBTC =
  "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599" as Address;
export const PRICE_SYNC_EXCLUDED =
  "0x4444444444444444444444444444444444444444" as Address;
export const PRICE_SYNC_UNICHAIN_ETH =
  "0x0000000000000000000000000000000000000000" as Address;
export const PRICE_SYNC_BASE_BRIDGED_WBTC =
  "0x5555555555555555555555555555555555555555" as Address;

export const CHAINLINK_MULTICALL3 =
  "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
export const CHAINLINK_FEED_WBTC =
  "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c" as Address;
export const CHAINLINK_FEED_EXCL =
  "0x6666666666666666666666666666666666666666" as Address;

// Fixed deterministic CoinGecko updated_at within the last hour
export const FIXED_CG_UPDATED_AT = Math.floor(Date.now() / 1000) - 120;

export const MONITOR_CHAINS = {
  clean: { chainId: 1n, network: "mainnet" },
  lag: { chainId: 10n, network: "opt-mainnet" },
  gap: { chainId: 8453n, network: "base-mainnet" },
};

export const MONITOR_CORE_V3 =
  "0x00000000000014aA86C5d3c41765bb24e11bd701" as Address;

const MULTICALL3_AGGREGATE3_ABI = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "payable",
    inputs: [
      {
        name: "calls",
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "allowFailure", type: "bool" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      {
        name: "returnData",
        type: "tuple[]",
        components: [
          { name: "success", type: "bool" },
          { name: "returnData", type: "bytes" },
        ],
      },
    ],
  },
] as const;

export function buildChainlinkMulticallResponse(callData: Hex): Hex {
  // We answer decimals() -> 8, latestRoundData() -> $95,000.00 (updated recently).
  const nowSec = BigInt(Math.floor(Date.now() / 1000) - 30);
  const decimalsReturn = encodeAbiParameters([{ type: "uint8" }], [8]);
  const roundReturn = encodeAbiParameters(
    [
      { type: "uint80" },
      { type: "int256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint80" },
    ],
    [1n, 95_000n * 10n ** 8n, nowSec, nowSec, 1n],
  );
  // Inspect how many sub-calls are inside aggregate3 by checking selector presence
  // Simple, reliable: decode target+callData pairs using viem
  const { decodeFunctionData } = require("viem") as typeof import("viem");
  const decoded = decodeFunctionData({
    abi: MULTICALL3_AGGREGATE3_ABI,
    data: callData,
  });
  const calls = decoded.args[0] as readonly {
    target: Address;
    allowFailure: boolean;
    callData: Hex;
  }[];
  const results: { success: boolean; returnData: Hex }[] = calls.map((c) => {
    const sel = c.callData.slice(0, 10).toLowerCase();
    // decimals() = 0x313ce567, latestRoundData() = 0xfeaf968c
    if (sel === "0x313ce567") {
      return { success: true, returnData: decimalsReturn };
    }
    if (sel === "0xfeaf968c") {
      return { success: true, returnData: roundReturn };
    }
    return { success: false, returnData: "0x" };
  });
  return encodeFunctionResult({
    abi: MULTICALL3_AGGREGATE3_ABI,
    functionName: "aggregate3",
    result: results,
  });
}

export async function seedPriceSyncDb(sql: Sql): Promise<void> {
  const tokens: {
    chainId: bigint;
    address: string;
    name: string;
    symbol: string;
    decimals: number;
    visibility: number;
  }[] = [
    {
      chainId: 1n,
      address: "0x0000000000000000000000000000000000000000",
      name: "Ether",
      symbol: "ETH",
      decimals: 18,
      visibility: 10,
    },
    {
      chainId: 1n,
      address: PRICE_SYNC_USDC,
      name: "USD Coin",
      symbol: "USDC",
      decimals: 6,
      visibility: 10,
    },
    {
      chainId: 1n,
      address: PRICE_SYNC_WETH,
      name: "Wrapped Ether",
      symbol: "WETH",
      decimals: 18,
      visibility: 10,
    },
    {
      chainId: 1n,
      address: PRICE_SYNC_WBTC,
      name: "Wrapped BTC",
      symbol: "WBTC",
      decimals: 8,
      visibility: 10,
    },
    {
      chainId: 1n,
      address: PRICE_SYNC_EXCLUDED,
      name: "Excluded Token",
      symbol: "EXCL",
      decimals: 18,
      visibility: 5,
    },
    {
      chainId: 130n,
      address: PRICE_SYNC_UNICHAIN_ETH,
      name: "Ether",
      symbol: "ETH",
      decimals: 18,
      visibility: 10,
    },
    {
      chainId: 8453n,
      address: PRICE_SYNC_BASE_BRIDGED_WBTC,
      name: "Bridged WBTC",
      symbol: "WBTC",
      decimals: 8,
      visibility: 5,
    },
  ];

  for (const t of tokens) {
    await sql`
      INSERT INTO erc20_tokens (
        chain_id, token_address, token_name, token_symbol, token_decimals, visibility_priority, sort_order
      ) VALUES (
        ${t.chainId.toString()},
        ${BigInt(t.address).toString()},
        ${t.name},
        ${t.symbol},
        ${t.decimals},
        ${t.visibility},
        0
      )
      ON CONFLICT (chain_id, token_address) DO NOTHING
    `;
  }

  // Seed a pool_key + pool_tvl so Ekubo Quoter & CoinGecko Ekubo-liquidity filter find USDC/WETH!
  const [pk] = await sql<{ pool_key_id: string }[]>`
    INSERT INTO pool_keys (
      chain_id, core_address, pool_id, token0, token1, fee, tick_spacing, pool_extension, fee_denominator, pool_config_type
    ) VALUES (
      '1',
      ${BigInt("0x00000000000014aA86C5d3c41765bb24e11bd701").toString()},
      ${BigInt("0x1111111111111111111111111111111111111111111111111111111111111111").toString()},
      ${BigInt(PRICE_SYNC_USDC).toString()},
      ${BigInt(PRICE_SYNC_WETH).toString()},
      '1000',
      60,
      '0',
      ${(1n << 64n).toString()},
      'concentrated'
    )
    RETURNING pool_key_id::text
  `;
  await sql`
    INSERT INTO pool_tvl (pool_key_id, balance0, balance1)
    VALUES (${pk.pool_key_id}, '1000000000', '500000000000000000')
    ON CONFLICT (pool_key_id) DO UPDATE SET balance0 = EXCLUDED.balance0, balance1 = EXCLUDED.balance1
  `;

  // Seed bridge mirror row: Base WBTC mirrors Mainnet WBTC
  await sql`
    INSERT INTO erc20_tokens_bridge_relationships (
      source_chain_id, source_token_address, dest_chain_id, dest_token_address
    ) VALUES (
      '1',
      ${BigInt(PRICE_SYNC_WBTC).toString()},
      '8453',
      ${BigInt(PRICE_SYNC_BASE_BRIDGED_WBTC).toString()}
    )
    ON CONFLICT DO NOTHING
  `;
}

export async function seedMonitorDb(sql: Sql): Promise<{
  cleanHead: number;
  cleanHash: Hex;
  gapBlock: number;
  gapHash: Hex;
  gapHead: number;
}> {
  const nowSec = Math.floor(Date.now() / 1000);
  // Strictly above STARTING_CURSOR_BLOCK_NUMBER in .env.evm.{mainnet,opt-mainnet,base-mainnet}
  const cleanHead = 26_600_500;
  const cleanHash = numberToHex(0xe500n, { size: 32 });
  const gapHead = 40_203_602;
  const gapBlock = 40_203_601;
  const gapHash = numberToHex(0xf601n, { size: 32 });

  // 1) Clean chain (chainId=1 / mainnet): fresh cursor + matching block row
  await sql`
    INSERT INTO indexer_cursor (
      chain_id, order_key, unique_key, finalized_order_key, finalized_unique_key,
      head_block_number, head_block_hash, head_block_time, last_updated, fork_counter
    ) VALUES (
      '1', ${String(cleanHead)}, ${cleanHash}, ${String(cleanHead)}, ${cleanHash},
      ${String(cleanHead)}, ${BigInt(cleanHash).toString()}, to_timestamp(${nowSec - 10}), NOW(), 0
    )
  `;
  await sql`
    INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
    VALUES ('1', ${String(cleanHead)}, ${BigInt(cleanHash).toString()}, to_timestamp(${nowSec - 10}), 1)
  `;

  // 2) Lagging chain (chainId=10 / opt-mainnet): head_block_time 10 minutes stale (> 300s threshold)
  const lagHead = 145_800_700;
  const lagHash = numberToHex(0xd700n, { size: 32 });
  await sql`
    INSERT INTO indexer_cursor (
      chain_id, order_key, unique_key, finalized_order_key, finalized_unique_key,
      head_block_number, head_block_hash, head_block_time, last_updated, fork_counter
    ) VALUES (
      '10', ${String(lagHead)}, ${lagHash}, ${String(lagHead)}, ${lagHash},
      ${String(lagHead)}, ${BigInt(lagHash).toString()}, to_timestamp(${nowSec - 600}), NOW(), 0
    )
  `;

  // 3) Gap chain (chainId=8453 / base-mainnet): fresh cursor at gapHead, finalized at gapHead,
  //    but event-bearing block gapBlock is MISSING from public.blocks!
  const headHash = numberToHex(0xf602n, { size: 32 });
  await sql`
    INSERT INTO indexer_cursor (
      chain_id, order_key, unique_key, finalized_order_key, finalized_unique_key,
      head_block_number, head_block_hash, head_block_time, last_updated, fork_counter
    ) VALUES (
      '8453', ${String(gapHead)}, ${headHash}, ${String(gapHead)}, ${headHash},
      ${String(gapHead)}, ${BigInt(headHash).toString()}, to_timestamp(${nowSec - 5}), NOW(), 0
    )
  `;
  await sql`
    INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
    VALUES ('8453', ${String(gapHead)}, ${BigInt(headHash).toString()}, to_timestamp(${nowSec - 5}), 0)
  `;

  return { cleanHead, cleanHash, gapBlock, gapHash, gapHead };
}

export function buildMonitorGapBlockLogs(
  blockNumber: number,
  blockHash: Hex,
  timestamp: number,
) {
  return [
    {
      address: MONITOR_CORE_V3,
      topics: [] as Hex[],
      data: ("0x" +
        SCENARIO_BC_ADDR.actor.toLowerCase().slice(2).padStart(40, "0") +
        "1".padStart(64, "0") +
        "1".padStart(32, "0") +
        "1".padStart(32, "0") +
        "1".padStart(32, "0") +
        "1".padStart(24, "0") +
        "0".padStart(8, "0")) as Hex,
      blockHash,
      blockNumber: numberToHex(BigInt(blockNumber)),
      blockTimestamp: numberToHex(BigInt(timestamp)),
      transactionHash: numberToHex(BigInt(blockNumber * 10), { size: 32 }),
      transactionIndex: "0x0",
      logIndex: "0x0",
    },
  ];
}
