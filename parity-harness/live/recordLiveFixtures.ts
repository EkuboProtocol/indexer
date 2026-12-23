import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { numberToHex, type Hex } from "viem";
import {
  buildEvmAddressLabelMap,
  buildStarknetAddressLabelMap,
  collectEvmContractAddresses,
  LIVE_FIXTURES_DIR,
  loadEvmNetworkEnv,
  loadStarknetMainnetEnv,
  makeEthCallKey,
  type LiveEvmBlockHeader,
  type LiveEvmFixture,
  type LiveEvmRawLog,
  type LiveStarknetBlockHeader,
  type LiveStarknetEvent,
  type LiveStarknetFixture,
} from "./envConfig";

interface RpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

async function rpcCallWithFallback<T>(
  urls: string[],
  method: string,
  params: unknown[],
  timeoutMs = 25_000,
): Promise<{ url: string; result: T }> {
  let lastError: unknown;
  for (const url of urls) {
    try {
      const result = await singleRpcCall<T>(url, method, params, timeoutMs);
      return { url, result };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `All RPC endpoints failed for ${method}: ${String(lastError)}`,
  );
}

async function singleRpcCall<T>(
  url: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`${url} HTTP ${res.status}`);
  }
  const body = (await res.json()) as RpcResponse<T>;
  if (body.error) {
    throw new Error(
      `${url} ${method} error ${body.error.code}: ${body.error.message}`,
    );
  }
  if (body.result === undefined) {
    throw new Error(`${url} ${method} returned undefined result`);
  }
  return body.result;
}

interface RawEvmBlockHeader {
  number: Hex;
  hash: Hex;
  parentHash: Hex;
  timestamp: Hex;
  baseFeePerGas?: Hex | null;
}

function toFixtureEvmHeader(raw: RawEvmBlockHeader): LiveEvmBlockHeader {
  return {
    number: raw.number,
    hash: raw.hash,
    parentHash: raw.parentHash,
    timestamp: raw.timestamp,
    baseFeePerGas: raw.baseFeePerGas ?? null,
  };
}

function sortEvmLogs(logs: LiveEvmRawLog[]): LiveEvmRawLog[] {
  return [...logs].sort((a, b) => {
    const ba = Number(BigInt(a.blockNumber));
    const bb = Number(BigInt(b.blockNumber));
    if (ba !== bb) return ba - bb;
    return Number(BigInt(a.logIndex)) - Number(BigInt(b.logIndex));
  });
}

function countByLabel(
  items: { key: string }[],
  labelMap: Map<string, string>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const label = labelMap.get(item.key) ?? item.key;
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}

async function fetchEvmLogsChunked(
  urls: string[],
  fromBlock: number,
  toBlock: number,
  addresses: string[],
  addressChunkSize: number,
): Promise<{ url: string; logs: LiveEvmRawLog[] }> {
  const allLogs: LiveEvmRawLog[] = [];
  let usedUrl = urls[0] ?? "";
  for (let i = 0; i < addresses.length; i += addressChunkSize) {
    const chunk = addresses.slice(i, i + addressChunkSize);
    const { url, result } = await rpcCallWithFallback<LiveEvmRawLog[]>(
      urls,
      "eth_getLogs",
      [
        {
          fromBlock: numberToHex(BigInt(fromBlock)),
          toBlock: numberToHex(BigInt(toBlock)),
          address: chunk,
        },
      ],
    );
    usedUrl = url;
    allLogs.push(...result);
  }
  return { url: usedUrl, logs: sortEvmLogs(allLogs) };
}

async function fetchEvmHeaders(
  urls: string[],
  blockNumbers: number[],
): Promise<Record<string, LiveEvmBlockHeader>> {
  const unique = [...new Set(blockNumbers)].sort((a, b) => a - b);
  const blocks: Record<string, LiveEvmBlockHeader> = {};
  const batchSize = 8;
  for (let i = 0; i < unique.length; i += batchSize) {
    const slice = unique.slice(i, i + batchSize);
    const results = await Promise.all(
      slice.map((n) =>
        rpcCallWithFallback<RawEvmBlockHeader>(urls, "eth_getBlockByNumber", [
          numberToHex(BigInt(n)),
          false,
        ]),
      ),
    );
    for (let j = 0; j < slice.length; j++) {
      const n = slice[j];
      const header = results[j]?.result;
      if (n !== undefined && header) {
        blocks[String(n)] = toFixtureEvmHeader(header);
      }
    }
  }
  return blocks;
}

async function fetchMevV21GetConfig(
  urls: string[],
  env: Record<string, string>,
  toBlockHeader: LiveEvmBlockHeader,
): Promise<Record<string, string>> {
  const ext = env.MEV_CAPTURE_V21_V3_ADDRESS;
  if (!ext) return {};
  // Selector for IMEVCaptureV21.getConfig()
  const calldata = "0xc3f909d4";
  try {
    const { result } = await rpcCallWithFallback<string>(urls, "eth_call", [
      { to: ext, data: calldata },
      { blockHash: toBlockHeader.hash },
    ]);
    return { [makeEthCallKey(toBlockHeader.hash, ext, calldata)]: result };
  } catch {
    return {};
  }
}

function buildEvmFixtureEnv(
  rawEnv: Record<string, string>,
  startingCursor: number,
  rangeSize: number,
): Record<string, string> {
  return {
    ...rawEnv,
    STARTING_CURSOR_BLOCK_NUMBER: String(startingCursor),
    GET_LOGS_RANGE_SIZE: String(rangeSize),
  };
}

function buildEvmStats(
  fromBlock: number,
  toBlock: number,
  logs: LiveEvmRawLog[],
  env: Record<string, string>,
  ethCalls: Record<string, string>,
): LiveEvmFixture["stats"] {
  const labelMap = buildEvmAddressLabelMap(env);
  const activeBlocks = new Set(logs.map((l) => Number(BigInt(l.blockNumber))));
  return {
    blockSpan: toBlock - fromBlock + 1,
    activeBlocks: activeBlocks.size,
    totalLogs: logs.length,
    logsByContract: countByLabel(
      logs.map((l) => ({ key: l.address.toLowerCase() })),
      labelMap,
    ),
    ethCallCount: Object.keys(ethCalls).length,
  };
}

async function recordEthereumMainnet(): Promise<LiveEvmFixture> {
  const urls = [
    "https://ethereum-rpc.publicnode.com",
    "https://eth.drpc.org",
    "https://1rpc.io/eth",
  ];
  const rawEnv = loadEvmNetworkEnv("mainnet");
  const addresses = collectEvmContractAddresses(rawEnv);

  const { url: srcUrl, result: finHeader } =
    await rpcCallWithFallback<RawEvmBlockHeader>(urls, "eth_getBlockByNumber", [
      "finalized",
      false,
    ]);
  const toBlock = Number(BigInt(finHeader.number));
  const fromBlock = toBlock - 299;
  const startingCursor = fromBlock - 1;

  console.log(
    `[eth-mainnet] Fetching logs ${fromBlock}..${toBlock} (${addresses.length} contracts) from ${srcUrl}`,
  );
  const { logs } = await fetchEvmLogsChunked(
    urls,
    fromBlock,
    toBlock,
    addresses,
    10,
  );
  const headerNumbers = [
    startingCursor,
    toBlock,
    ...logs.map((l) => Number(BigInt(l.blockNumber))),
  ];
  console.log(
    `[eth-mainnet] Fetched ${logs.length} logs; fetching ${new Set(headerNumbers).size} block headers...`,
  );
  const blocks = await fetchEvmHeaders(urls, headerNumbers);
  const toHeader = blocks[String(toBlock)] ?? toFixtureEvmHeader(finHeader);
  const ethCalls = await fetchMevV21GetConfig(urls, rawEnv, toHeader);

  return {
    chain: "eth-mainnet",
    chainId: rawEnv.CHAIN_ID ?? "1",
    sourceRpcUrl: srcUrl,
    recordedAt: new Date().toISOString(),
    fromBlock,
    toBlock,
    startingCursor,
    env: buildEvmFixtureEnv(rawEnv, startingCursor, 75),
    addresses,
    blocks,
    logs,
    ethCalls,
    stats: buildEvmStats(fromBlock, toBlock, logs, rawEnv, ethCalls),
  };
}

async function scanArbitrumRichWindow(
  urls: string[],
  arbFin: number,
  addresses: string[],
  minLogs: number,
): Promise<{
  url: string;
  fromBlock: number;
  toBlock: number;
  logs: LiveEvmRawLog[];
}> {
  const stepSize = 10_000;
  const maxSteps = 12;
  const collected: LiveEvmRawLog[] = [];
  let earliest = arbFin;
  let usedUrl = urls[0] ?? "";

  for (let step = 0; step < maxSteps; step++) {
    const chunkTo = arbFin - step * stepSize;
    const chunkFrom = chunkTo - stepSize + 1;
    const { url, logs } = await fetchEvmLogsChunked(
      urls,
      chunkFrom,
      chunkTo,
      addresses,
      addresses.length,
    );
    usedUrl = url;
    earliest = chunkFrom;
    collected.push(...logs);
    console.log(
      `[arb-mainnet] Scanned ${chunkFrom}..${chunkTo}: ${logs.length} logs (total=${collected.length})`,
    );
    if (collected.length >= minLogs) break;
  }

  return {
    url: usedUrl,
    fromBlock: earliest,
    toBlock: arbFin,
    logs: sortEvmLogs(collected),
  };
}

async function recordArbitrumMainnet(): Promise<LiveEvmFixture> {
  const urls = ["https://arb1.arbitrum.io/rpc", "https://1rpc.io/arb"];
  const rawEnv = loadEvmNetworkEnv("arb-mainnet");
  const addresses = collectEvmContractAddresses(rawEnv);

  const { result: finHeader } = await rpcCallWithFallback<RawEvmBlockHeader>(
    urls,
    "eth_getBlockByNumber",
    ["finalized", false],
  );
  const arbFin = Number(BigInt(finHeader.number));
  const scanned = await scanArbitrumRichWindow(urls, arbFin, addresses, 60);
  const startingCursor = scanned.fromBlock - 1;
  const headerNumbers = [
    startingCursor,
    scanned.toBlock,
    ...scanned.logs.map((l) => Number(BigInt(l.blockNumber))),
  ];
  console.log(
    `[arb-mainnet] Fetching ${new Set(headerNumbers).size} block headers...`,
  );
  const blocks = await fetchEvmHeaders(urls, headerNumbers);

  return {
    chain: "arb-mainnet",
    chainId: rawEnv.CHAIN_ID ?? "42161",
    sourceRpcUrl: scanned.url,
    recordedAt: new Date().toISOString(),
    fromBlock: scanned.fromBlock,
    toBlock: scanned.toBlock,
    startingCursor,
    env: buildEvmFixtureEnv(rawEnv, startingCursor, 5000),
    addresses,
    blocks,
    logs: scanned.logs,
    ethCalls: {},
    stats: buildEvmStats(
      scanned.fromBlock,
      scanned.toBlock,
      scanned.logs,
      rawEnv,
      {},
    ),
  };
}

async function fetchStarknetContractEvents(
  urls: string[],
  address: string,
  fromBlock: number,
  toBlock: number,
): Promise<LiveStarknetEvent[]> {
  const out: LiveStarknetEvent[] = [];
  let continuationToken: string | undefined;
  let pages = 0;

  do {
    const req: Record<string, unknown> = {
      from_block: { block_number: fromBlock },
      to_block: { block_number: toBlock },
      chunk_size: 200,
      address,
    };
    if (continuationToken) req.continuation_token = continuationToken;
    const { result } = await rpcCallWithFallback<{
      events: LiveStarknetEvent[];
      continuation_token?: string | null;
    }>(urls, "starknet_getEvents", [req]);
    for (const ev of result.events) {
      if (
        typeof ev.transaction_index !== "number" ||
        typeof ev.event_index !== "number"
      ) {
        throw new Error(
          `Starknet v0.10 event missing transaction_index/event_index in block ${ev.block_number}`,
        );
      }
      out.push(ev);
    }
    continuationToken = result.continuation_token ?? undefined;
    pages++;
  } while (continuationToken && pages < 20);

  return out;
}

function sortStarknetEvents(events: LiveStarknetEvent[]): LiveStarknetEvent[] {
  return [...events].sort(
    (a, b) =>
      a.block_number - b.block_number ||
      a.transaction_index - b.transaction_index ||
      a.event_index - b.event_index,
  );
}

async function fetchStarknetHeaders(
  urls: string[],
  blockNumbers: number[],
): Promise<Record<string, LiveStarknetBlockHeader>> {
  const unique = [...new Set(blockNumbers)].sort((a, b) => a - b);
  const blocks: Record<string, LiveStarknetBlockHeader> = {};
  const batchSize = 6;
  for (let i = 0; i < unique.length; i += batchSize) {
    const slice = unique.slice(i, i + batchSize);
    const results = await Promise.all(
      slice.map((n) =>
        rpcCallWithFallback<LiveStarknetBlockHeader>(
          urls,
          "starknet_getBlockWithTxHashes",
          [{ block_number: n }],
        ),
      ),
    );
    for (let j = 0; j < slice.length; j++) {
      const n = slice[j];
      const header = results[j]?.result;
      if (n !== undefined && header) {
        blocks[String(n)] = header;
      }
    }
  }
  return blocks;
}

async function recordStarknetMainnet(): Promise<LiveStarknetFixture> {
  const urls = [
    "https://starknet-rpc.publicnode.com",
    "https://api.zan.top/public/starknet-mainnet/rpc/v0_10",
  ];
  const rawEnv = loadStarknetMainnetEnv();
  const { url: srcUrl, result: specVersion } =
    await rpcCallWithFallback<string>(urls, "starknet_specVersion", []);
  if (!specVersion.startsWith("0.10.")) {
    throw new Error(
      `Expected Starknet v0.10 specVersion, got ${specVersion} from ${srcUrl}`,
    );
  }
  const { result: chainIdHex } = await rpcCallWithFallback<string>(
    urls,
    "starknet_chainId",
    [],
  );
  const { result: finHeader } =
    await rpcCallWithFallback<LiveStarknetBlockHeader>(
      urls,
      "starknet_getBlockWithTxHashes",
      ["l1_accepted"],
    );
  const toBlock = finHeader.block_number;
  const fromBlock = toBlock - 39;
  const startingCursor = fromBlock - 1;

  const contractEntries = Object.entries(rawEnv).filter(
    ([k, v]) => k.endsWith("_ADDRESS") && v.startsWith("0x"),
  );
  console.log(
    `[starknet-mainnet] spec=${specVersion} fetching ${fromBlock}..${toBlock} (${contractEntries.length} contracts) from ${srcUrl}`,
  );

  const allEvents: LiveStarknetEvent[] = [];
  for (const [name, addr] of contractEntries) {
    const evs = await fetchStarknetContractEvents(
      urls,
      addr,
      fromBlock,
      toBlock,
    );
    if (evs.length > 0) {
      console.log(`[starknet-mainnet]   ${name}: ${evs.length} events`);
    }
    allEvents.push(...evs);
  }
  const events = sortStarknetEvents(allEvents);
  const headerNumbers = [
    startingCursor,
    toBlock,
    ...events.map((e) => e.block_number),
  ];
  console.log(
    `[starknet-mainnet] Total ${events.length} events; fetching ${new Set(headerNumbers).size} block headers...`,
  );
  const blocks = await fetchStarknetHeaders(urls, headerNumbers);
  const labelMap = buildStarknetAddressLabelMap(rawEnv);
  const activeBlocks = new Set(events.map((e) => e.block_number));

  return {
    chain: "starknet-mainnet",
    chainId: BigInt(chainIdHex).toString(),
    specVersion,
    sourceRpcUrl: srcUrl,
    recordedAt: new Date().toISOString(),
    fromBlock,
    toBlock,
    startingCursor,
    env: {
      ...rawEnv,
      CHAIN_ID: BigInt(chainIdHex).toString(),
      STARTING_CURSOR_BLOCK_NUMBER: String(startingCursor),
      GET_LOGS_RANGE_SIZE: "20",
    },
    blocks,
    events,
    classHashes: {},
    stats: {
      blockSpan: toBlock - fromBlock + 1,
      activeBlocks: activeBlocks.size,
      totalEvents: events.length,
      eventsByContract: countByLabel(
        events.map((e) => ({ key: BigInt(e.from_address).toString() })),
        labelMap,
      ),
      classHashCount: 0,
    },
  };
}

function saveFixture(name: string, data: unknown): void {
  mkdirSync(LIVE_FIXTURES_DIR, { recursive: true });
  const filePath = resolve(LIVE_FIXTURES_DIR, `${name}.json`);
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  console.log(`Saved ${filePath}`);
}

async function main(): Promise<void> {
  const only = process.argv[2];
  if (!only || only === "eth") {
    const eth = await recordEthereumMainnet();
    console.log("[eth-mainnet] stats:", eth.stats);
    saveFixture("eth-mainnet", eth);
  }
  if (!only || only === "arb") {
    const arb = await recordArbitrumMainnet();
    console.log("[arb-mainnet] stats:", arb.stats);
    saveFixture("arb-mainnet", arb);
  }
  if (!only || only === "starknet") {
    const sn = await recordStarknetMainnet();
    console.log("[starknet-mainnet] stats:", sn.stats);
    saveFixture("starknet-mainnet", sn);
  }
}

await main();
