import { numberToHex, type Hex } from "viem";
import {
  makeEthCallKey,
  type LiveEvmFixture,
  type LiveEvmRawLog,
  type LiveStarknetEvent,
  type LiveStarknetFixture,
} from "./envConfig";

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

function parseEvmBlockParam(
  param: unknown,
  head: number,
  finalized: number,
): number | null {
  if (param === "latest" || param === "pending" || param === "safe") {
    return head;
  }
  if (param === "finalized") return finalized;
  if (param === "earliest") return 0;
  if (typeof param === "string") return Number(BigInt(param));
  if (typeof param === "number") return param;
  return null;
}

function addressFilterSet(address?: string | string[]): Set<string> | null {
  if (!address) return null;
  const list = Array.isArray(address) ? address : [address];
  return new Set(list.map((a) => a.toLowerCase()));
}

function topicEntryMatches(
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

function topicsMatch(
  log: LiveEvmRawLog,
  topics?: (string | string[] | null)[],
): boolean {
  if (!topics || topics.length === 0) return true;
  for (let i = 0; i < topics.length; i++) {
    if (!topicEntryMatches(log.topics[i]?.toLowerCase(), topics[i])) {
      return false;
    }
  }
  return true;
}

function filterEvmLogs(
  fixture: LiveEvmFixture,
  filter: {
    fromBlock?: string;
    toBlock?: string;
    address?: string | string[];
    topics?: (string | string[] | null)[];
  },
): LiveEvmRawLog[] {
  const from =
    parseEvmBlockParam(
      filter.fromBlock ?? "0x0",
      fixture.toBlock,
      fixture.toBlock,
    ) ?? 0;
  const to =
    parseEvmBlockParam(
      filter.toBlock ?? "latest",
      fixture.toBlock,
      fixture.toBlock,
    ) ?? fixture.toBlock;
  const addrs = addressFilterSet(filter.address);
  return fixture.logs.filter((log) => {
    const num = Number(BigInt(log.blockNumber));
    if (num < from || num > to) return false;
    if (addrs && !addrs.has(log.address.toLowerCase())) return false;
    return topicsMatch(log, filter.topics);
  });
}

const SYNTHETIC_HASH_MASK = 0x51a7e0000000n;

/** The hash this server gives a block that was not recorded. */
function syntheticHash(blockNumber: number): Hex {
  return numberToHex(BigInt(blockNumber) ^ SYNTHETIC_HASH_MASK, { size: 32 });
}

function evmHash(fixture: LiveEvmFixture, blockNumber: number): Hex {
  return (
    fixture.blocks[String(blockNumber)]?.hash ?? syntheticHash(blockNumber)
  );
}

function starknetHash(fixture: LiveStarknetFixture, blockNumber: number): Hex {
  return (
    fixture.blocks[String(blockNumber)]?.block_hash ??
    syntheticHash(blockNumber)
  );
}

function formatEvmHeader(fixture: LiveEvmFixture, blockNumber: number) {
  const stored = fixture.blocks[String(blockNumber)];
  if (stored) {
    return {
      number: stored.number,
      hash: stored.hash,
      // Unrecorded neighbours have made-up hashes; keep the chain linked.
      parentHash: evmHash(fixture, blockNumber - 1),
      timestamp: stored.timestamp,
      baseFeePerGas: stored.baseFeePerGas,
      transactions: [],
    };
  }
  if (blockNumber < fixture.startingCursor || blockNumber > fixture.toBlock) {
    return null;
  }
  // Empty intermediate chunk boundary block not bearing any Ekubo logs.
  // Deterministic across both runtimes so identical cursor hashes/timestamps
  // are observed while advancing chunk-by-chunk through [fromBlock..toBlock].
  const startHdr = fixture.blocks[String(fixture.startingCursor)];
  const endHdr = fixture.blocks[String(fixture.toBlock)];
  const startTs = startHdr ? Number(BigInt(startHdr.timestamp)) : 0;
  const endTs = endHdr ? Number(BigInt(endHdr.timestamp)) : startTs;
  const span = Math.max(1, fixture.toBlock - fixture.startingCursor);
  const ratio = (blockNumber - fixture.startingCursor) / span;
  const interpTs = Math.floor(startTs + (endTs - startTs) * ratio);
  return {
    number: numberToHex(BigInt(blockNumber)),
    hash: syntheticHash(blockNumber),
    parentHash: evmHash(fixture, blockNumber - 1),
    timestamp: numberToHex(BigInt(interpTs)),
    baseFeePerGas: startHdr?.baseFeePerGas ?? "0x0",
    transactions: [],
  };
}

function extractBlockHashParam(blockSpec: unknown): string {
  if (
    typeof blockSpec === "object" &&
    blockSpec !== null &&
    "blockHash" in blockSpec
  ) {
    return String(blockSpec.blockHash).toLowerCase();
  }
  return "";
}

function handleEvmCall(
  fixture: LiveEvmFixture,
  msg: JsonRpcReq,
  missingCalls: string[],
): Response {
  const call = (msg.params?.[0] ?? {}) as { to?: string; data?: string };
  const blockHash = extractBlockHashParam(msg.params?.[1]);
  const key = makeEthCallKey(blockHash, call.to ?? "", call.data ?? "");
  const result = fixture.ethCalls[key];
  if (result === undefined) {
    missingCalls.push(key);
    return rpcError(msg.id, -32000, `Missing recorded eth_call: ${key}`);
  }
  return rpcResult(msg.id, result);
}

function handleEvmSingle(
  fixture: LiveEvmFixture,
  msg: JsonRpcReq,
  missingCalls: string[],
): Response {
  switch (msg.method) {
    case "eth_chainId":
      return rpcResult(msg.id, numberToHex(BigInt(fixture.chainId)));
    case "eth_blockNumber":
      return rpcResult(msg.id, numberToHex(BigInt(fixture.toBlock)));
    case "eth_getBlockByNumber": {
      const num = parseEvmBlockParam(
        msg.params?.[0],
        fixture.toBlock,
        fixture.toBlock,
      );
      if (num === null) return rpcResult(msg.id, null);
      return rpcResult(msg.id, formatEvmHeader(fixture, num));
    }
    case "eth_getLogs": {
      const filter = (msg.params?.[0] ?? {}) as {
        fromBlock?: string;
        toBlock?: string;
        address?: string | string[];
        topics?: (string | string[] | null)[];
      };
      return rpcResult(msg.id, filterEvmLogs(fixture, filter));
    }
    case "eth_call":
      return handleEvmCall(fixture, msg, missingCalls);
    default:
      return rpcError(msg.id, -32601, `Unsupported EVM method ${msg.method}`);
  }
}

function findStarknetBlockByHash(
  hashHex: string,
  fixture: LiveStarknetFixture,
): number | null {
  const target = BigInt(hashHex);
  for (const [k, hdr] of Object.entries(fixture.blocks)) {
    if (BigInt(hdr.block_hash) === target) return Number(k);
  }
  const recovered = target ^ SYNTHETIC_HASH_MASK;
  const num = Number(recovered);
  if (
    Number.isSafeInteger(num) &&
    num >= fixture.startingCursor &&
    num <= fixture.toBlock
  ) {
    return num;
  }
  return null;
}

function parseStarknetBlockRef(
  ref: unknown,
  fixture: LiveStarknetFixture,
): number | null {
  if (ref === "latest" || ref === "l1_accepted") return fixture.toBlock;
  if (typeof ref === "object" && ref !== null) {
    if ("block_number" in ref && typeof ref.block_number === "number") {
      return ref.block_number;
    }
    if ("block_hash" in ref && typeof ref.block_hash === "string") {
      return findStarknetBlockByHash(ref.block_hash, fixture);
    }
  }
  return null;
}

function matchesStarknetKeys(
  event: LiveStarknetEvent,
  keys?: (string[] | null)[],
): boolean {
  if (!keys || keys.length === 0) return true;
  for (let i = 0; i < keys.length; i++) {
    const allowed = keys[i];
    if (!allowed || allowed.length === 0) continue;
    const actual = event.keys[i];
    if (!actual) return false;
    const actualFelt = BigInt(actual);
    if (!allowed.some((cand) => BigInt(cand) === actualFelt)) return false;
  }
  return true;
}

interface StarknetEventsReq {
  from_block?: unknown;
  to_block?: unknown;
  address?: string;
  keys?: (string[] | null)[];
  chunk_size?: number;
  continuation_token?: string;
}

function filterStarknetEvents(
  fixture: LiveStarknetFixture,
  req: StarknetEventsReq,
): LiveStarknetEvent[] {
  const from =
    parseStarknetBlockRef(req.from_block, fixture) ?? fixture.fromBlock;
  const to = parseStarknetBlockRef(req.to_block, fixture) ?? fixture.toBlock;
  const addrFelt = req.address ? BigInt(req.address) : null;

  return fixture.events.filter((ev) => {
    if (ev.block_number < from || ev.block_number > to) return false;
    if (addrFelt !== null && BigInt(ev.from_address) !== addrFelt) return false;
    return matchesStarknetKeys(ev, req.keys);
  });
}

function handleStarknetGetEvents(
  fixture: LiveStarknetFixture,
  msg: JsonRpcReq,
  forcedPageSize: number,
  pageStats: { requests: number; paginatedResponses: number },
): Response {
  const req = (msg.params?.[0] ?? {}) as StarknetEventsReq;
  const matched = filterStarknetEvents(fixture, req);
  const requestedChunk = req.chunk_size ?? forcedPageSize;
  const pageSize = Math.max(1, Math.min(requestedChunk, forcedPageSize));
  const offset = req.continuation_token ? Number(req.continuation_token) : 0;
  const slice = matched.slice(offset, offset + pageSize);
  const nextOffset = offset + slice.length;
  const hasMore = nextOffset < matched.length;
  pageStats.requests++;
  if (hasMore || offset > 0) pageStats.paginatedResponses++;

  return rpcResult(msg.id, {
    events: slice,
    continuation_token: hasMore ? String(nextOffset) : null,
  });
}

function syntheticStarknetHeader(fixture: LiveStarknetFixture, num: number) {
  const startHdr = fixture.blocks[String(fixture.startingCursor)];
  const endHdr = fixture.blocks[String(fixture.toBlock)];
  const startTs = startHdr?.timestamp ?? 0;
  const endTs = endHdr?.timestamp ?? startTs;
  const span = Math.max(1, fixture.toBlock - fixture.startingCursor);
  const interpTs = Math.floor(
    startTs + ((endTs - startTs) * (num - fixture.startingCursor)) / span,
  );
  return {
    block_number: num,
    block_hash: syntheticHash(num),
    parent_hash: starknetHash(fixture, num - 1),
    timestamp: interpTs,
    l2_gas_price: startHdr?.l2_gas_price,
    transactions: [],
  };
}

function handleStarknetGetBlock(
  fixture: LiveStarknetFixture,
  msg: JsonRpcReq,
): Response {
  const num = parseStarknetBlockRef(msg.params?.[0], fixture);
  if (num === null) return rpcError(msg.id, 24, "Block not found");
  const header = fixture.blocks[String(num)];
  if (header) {
    return rpcResult(msg.id, {
      ...header,
      parent_hash: starknetHash(fixture, num - 1),
    });
  }
  if (num < fixture.startingCursor || num > fixture.toBlock) {
    return rpcError(msg.id, 24, "Block not found");
  }
  return rpcResult(msg.id, syntheticStarknetHeader(fixture, num));
}

function handleStarknetGetClassHash(
  fixture: LiveStarknetFixture,
  msg: JsonRpcReq,
): Response {
  const addr = typeof msg.params?.[1] === "string" ? msg.params[1] : "";
  const key = `${JSON.stringify(msg.params?.[0])}:${BigInt(addr || "0").toString()}`;
  const cls = fixture.classHashes[key];
  if (!cls) return rpcError(msg.id, 20, "Contract not found");
  return rpcResult(msg.id, cls);
}

function handleStarknetSingle(
  fixture: LiveStarknetFixture,
  msg: JsonRpcReq,
  forcedPageSize: number,
  pageStats: { requests: number; paginatedResponses: number },
): Response {
  switch (msg.method) {
    case "starknet_specVersion":
      return rpcResult(msg.id, fixture.specVersion);
    case "starknet_chainId":
      return rpcResult(msg.id, `0x${BigInt(fixture.chainId).toString(16)}`);
    case "starknet_getBlockWithTxHashes":
      return handleStarknetGetBlock(fixture, msg);
    case "starknet_getEvents":
      return handleStarknetGetEvents(fixture, msg, forcedPageSize, pageStats);
    case "starknet_getClassHashAt":
      return handleStarknetGetClassHash(fixture, msg);
    default:
      return rpcError(
        msg.id,
        -32601,
        `Unsupported Starknet method ${msg.method}`,
      );
  }
}

export class LiveReplayServer {
  private server: {
    port?: number;
    stop(closeActiveConnections?: boolean): void;
  } | null = null;
  readonly evmFixtures = new Map<string, LiveEvmFixture>();
  readonly starknetFixtures = new Map<string, LiveStarknetFixture>();
  readonly missingEthCalls: string[] = [];
  readonly rpcHitCounts = new Map<string, number>();
  readonly starknetPageStats = { requests: 0, paginatedResponses: 0 };
  starknetPageSize = 37;

  registerEvm(path: string, fixture: LiveEvmFixture): void {
    this.evmFixtures.set(path, fixture);
  }

  registerStarknet(path: string, fixture: LiveStarknetFixture): void {
    this.starknetFixtures.set(path, fixture);
  }

  resetStats(): void {
    this.rpcHitCounts.clear();
    this.starknetPageStats.requests = 0;
    this.starknetPageStats.paginatedResponses = 0;
    this.missingEthCalls.length = 0;
  }

  start(): string {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.dispatch(req),
    });
    return this.baseUrl;
  }

  get baseUrl(): string {
    if (!this.server) throw new Error("LiveReplayServer not started");
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  private async dispatch(req: Request): Promise<Response> {
    if (req.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    const path = new URL(req.url).pathname;
    this.rpcHitCounts.set(path, (this.rpcHitCounts.get(path) ?? 0) + 1);

    const evmFixture = this.evmFixtures.get(path);
    if (evmFixture) {
      const payload = await req.json();
      if (Array.isArray(payload)) {
        const items = await Promise.all(
          payload.map((msg) =>
            handleEvmSingle(
              evmFixture,
              msg as JsonRpcReq,
              this.missingEthCalls,
            ).json(),
          ),
        );
        return Response.json(items);
      }
      return handleEvmSingle(
        evmFixture,
        payload as JsonRpcReq,
        this.missingEthCalls,
      );
    }

    const snFixture = this.starknetFixtures.get(path);
    if (snFixture) {
      const msg = (await req.json()) as JsonRpcReq;
      return handleStarknetSingle(
        snFixture,
        msg,
        this.starknetPageSize,
        this.starknetPageStats,
      );
    }

    return new Response(`not found: ${path}`, { status: 404 });
  }
}
