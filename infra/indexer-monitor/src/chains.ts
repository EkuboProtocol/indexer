import type { EndpointChain, Expected } from "./status";

/**
 * The public API and quoter chains the cron probes, by chain ID, with the
 * workstation endpoint monitor's names (its `DEFAULT_CHAINS`). The same 15
 * chains as below.
 */
const ENDPOINT_CHAINS: EndpointChain[] = [
  { chainId: "1", name: "eth" },
  { chainId: "8453", name: "base" },
  { chainId: "42161", name: "arb" },
  { chainId: "4663", name: "rhc" },
  { chainId: "23448594291968334", name: "starknet" },
  { chainId: "4326", name: "megaeth" },
  { chainId: "143", name: "monad" },
  { chainId: "10", name: "opt" },
  { chainId: "56", name: "bsc" },
  { chainId: "100", name: "gnosis" },
  { chainId: "130", name: "unichain" },
  { chainId: "137", name: "polygon" },
  { chainId: "480", name: "worldchain" },
  { chainId: "57073", name: "ink" },
  { chainId: "99901", name: "elysium" },
];

/**
 * The chains the monitor must report on: the 15 production indexer workers.
 * Head-lag names are those of `HEAD_LAG_CHAINS`; event-gap names are the
 * `GAP_MONITOR_CHAINS` labels (`starknet/` marks Starknet). A chain the report
 * leaves out shows up as missing telemetry, so a configuration that drops a
 * chain cannot pass silently. Change this list with `.do/app.yaml`.
 */
export const EXPECTED: Expected = {
  headChains: [
    "eth",
    "optimism",
    "bsc",
    "gnosis",
    "unichain",
    "polygon",
    "monad",
    "worldchain",
    "megaeth",
    "rhc",
    "base",
    "arbitrum",
    "ink",
    "elysium",
    "starknet",
  ],
  gapChains: [
    "mainnet",
    "base-mainnet",
    "arb-mainnet",
    "opt-mainnet",
    "polygon-mainnet",
    "gnosis-mainnet",
    "unichain-mainnet",
    "worldchain-mainnet",
    "ink-mainnet",
    "megaeth",
    "rhc-mainnet",
    "monad",
    "bsc-mainnet",
    "starknet/mainnet",
    "elysium-mainnet",
  ],
  endpointChains: ENDPOINT_CHAINS,
};

/**
 * The canary's isolated state expects one chain of each reported kind. It has
 * no cron, so it probes no endpoints and expects none.
 */
export const CANARY_EXPECTED: Expected = {
  headChains: ["canary"],
  gapChains: ["canary"],
  endpointChains: [],
};
