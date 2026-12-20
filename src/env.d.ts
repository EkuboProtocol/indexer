interface CommonConfiguration {
  LOG_LEVEL: string;

  NETWORK: string;
  CHAIN_ID: string;

  STARTING_CURSOR_BLOCK_NUMBER: string;

  PG_CONNECTION_STRING: string;
  PG_SSL_ROOT_CERT?: string; // PEM CA the database certificate must chain to; required in production

  NO_BLOCKS_TIMEOUT_MS: string; // Time in milliseconds before exiting if no blocks are received
  MAX_REORG_DEPTH?: string; // Deepest rollback, in blocks below the persisted cursor, the worker will delete; unset means no limit beyond persisted finality
  TOKEN_PRICE_SYNC_INTERVAL_MS?: string; // Interval for the token price worker (milliseconds)
  COINGECKO_API_KEY?: string;
  COINGECKO_TOKEN_PRICE_SYNC_INTERVAL_SECONDS?: string; // Zero or unset disables CoinGecko price syncing
  COINGECKO_NATIVE_PRICE_SYNC_INTERVAL_SECONDS?: string; // Native-currency (cgn) cadence; unset follows the token interval, zero disables
  CHAINLINK_TOKEN_PRICE_CONFIG?: string; // JSON map of chain IDs to RPC URLs, catalog URLs, and optional feed overrides
  CHAINLINK_TOKEN_PRICE_SYNC_INTERVAL_SECONDS?: string; // Zero or unset disables Chainlink price syncing
  CHAINLINK_FEED_CATALOG_REFRESH_INTERVAL_SECONDS?: string; // Defaults to one hour; zero never re-fetches a catalog
  EKUBO_QUOTER_URL?: string;
  MAX_QUOTER_REQUESTS_PER_MINUTE?: string;
}

interface EvmConfig extends CommonConfiguration {
  // A comma-separated list is still parsed, but prefer a single endpoint: viem
  // routes per request, so a fallback list lets two calls in one poll be
  // answered by backends holding different views of the chain.
  EVM_RPC_URL: string;

  POLL_INTERVAL_MS?: string; // How long to wait at the head before polling again; defaults to 2000
  MAX_POLL_INTERVAL_MS?: string; // Ceiling the poll interval backs off to while the chain indexes nothing; defaults to 30000. Set equal to POLL_INTERVAL_MS to disable backoff
  QUIET_POLLS_BEFORE_BACKOFF?: string; // Consecutive empty polls tolerated before the interval grows; defaults to 30. POLL_INTERVAL_MS * this is the window in which a chain that indexed anything keeps polling at full rate
  GET_LOGS_RANGE_SIZE?: string; // Widest block span per eth_getLogs (must stay <= 10,000 on Alchemy PAYG); defaults to 1000. The reorg window is capped at half of it, so at least half of every span is forward progress
  REORG_WINDOW_SECONDS?: string; // How far back to re-read at the head to notice a reorg, in seconds of chain time; defaults to 120. Converted to a block count per chain from the observed block rate, so it means the same amount of history on a 10s chain and a 0.09s one
  SUSPECT_LOG_COUNT?: string; // A log count treated as a provider cap rather than a real result; defaults to 10000
  UI_MULTIPLIER_REFRESH_INTERVAL_SECONDS?: string; // How often token UI multipliers are re-read; defaults to 300, zero disables the refresher
  UI_MULTIPLIER_ABSENT_REPROBE_SECONDS?: string; // How often a token without uiMultiplier() is probed again; defaults to 86400
  MULTICALL3_ADDRESS?: `0x${string}`; // Multicall3 used by the refresher; defaults to the canonical 0xcA11bde05977b3631167028862bE2a173976CA11

  CORE_ADDRESS: `0x${string}`;
  POSITIONS_ADDRESS: `0x${string}`;
  ORACLE_ADDRESS: `0x${string}`;
  TWAMM_ADDRESS: `0x${string}`;
  ORDERS_ADDRESS: `0x${string}`;
  INCENTIVES_ADDRESS: `0x${string}`;
  MEV_CAPTURE_ADDRESS: `0x${string}`;
  TOKEN_WRAPPER_FACTORY_ADDRESS: `0x${string}`;

  CORE_V3_ADDRESS: `0x${string}`;
  ORACLE_V3_ADDRESS: `0x${string}`;
  TWAMM_V3_ADDRESS?: `0x${string}`;
  LEGACY_TWAMM_V3_ADDRESS?: `0x${string}`;
  ORDERS_V3_ADDRESS?: `0x${string}`;
  LEGACY_ORDERS_V3_ADDRESS?: `0x${string}`;
  RECOMPILED_ORDERS_V3_ADDRESS?: `0x${string}`;
  INCENTIVES_V3_ADDRESS: `0x${string}`;
  MEV_CAPTURE_V3_ADDRESS: `0x${string}`;
  /** MEVCapture v2.1 extension on the V3 core. Unset: not indexed. */
  MEV_CAPTURE_V21_V3_ADDRESS?: `0x${string}`;
  AUCTIONS_V3_ADDRESS: `0x${string}`;
  BOOSTED_FEES_CONCENTRATED_V3_ADDRESS: `0x${string}`;
  BOOSTED_FEES_STABLESWAP_V3_ADDRESS: `0x${string}`;
  TOKEN_WRAPPER_FACTORY_V3_ADDRESS: `0x${string}`;
  POSITIONS_V3_PROTOCOL_FEE_CONFIGS?: string;
  VE33_V3_ADDRESS?: `0x${string}`;
  VE_TOKEN_V3_ADDRESS?: `0x${string}`;
  VE33_POSITIONS_V3_ADDRESS?: `0x${string}`;
  // Both must match a pin in src/evm/zeroSeedLaunchConfig.ts; see there.
  ZERO_SEED_LAUNCH_ADDRESS?: `0x${string}`;
  ZERO_SEED_LAUNCH_RUNTIME_CODEHASH?: `0x${string}`;
  LIMIT_ORDERS_V3_ADDRESS?: `0x${string}`;
  LIMIT_ORDERS_MANAGER_V3_ADDRESS?: `0x${string}`;
  LIMIT_ORDERS_DEPLOY_BLOCK?: string; // Optional override for the chain's pinned LimitOrders deployment block during startup catch-up
}

interface StarknetConfig extends CommonConfiguration {
  LAUNCHY_SPLIT_CAPTURE?: "1";
  LAUNCHY_STARTUP_PLAN?: string;
  LAUNCHY_STARTUP_SHA256?: string;
  STARKNET_RPC_URL: string;

  CORE_ADDRESS: `0x${string}`;
  POSITIONS_ADDRESS: `0x${string}`;
  NFT_ADDRESS: `0x${string}`;
  TWAMM_ADDRESS: `0x${string}`;
  STAKER_ADDRESS: `0x${string}`;
  GOVERNOR_ADDRESS: `0x${string}`;
  ORACLE_ADDRESS: `0x${string}`;
  LIMIT_ORDERS_ADDRESS: `0x${string}`;
  SPLINE_LIQUIDITY_PROVIDER_ADDRESS: `0x${string}`;

  TOKEN_REGISTRY_ADDRESS: `0x${string}`;
  TOKEN_REGISTRY_V2_ADDRESS: `0x${string}`;
  TOKEN_REGISTRY_V3_ADDRESS: `0x${string}`;
}
