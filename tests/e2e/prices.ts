/** Upstream price sources, and the rows price-sync and monitor start from. */
import type { Sql } from "postgres";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  type Address,
  type Hex,
} from "viem";
import { numberToHex } from "viem";
import type { AnswerRpc } from "./rpc";

const PRICE_SYNC_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const PRICE_SYNC_WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const PRICE_SYNC_WBTC = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599" as Address;
export const PRICE_SYNC_EXCLUDED =
  "0x4444444444444444444444444444444444444444" as Address;
const PRICE_SYNC_UNICHAIN_ETH =
  "0x0000000000000000000000000000000000000000" as Address;
const PRICE_SYNC_BASE_BRIDGED_WBTC =
  "0x5555555555555555555555555555555555555555" as Address;

const CHAINLINK_FEED_WBTC =
  "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c" as Address;
const CHAINLINK_FEED_EXCL =
  "0x6666666666666666666666666666666666666666" as Address;

// Fixed deterministic CoinGecko updated_at within the last hour
const FIXED_CG_UPDATED_AT = Math.floor(Date.now() / 1000) - 120;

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

function buildChainlinkMulticallResponse(callData: Hex): Hex {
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

export async function seedMonitorDb(sql: Sql): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const cleanHead = 26_600_500;
  const cleanHash = numberToHex(0xe500n, { size: 32 });

  // 1) Clean chain (chainId=1 / mainnet): fresh cursor
  await sql`
    INSERT INTO indexer_cursor (
      chain_id, order_key, unique_key, finalized_order_key, finalized_unique_key,
      head_block_number, head_block_hash, head_block_time, last_updated, fork_counter
    ) VALUES (
      '1', ${String(cleanHead)}, ${cleanHash}, ${String(cleanHead)}, ${cleanHash},
      ${String(cleanHead)}, ${BigInt(cleanHash).toString()}, to_timestamp(${nowSec - 10}), NOW(), 0
    )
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
}

const feed = (proxyAddress: Address, path: string, baseAsset: string) => ({
  proxyAddress,
  heartbeat: 3600,
  path,
  docs: {
    baseAsset,
    quoteAsset: "USD",
    deliveryChannelCode: "DF",
    productType: "Price",
    productTypeCode: "RefPrice",
    assetClass: "Crypto",
  },
});

function coingeckoToken(address: Address, usd: number) {
  return [
    address.toLowerCase(),
    { usd, last_updated_at: FIXED_CG_UPDATED_AT },
  ] as const;
}

/** Quotes for 1,000 USDC: half a WETH, so $2,000 each. */
function quote(token: string) {
  if (BigInt(token) === BigInt(PRICE_SYNC_WETH))
    return { total_calculated: "-500000000000000000", price_impact: 0.001 };
  if (BigInt(token) === BigInt(PRICE_SYNC_USDC))
    return { total_calculated: "-1000000000", price_impact: 0 };
  return { total_calculated: "0", price_impact: 1 };
}

const ROUTES: [RegExp, (last: string) => unknown][] = [
  [
    /\/chainlink-catalog$/,
    () => [
      feed(CHAINLINK_FEED_WBTC, "btc-usd", "WBTC"),
      feed(CHAINLINK_FEED_EXCL, "excl-usd", "EXCL"),
    ],
  ],
  [/\/quoter\//, quote],
  [
    /\/coingecko\/simple\/token_price\//,
    (platform) =>
      platform === "ethereum"
        ? Object.fromEntries([
            coingeckoToken(PRICE_SYNC_USDC, 1),
            coingeckoToken(PRICE_SYNC_WETH, 2050.25),
            coingeckoToken(PRICE_SYNC_WBTC, 95100.5),
            coingeckoToken(PRICE_SYNC_EXCLUDED, 42),
          ])
        : {},
  ],
  [
    /\/coingecko\/simple\/price$/,
    () => ({
      ethereum: { usd: 2050 },
      binancecoin: { usd: 600 },
      xdai: { usd: 1 },
      "polygon-ecosystem-token": { usd: 0.5 },
      monad: { usd: 1.2 },
      hyperliquid: { usd: 20 },
    }),
  ],
  [
    /\/coingecko\/key$/,
    () => ({
      plan: "Analyst",
      monthly_call_credit: 500_000,
      current_total_monthly_calls: 50_000,
      current_remaining_monthly_calls: 450_000,
    }),
  ],
  [
    /\/sushiswap\/price\/v1\//,
    (chain) =>
      chain === "1"
        ? {
            "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": 2050,
            [PRICE_SYNC_USDC.toLowerCase()]: 1.0001,
            [PRICE_SYNC_WETH.toLowerCase()]: 2049.75,
          }
        : {},
  ],
];

export function answerPrices(request: Request): unknown {
  const { pathname } = new URL(request.url);
  const last = pathname.split("/").at(-1)!;
  const route = ROUTES.find(([path]) => path.test(pathname));
  return route ? route[1](last) : new Response(null, { status: 404 });
}

export const answerChainlink: AnswerRpc = ({ method, params }) => {
  if (method === "eth_chainId") return { result: "0x1" };
  const [call] = params as [{ data: Hex }];
  return { result: buildChainlinkMulticallResponse(call.data) };
};

export const priceSyncEnv = (url: string): Record<string, string> => ({
  TOKEN_PRICE_SYNC_INTERVAL_MS: "1500",
  COINGECKO_TOKEN_PRICE_SYNC_INTERVAL_SECONDS: "60",
  COINGECKO_NATIVE_PRICE_SYNC_INTERVAL_SECONDS: "60",
  CHAINLINK_TOKEN_PRICE_SYNC_INTERVAL_SECONDS: "60",
  CHAINLINK_FEED_CATALOG_REFRESH_INTERVAL_SECONDS: "0",
  CHAINLINK_TOKEN_PRICE_CONFIG: JSON.stringify({
    "1": {
      rpcUrls: [`${url}/chainlink-rpc`],
      catalogUrl: `${url}/prices/chainlink-catalog`,
      excludeTokens: [PRICE_SYNC_EXCLUDED],
    },
  }),
  COINGECKO_API_KEY: "test-key",
  EKUBO_QUOTER_URL: `${url}/prices/quoter`,
  COINGECKO_BASE_URL: `${url}/prices/coingecko`,
  SUSHISWAP_API_BASE_URL: `${url}/prices/sushiswap`,
  MAX_QUOTER_REQUESTS_PER_MINUTE: "6000",
});
