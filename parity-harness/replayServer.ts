import { numberToHex, type Address, type Hex } from "viem";
import type { RawLog } from "../src/evm/logStream";
import type { ScenarioAFixture } from "./fixtures/evmScenarioA";
import type {
  ScenarioBFixture,
  ScenarioCFixture,
  SimpleEvmBlock,
} from "./fixtures/evmScenarioBC";
import type { StarknetFixture } from "./fixtures/starknetScenarioD";
import {
  buildChainlinkMulticallResponse,
  buildMonitorGapBlockLogs,
  CHAINLINK_FEED_EXCL,
  CHAINLINK_FEED_WBTC,
  FIXED_CG_UPDATED_AT,
  PRICE_SYNC_EXCLUDED,
  PRICE_SYNC_USDC,
  PRICE_SYNC_WBTC,
  PRICE_SYNC_WETH,
} from "./fixtures/priceSyncAndMonitorE";

export interface RecordedReport {
  path: string;
  auth: string | null;
  body: unknown;
}

export interface MonitorRpcConfig {
  cleanHead: number;
  cleanHash: Hex;
  gapBlock: number;
  gapHash: Hex;
  gapHead: number;
}

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: unknown[];
}

function rpcResult(
  id: string | number | null | undefined,
  result: unknown,
): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? 1, result });
}

function rpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: id ?? 1,
    error: { code, message },
  });
}

function parseBlockNumParam(
  p: unknown,
  head: number,
  finalized: number,
): number | null {
  if (p === "latest" || p === "pending" || p === "safe") return head;
  if (p === "finalized") return finalized;
  if (p === "earliest") return 0;
  if (typeof p === "string") return Number(BigInt(p));
  if (typeof p === "number") return p;
  return null;
}

function formatBlockHeader(block: {
  number: number;
  hash: Hex;
  timestamp: number;
  baseFeePerGas: bigint;
}) {
  return {
    number: numberToHex(BigInt(block.number)),
    hash: block.hash,
    parentHash: numberToHex(BigInt(Math.max(0, block.number - 1)), {
      size: 32,
    }),
    timestamp: numberToHex(BigInt(block.timestamp)),
    baseFeePerGas: numberToHex(block.baseFeePerGas),
    transactions: [],
  };
}

function normalizeAddressSet(address?: string | string[]): Set<string> | null {
  if (!address) return null;
  const list = Array.isArray(address) ? address : [address];
  return new Set(list.map((a) => a.toLowerCase()));
}

function matchesTopicFilter(
  actual: string | undefined,
  expected: string | string[] | null | undefined,
): boolean {
  if (expected === null || expected === undefined) return true;
  if (Array.isArray(expected)) {
    return (
      actual !== undefined &&
      expected.some((entry) => entry.toLowerCase() === actual)
    );
  }
  return actual === expected.toLowerCase();
}

function matchesAllTopics(
  log: RawLog,
  topics?: (string | string[] | null)[],
): boolean {
  if (!topics || topics.length === 0) return true;
  for (let i = 0; i < topics.length; i++) {
    if (!matchesTopicFilter(log.topics[i]?.toLowerCase(), topics[i])) {
      return false;
    }
  }
  return true;
}

function filterLogs(
  blocks: Map<number, { logs: RawLog[] }>,
  filter: {
    fromBlock?: string;
    toBlock?: string;
    address?: string | string[];
    topics?: (string | string[] | null)[];
  },
  head: number,
  finalized: number,
): RawLog[] {
  const from =
    parseBlockNumParam(filter.fromBlock ?? "0x0", head, finalized) ?? 0;
  const to =
    parseBlockNumParam(filter.toBlock ?? "latest", head, finalized) ?? head;
  const wantedAddresses = normalizeAddressSet(filter.address);
  const out: RawLog[] = [];
  const nums = [...blocks.keys()]
    .filter((n) => n >= from && n <= to)
    .sort((a, b) => a - b);
  for (const n of nums) {
    for (const log of blocks.get(n)!.logs) {
      if (wantedAddresses && !wantedAddresses.has(log.address.toLowerCase())) {
        continue;
      }
      if (!matchesAllTopics(log, filter.topics)) continue;
      out.push(log);
    }
  }
  return out;
}

function parseBlockRange(
  filter: { fromBlock?: string; toBlock?: string },
  head: number,
  finalized: number,
): { from: number; to: number } {
  const from =
    parseBlockNumParam(filter.fromBlock ?? "0x0", head, finalized) ?? 0;
  const to =
    parseBlockNumParam(filter.toBlock ?? "latest", head, finalized) ?? head;
  return { from, to };
}

function buildChainlinkCatalogResponse(): Response {
  return Response.json([
    {
      proxyAddress: CHAINLINK_FEED_WBTC,
      heartbeat: 3600,
      path: "btc-usd",
      docs: {
        baseAsset: "WBTC",
        quoteAsset: "USD",
        deliveryChannelCode: "DF",
        productType: "Price",
        productTypeCode: "RefPrice",
        assetClass: "Crypto",
      },
    },
    {
      proxyAddress: CHAINLINK_FEED_EXCL,
      heartbeat: 3600,
      path: "excl-usd",
      docs: {
        baseAsset: "EXCL",
        quoteAsset: "USD",
        deliveryChannelCode: "DF",
        productType: "Price",
        productTypeCode: "RefPrice",
        assetClass: "Crypto",
      },
    },
  ]);
}

function buildQuoterResponse(path: string): Response {
  const parts = path.split("/").filter(Boolean);
  const target = parts[parts.length - 1]?.toLowerCase() ?? "";
  if (BigInt(target) === BigInt(PRICE_SYNC_WETH)) {
    // 1000 USDC buys 0.5 WETH -> $2000/WETH
    return Response.json({
      total_calculated: (-500_000_000_000_000_000n).toString(),
      price_impact: 0.001,
    });
  }
  if (BigInt(target) === BigInt(PRICE_SYNC_USDC)) {
    return Response.json({
      total_calculated: (-1_000_000_000n).toString(),
      price_impact: 0,
    });
  }
  return Response.json({ total_calculated: "0", price_impact: 1 });
}

function buildCoinGeckoTokenPriceResponse(path: string): Response {
  if (path.split("/").pop() !== "ethereum") {
    return Response.json({});
  }
  return Response.json({
    [PRICE_SYNC_USDC.toLowerCase()]: {
      usd: 1.0,
      last_updated_at: FIXED_CG_UPDATED_AT,
    },
    [PRICE_SYNC_WETH.toLowerCase()]: {
      usd: 2050.25,
      last_updated_at: FIXED_CG_UPDATED_AT,
    },
    [PRICE_SYNC_WBTC.toLowerCase()]: {
      usd: 95100.5,
      last_updated_at: FIXED_CG_UPDATED_AT,
    },
    [PRICE_SYNC_EXCLUDED.toLowerCase()]: {
      usd: 42.0,
      last_updated_at: FIXED_CG_UPDATED_AT,
    },
  });
}

function buildSushiSwapResponse(path: string): Response {
  if (path.split("/").pop() !== "1") {
    return Response.json({});
  }
  return Response.json({
    "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": 2050.0,
    [PRICE_SYNC_USDC.toLowerCase()]: 1.0001,
    [PRICE_SYNC_WETH.toLowerCase()]: 2049.75,
  });
}

function resolveMonitorBlockHash(
  num: number,
  targetHead: number,
  headHash: Hex,
  gapBlock?: number,
  gapHash?: Hex,
): Hex {
  if (num === targetHead) return headHash;
  if (gapBlock !== undefined && gapHash !== undefined && num === gapBlock) {
    return gapHash;
  }
  return numberToHex(BigInt(num), { size: 32 });
}

function filterMonitorGapLogs(
  filter: {
    fromBlock?: string;
    toBlock?: string;
    address?: string | string[];
  },
  gapBlock: number,
  gapHead: number,
  gapLogs: ReturnType<typeof buildMonitorGapBlockLogs>,
) {
  const { from, to } = parseBlockRange(filter, gapHead, gapHead);
  if (from > gapBlock || to < gapBlock) return [];
  const addrs = normalizeAddressSet(filter.address);
  return gapLogs.filter((l) => !addrs || addrs.has(l.address.toLowerCase()));
}

function parseBlockIdNumber(blockId: unknown, head: number): number | null {
  if (blockId === "latest" || blockId === "l1_accepted") return head;
  if (
    typeof blockId === "object" &&
    blockId !== null &&
    "block_number" in blockId
  ) {
    return Number((blockId as { block_number: number }).block_number);
  }
  return null;
}

function filterEventsInRange(
  events: StarknetFixture["eventPages"][number] | undefined,
  from: number,
  to: number,
) {
  return (events ?? []).filter(
    (e) => e.block_number >= from && e.block_number <= to,
  );
}

function selectStarknetEventPage(
  eventPages: StarknetFixture["eventPages"],
  req: {
    from_block?: { block_number?: number };
    to_block?: { block_number?: number };
    continuation_token?: string;
  },
  fallbackTo: number,
) {
  const from = req.from_block?.block_number ?? 0;
  const to = req.to_block?.block_number ?? fallbackTo;
  const pageIndex = req.continuation_token === "page-2" ? 1 : 0;
  const events = filterEventsInRange(eventPages[pageIndex], from, to);
  const hasNext =
    pageIndex === 0 && filterEventsInRange(eventPages[1], from, to).length > 0;
  return { events, continuation_token: hasNext ? "page-2" : null };
}

export class ReplayServer {
  private server: {
    port?: number;
    stop(closeActiveConnections?: boolean): void;
  } | null = null;
  readonly reports: RecordedReport[] = [];
  readonly hits = new Map<string, number>();

  private scenarioBStep: 1 | 2 = 1;
  private scenarioCFailPrimary = true;
  private scenarioCPrimaryFailedOnce = false;
  private monitorConfig: MonitorRpcConfig = {
    cleanHead: 26_600_500,
    cleanHash: numberToHex(0xe500n, { size: 32 }),
    gapBlock: 40_203_601,
    gapHash: numberToHex(0xf601n, { size: 32 }),
    gapHead: 40_203_602,
  };

  constructor(
    readonly scenarioA: ScenarioAFixture,
    readonly scenarioB: ScenarioBFixture,
    readonly scenarioC: ScenarioCFixture,
    readonly scenarioD: StarknetFixture,
  ) {}

  get baseUrl(): string {
    if (!this.server) throw new Error("ReplayServer not started");
    return `http://127.0.0.1:${this.server.port}`;
  }

  setScenarioBStep(step: 1 | 2): void {
    this.scenarioBStep = step;
  }

  resetScenarioC(): void {
    this.scenarioCFailPrimary = true;
    this.scenarioCPrimaryFailedOnce = false;
  }

  setScenarioCFailPrimary(fail: boolean): void {
    this.scenarioCFailPrimary = fail;
  }

  get scenarioCPrimaryTriggeredFailure(): boolean {
    return this.scenarioCPrimaryFailedOnce;
  }

  setMonitorConfig(cfg: MonitorRpcConfig): void {
    this.monitorConfig = cfg;
  }

  clearReports(): void {
    this.reports.length = 0;
  }

  hitCount(prefix: string): number {
    let total = 0;
    for (const [k, v] of this.hits.entries()) {
      if (k.startsWith(prefix)) total += v;
    }
    return total;
  }

  start(): string {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => this.dispatch(req),
    });
    return this.baseUrl;
  }

  private async dispatch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    this.hits.set(path, (this.hits.get(path) ?? 0) + 1);

    const isPost = req.method === "POST";
    const core = await this.dispatchCoreRoute(path, req, isPost);
    if (core) return core;

    const priceSync = await this.dispatchPriceSyncRoute(path, req, isPost);
    if (priceSync) return priceSync;

    if (isPost) {
      const monitor = await this.dispatchMonitorRoute(path, req);
      if (monitor) return monitor;
    }

    return new Response(`not found: ${path}`, { status: 404 });
  }

  private async dispatchCoreRoute(
    path: string,
    req: Request,
    isPost: boolean,
  ): Promise<Response | null> {
    if (!isPost) return null;
    if (path === "/report") {
      const body = await req.json();
      this.reports.push({
        path,
        auth: req.headers.get("authorization"),
        body,
      });
      return new Response(null, { status: 202 });
    }
    if (path === "/evm/a") {
      const payload = await req.json();
      return this.handleEvmRpcBatch(payload, (msg) =>
        this.handleScenarioA(msg),
      );
    }
    if (path === "/evm/b") return this.handleScenarioBRequest(req);
    if (path === "/evm/c/rpc1") return this.handleScenarioCPrimaryRequest(req);
    if (path === "/evm/c/rpc2") return this.handleScenarioCBackupRequest(req);
    if (path === "/starknet/d1") {
      return this.handleStarknetD1((await req.json()) as JsonRpcReq);
    }
    if (path === "/starknet/d2") {
      return this.handleStarknetD2((await req.json()) as JsonRpcReq);
    }
    return null;
  }

  private async handleScenarioBRequest(req: Request): Promise<Response> {
    const payload = await req.json();
    const isStep1 = this.scenarioBStep === 1;
    const blocks = isStep1
      ? this.scenarioB.step1Blocks
      : this.scenarioB.step2Blocks;
    const head = isStep1 ? 103 : 104;
    const fin = isStep1
      ? this.scenarioB.step1Finalized
      : this.scenarioB.step2Finalized;
    return this.handleEvmRpcBatch(payload, (msg) =>
      this.handleSimpleEvm(msg, this.scenarioB.chainId, blocks, head, fin),
    );
  }

  private async handleScenarioCPrimaryRequest(req: Request): Promise<Response> {
    const payload = await req.json();
    const msgs: JsonRpcReq[] = Array.isArray(payload) ? payload : [payload];
    const hits201 = msgs.some((m) => {
      if (m.method !== "eth_getLogs") return false;
      const filter = (m.params?.[0] ?? {}) as {
        fromBlock?: string;
        toBlock?: string;
      };
      const { from, to } = parseBlockRange(filter, 202, 201);
      return from <= 201 && to >= 201;
    });
    if (this.scenarioCFailPrimary && hits201) {
      this.scenarioCPrimaryFailedOnce = true;
      return new Response("upstream unavailable", { status: 503 });
    }
    return this.handleEvmRpcBatch(payload, (msg) =>
      this.handleSimpleEvm(
        msg,
        this.scenarioC.chainId,
        this.scenarioC.blocks,
        202,
        this.scenarioC.finalized,
      ),
    );
  }

  private async handleScenarioCBackupRequest(req: Request): Promise<Response> {
    const payload = await req.json();
    return this.handleEvmRpcBatch(payload, (msg) =>
      this.handleSimpleEvm(
        msg,
        this.scenarioC.chainId,
        this.scenarioC.blocks,
        202,
        this.scenarioC.finalized,
      ),
    );
  }

  private async dispatchPriceSyncRoute(
    path: string,
    req: Request,
    isPost: boolean,
  ): Promise<Response | null> {
    if (path === "/price-sync/chainlink-catalog") {
      return buildChainlinkCatalogResponse();
    }
    if (path === "/price-sync/chainlink-rpc" && isPost) {
      const payload = await req.json();
      return this.handleEvmRpcBatch(payload, (msg) =>
        this.handleChainlinkRpc(msg),
      );
    }
    if (path.startsWith("/price-sync/quoter/")) {
      return buildQuoterResponse(path);
    }
    if (path.startsWith("/price-sync/coingecko/simple/token_price/")) {
      return buildCoinGeckoTokenPriceResponse(path);
    }
    if (path === "/price-sync/coingecko/simple/price") {
      return Response.json({
        ethereum: { usd: 2050.0 },
        binancecoin: { usd: 600.0 },
        xdai: { usd: 1.0 },
        "polygon-ecosystem-token": { usd: 0.5 },
        monad: { usd: 1.2 },
        hyperliquid: { usd: 20.0 },
      });
    }
    if (path === "/price-sync/coingecko/key") {
      return Response.json({
        plan: "Analyst",
        monthly_call_credit: 500_000,
        current_total_monthly_calls: 50_000,
        current_remaining_monthly_calls: 450_000,
      });
    }
    if (path.startsWith("/price-sync/sushiswap/price/v1/")) {
      return buildSushiSwapResponse(path);
    }
    return null;
  }

  private handleChainlinkRpc(msg: JsonRpcReq): Response {
    if (msg.method === "eth_chainId") return rpcResult(msg.id, "0x1");
    if (msg.method === "eth_call") {
      const call = (msg.params?.[0] ?? {}) as { to?: string; data?: Hex };
      if (call.data) {
        return rpcResult(msg.id, buildChainlinkMulticallResponse(call.data));
      }
    }
    return rpcResult(msg.id, "0x");
  }

  private async dispatchMonitorRoute(
    path: string,
    req: Request,
  ): Promise<Response | null> {
    if (path === "/monitor/rpc/clean") {
      const payload = await req.json();
      const { cleanHead, cleanHash } = this.monitorConfig;
      const nowSec = Math.floor(Date.now() / 1000) - 5;
      return this.handleEvmRpcBatch(payload, (msg) =>
        this.handleMonitorCleanRpc(msg, cleanHead, cleanHash, nowSec),
      );
    }
    if (path === "/monitor/rpc/gap") {
      const payload = await req.json();
      const { gapBlock, gapHash, gapHead } = this.monitorConfig;
      const nowSec = Math.floor(Date.now() / 1000) - 5;
      const headHash = numberToHex(0xf602n, { size: 32 });
      const gapLogs = buildMonitorGapBlockLogs(gapBlock, gapHash, nowSec - 12);
      return this.handleEvmRpcBatch(payload, (msg) =>
        this.handleMonitorGapRpc(
          msg,
          gapBlock,
          gapHash,
          gapHead,
          headHash,
          nowSec,
          gapLogs,
        ),
      );
    }
    return null;
  }

  private handleMonitorCleanRpc(
    msg: JsonRpcReq,
    cleanHead: number,
    cleanHash: Hex,
    nowSec: number,
  ): Response {
    if (msg.method === "eth_chainId") return rpcResult(msg.id, "0x1");
    if (msg.method === "eth_getBlockByNumber") {
      const num =
        parseBlockNumParam(msg.params?.[0], cleanHead, cleanHead) ?? cleanHead;
      return rpcResult(
        msg.id,
        formatBlockHeader({
          number: num,
          hash: resolveMonitorBlockHash(num, cleanHead, cleanHash),
          timestamp: nowSec - Math.max(0, cleanHead - num) * 12,
          baseFeePerGas: 1_000_000_000n,
        }),
      );
    }
    if (msg.method === "eth_getLogs") return rpcResult(msg.id, []);
    return rpcResult(msg.id, "0x");
  }

  private handleMonitorGapRpc(
    msg: JsonRpcReq,
    gapBlock: number,
    gapHash: Hex,
    gapHead: number,
    headHash: Hex,
    nowSec: number,
    gapLogs: ReturnType<typeof buildMonitorGapBlockLogs>,
  ): Response {
    if (msg.method === "eth_chainId") {
      return rpcResult(msg.id, numberToHex(8453n));
    }
    if (msg.method === "eth_getBlockByNumber") {
      const num =
        parseBlockNumParam(msg.params?.[0], gapHead, gapHead) ?? gapHead;
      return rpcResult(
        msg.id,
        formatBlockHeader({
          number: num,
          hash: resolveMonitorBlockHash(
            num,
            gapHead,
            headHash,
            gapBlock,
            gapHash,
          ),
          timestamp: nowSec - Math.max(0, gapHead - num) * 12,
          baseFeePerGas: 1_000_000_000n,
        }),
      );
    }
    if (msg.method === "eth_getLogs") {
      const filter = (msg.params?.[0] ?? {}) as {
        fromBlock?: string;
        toBlock?: string;
        address?: string | string[];
      };
      return rpcResult(
        msg.id,
        filterMonitorGapLogs(filter, gapBlock, gapHead, gapLogs),
      );
    }
    return rpcResult(msg.id, "0x");
  }

  private async handleEvmRpcBatch(
    payload: unknown,
    handler: (msg: JsonRpcReq) => Response,
  ): Promise<Response> {
    if (Array.isArray(payload)) {
      const results = await Promise.all(
        payload.map(async (item) => await handler(item as JsonRpcReq).json()),
      );
      return Response.json(results);
    }
    return handler(payload as JsonRpcReq);
  }

  private handleScenarioAEthCall(msg: JsonRpcReq): Response {
    const call = (msg.params?.[0] ?? {}) as { to?: Address; data?: Hex };
    const blockSpec = msg.params?.[1];
    const blockHash =
      typeof blockSpec === "object" &&
      blockSpec !== null &&
      "blockHash" in blockSpec
        ? String((blockSpec as { blockHash: string }).blockHash).toLowerCase()
        : "";
    const key = `${blockHash}:${(call.to ?? "").toLowerCase()}:${(call.data ?? "").toLowerCase()}`;
    const result = this.scenarioA.ethCalls.get(key);
    if (!result) {
      return rpcError(msg.id, -32000, `Missing scripted eth_call: ${key}`);
    }
    return rpcResult(msg.id, result);
  }

  private handleScenarioA(msg: JsonRpcReq): Response {
    const f = this.scenarioA;
    if (msg.method === "eth_call") {
      return this.handleScenarioAEthCall(msg);
    }
    return this.handleSimpleEvm(
      msg,
      f.chainId,
      f.blocks,
      f.finalizedBlock,
      f.finalizedBlock,
    );
  }

  private handleSimpleEvm(
    msg: JsonRpcReq,
    chainId: bigint,
    blocks: Map<number, SimpleEvmBlock>,
    head: number,
    finalized: number,
  ): Response {
    switch (msg.method) {
      case "eth_chainId":
        return rpcResult(msg.id, numberToHex(chainId));
      case "eth_blockNumber":
        return rpcResult(msg.id, numberToHex(BigInt(head)));
      case "eth_getBlockByNumber": {
        const num = parseBlockNumParam(msg.params?.[0], head, finalized);
        if (num === null) return rpcResult(msg.id, null);
        const block = blocks.get(num);
        if (!block) return rpcResult(msg.id, null);
        return rpcResult(msg.id, formatBlockHeader(block));
      }
      case "eth_getLogs": {
        const filter = (msg.params?.[0] ?? {}) as {
          fromBlock?: string;
          toBlock?: string;
          address?: string | string[];
          topics?: (string | string[] | null)[];
        };
        return rpcResult(msg.id, filterLogs(blocks, filter, head, finalized));
      }
      default:
        return rpcError(msg.id, -32601, `Unsupported method ${msg.method}`);
    }
  }

  private handleStarknetD1GetBlock(msg: JsonRpcReq): Response {
    const f = this.scenarioD;
    const num = parseBlockIdNumber(msg.params?.[0], f.finalizedBlock);
    const header = num !== null ? f.blocks.get(num) : undefined;
    if (!header) return rpcError(msg.id, 24, "Block not found");
    return rpcResult(msg.id, header);
  }

  private handleStarknetD1GetEvents(msg: JsonRpcReq): Response {
    const f = this.scenarioD;
    const req = (msg.params?.[0] ?? {}) as {
      from_block?: { block_number?: number };
      to_block?: { block_number?: number; block_hash?: string };
      continuation_token?: string;
    };
    return rpcResult(
      msg.id,
      selectStarknetEventPage(f.eventPages, req, f.finalizedBlock),
    );
  }

  private handleStarknetD1GetClassHash(msg: JsonRpcReq): Response {
    const contractAddr = msg.params?.[1];
    if (typeof contractAddr !== "string") {
      return rpcError(msg.id, 20, "Contract not found");
    }
    const cls = this.scenarioD.classHashes.get(BigInt(contractAddr).toString());
    if (!cls) return rpcError(msg.id, 20, "Contract not found");
    return rpcResult(msg.id, cls);
  }

  private handleStarknetD1(msg: JsonRpcReq): Response {
    switch (msg.method) {
      case "starknet_chainId":
        return rpcResult(msg.id, `0x${this.scenarioD.chainId.toString(16)}`);
      case "starknet_getBlockWithTxHashes":
        return this.handleStarknetD1GetBlock(msg);
      case "starknet_getEvents":
        return this.handleStarknetD1GetEvents(msg);
      case "starknet_getClassHashAt":
        return this.handleStarknetD1GetClassHash(msg);
      default:
        return rpcError(
          msg.id,
          -32601,
          `Unsupported Starknet method ${msg.method}`,
        );
    }
  }

  private handleStarknetD2(msg: JsonRpcReq): Response {
    const f = this.scenarioD;
    const head = f.finalizedBlock;
    switch (msg.method) {
      case "starknet_chainId":
        return rpcResult(msg.id, `0x${f.chainId.toString(16)}`);
      case "starknet_getBlockWithTxHashes": {
        const blockId = msg.params?.[0];
        const num =
          blockId === "latest" || blockId === "l1_accepted"
            ? head
            : Number(
                (blockId as { block_number?: number })?.block_number ?? head,
              );
        const header = f.blocks.get(num);
        if (!header) return rpcError(msg.id, 24, "Block not found");
        return rpcResult(msg.id, header);
      }
      case "starknet_getEvents": {
        const ev = f.eventPages[0][0];
        // Deliberately omit transaction_index and event_index (v0.9 response)
        return rpcResult(msg.id, {
          events: [
            {
              from_address: ev.from_address,
              keys: ev.keys,
              data: ev.data,
              block_hash: ev.block_hash,
              block_number: ev.block_number,
              transaction_hash: ev.transaction_hash,
            },
          ],
          continuation_token: null,
        });
      }
      default:
        return rpcError(
          msg.id,
          -32601,
          `Unsupported Starknet method ${msg.method}`,
        );
    }
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }
}
