/** JSON-RPC answers for a recorded or generated chain. */
import { numberToHex, type Hex } from "viem";
import type {
  EvmBlock,
  LiveEvmFixture,
  LiveStarknetFixture,
  RawLog,
  StarknetEvent,
  StarknetFixture,
} from "./fixtures";

export interface RpcRequest {
  id: number | string;
  method: string;
  params?: unknown[];
}

type Answer =
  | { result: unknown }
  | { error: { code: number; message: string } };
export type AnswerRpc = (request: RpcRequest) => Answer | Response;

export interface EvmHeader {
  number: number;
  hash: Hex;
  parentHash: Hex;
  timestamp: Hex;
  baseFeePerGas: Hex | null;
}

/** One replica's view of an EVM chain at one moment. */
export interface EvmView {
  chainId: bigint;
  head: number;
  finalized: number;
  block(number: number): EvmHeader | null;
  logs(from: number, to: number): RawLog[];
  call?(key: string): Hex | undefined;
}

const error = (code: number, message: string): Answer => ({
  error: { code, message },
});

function evmHeight(view: EvmView, tag: unknown): number {
  if (tag === "latest") return view.head;
  if (tag === "finalized") return view.finalized;
  return Number(BigInt(tag as string));
}

interface LogFilter {
  fromBlock: Hex;
  toBlock: Hex;
  address?: string | string[];
  topics?: (string | string[] | null)[];
}

function matches(value: string | undefined, wanted: string | string[]) {
  return [wanted].flat().some((w) => w.toLowerCase() === value?.toLowerCase());
}

function evmLogs(view: EvmView, filter: LogFilter): Answer {
  const from = evmHeight(view, filter.fromBlock);
  const to = evmHeight(view, filter.toBlock);
  // Alchemy refuses a range past its head instead of shortening it.
  if (to > view.head)
    return error(-32602, "block range extends beyond current head block");
  const { address, topics = [] } = filter;
  return {
    result: view
      .logs(from, to)
      .filter(
        (log) =>
          (!address || matches(log.address, address)) &&
          topics.every((t, i) => t === null || matches(log.topics[i], t)),
      ),
  };
}

function evmCall(view: EvmView, params: unknown[]): Answer {
  const [call, block] = params as [
    { to: string; data: string },
    { blockHash: string },
  ];
  const key = `${block.blockHash}:${call.to}:${call.data}`.toLowerCase();
  const result = view.call?.(key);
  return result === undefined
    ? error(-32000, `No recorded eth_call: ${key}`)
    : { result };
}

export function answerEvm(view: EvmView, request: RpcRequest): Answer {
  const params = request.params ?? [];
  switch (request.method) {
    case "eth_chainId":
      return { result: numberToHex(view.chainId) };
    case "eth_blockNumber":
      return { result: numberToHex(view.head) };
    case "eth_getBlockByNumber": {
      const block = view.block(evmHeight(view, params[0]));
      return {
        result: block && {
          ...block,
          number: numberToHex(block.number),
          transactions: [],
        },
      };
    }
    case "eth_getLogs":
      return evmLogs(view, params[0] as LogFilter);
    case "eth_call":
      return evmCall(view, params);
    default:
      return error(-32601, `Unsupported method ${request.method}`);
  }
}

export function evmView(
  chainId: bigint,
  blocks: Map<number, EvmBlock>,
  head: number,
  finalized: number,
): EvmView {
  return {
    chainId,
    head,
    finalized,
    block(number) {
      const block = blocks.get(number);
      return block && number <= head
        ? {
            number,
            hash: block.hash,
            parentHash:
              blocks.get(number - 1)?.hash ?? numberToHex(0, { size: 32 }),
            timestamp: numberToHex(block.timestamp),
            baseFeePerGas: numberToHex(block.baseFeePerGas),
          }
        : null;
    },
    logs: (from, to) =>
      [...blocks.values()]
        .filter((b) => b.number >= from && b.number <= to)
        .sort((a, b) => a.number - b.number)
        .flatMap((b) => b.logs),
  };
}

// Live recordings hold only the blocks with events. The rest get a made-up
// hash and a timestamp between the ends, linked so parent hashes agree.
const MADE_UP = 0x51a7e0000000n;
const madeUpHash = (number: number) =>
  numberToHex(BigInt(number) ^ MADE_UP, { size: 32 });

function timeBetween(
  number: number,
  live: { startingCursor: number; toBlock: number },
  start: number,
  end: number,
): number {
  const share =
    (number - live.startingCursor) / (live.toBlock - live.startingCursor);
  return Math.floor(start + (end - start) * share);
}

export function liveEvmView(live: LiveEvmFixture): EvmView {
  const at = (n: number) => live.blocks[String(n)];
  const first = at(live.startingCursor);
  const last = at(live.toBlock);
  const hash = (n: number) => at(n)?.hash ?? madeUpHash(n);
  return {
    chainId: BigInt(live.chainId),
    head: live.toBlock,
    finalized: live.toBlock,
    block(number) {
      if (
        !at(number) &&
        (number < live.startingCursor || number > live.toBlock)
      )
        return null;
      return {
        number,
        hash: hash(number),
        parentHash: hash(number - 1),
        timestamp:
          at(number)?.timestamp ??
          numberToHex(
            timeBetween(
              number,
              live,
              Number(first.timestamp),
              Number(last.timestamp),
            ),
          ),
        baseFeePerGas: (at(number) ?? first).baseFeePerGas,
      };
    },
    logs: (from, to) =>
      live.logs.filter(
        (log) =>
          Number(log.blockNumber) >= from && Number(log.blockNumber) <= to,
      ),
    call: (key) => live.ethCalls[key],
  };
}

export interface StarknetView {
  chainId: bigint;
  head: number;
  block(number: number): object | null;
  numberOf(hash: string): number;
  events: StarknetEvent[];
  classHash(address: string, block: unknown): Hex | undefined;
  pageSize: number;
  /** Counts answers that ended with a continuation token. */
  continued: number;
}

interface EventFilter {
  from_block?: { block_number: number };
  to_block?: { block_number?: number; block_hash?: string };
  address?: string;
  keys?: string[][];
  chunk_size: number;
  continuation_token?: string;
}

const sameFelt = (a: string, b: string) => BigInt(a) === BigInt(b);

function starknetEvents(view: StarknetView, filter: EventFilter): Answer {
  const from = filter.from_block?.block_number ?? 0;
  const { block_number, block_hash } = filter.to_block ?? {};
  const to = block_hash
    ? view.numberOf(block_hash)
    : (block_number ?? view.head);
  const all = view.events.filter(
    (event) =>
      event.block_number >= from &&
      event.block_number <= to &&
      (!filter.address || sameFelt(event.from_address, filter.address)) &&
      (filter.keys ?? []).every(
        (allowed, i) =>
          allowed.length === 0 ||
          allowed.some((key) => sameFelt(key, event.keys[i] ?? "0x0")),
      ),
  );
  const start = Number(filter.continuation_token ?? 0);
  const end = start + Math.min(filter.chunk_size, view.pageSize);
  if (end < all.length) view.continued++;
  return {
    result: {
      events: all.slice(start, end),
      continuation_token: end < all.length ? String(end) : null,
    },
  };
}

export function answerStarknet(
  view: StarknetView,
  request: RpcRequest,
): Answer {
  const params = request.params ?? [];
  switch (request.method) {
    case "starknet_specVersion":
      return { result: "0.10.0" };
    case "starknet_chainId":
      return { result: `0x${view.chainId.toString(16)}` };
    case "starknet_getBlockWithTxHashes": {
      const id = params[0] as string | { block_number: number };
      const block = view.block(
        typeof id === "string" ? view.head : id.block_number,
      );
      if (!block) return error(24, "Block not found");
      const { block_number } = block as { block_number: number };
      const event_count = view.events.filter(
        (event) => event.block_number === block_number,
      ).length;
      return { result: { ...block, event_count } };
    }
    case "starknet_getEvents":
      return starknetEvents(view, params[0] as EventFilter);
    case "starknet_getClassHashAt": {
      const hash = view.classHash(params[1] as string, params[0]);
      return hash ? { result: hash } : error(20, "Contract not found");
    }
    default:
      return error(-32601, `Unsupported method ${request.method}`);
  }
}

export function starknetView(fixture: StarknetFixture): StarknetView {
  return {
    chainId: fixture.chainId,
    head: fixture.finalizedBlock,
    block: (number) => fixture.blocks.get(number) ?? null,
    numberOf: (hash) =>
      [...fixture.blocks.values()].find((b) => sameFelt(b.block_hash, hash))!
        .block_number,
    events: fixture.eventPages.flat(),
    classHash: (address) => fixture.classHashes.get(String(BigInt(address))),
    pageSize: fixture.eventPages[0].length,
    continued: 0,
  };
}

export function liveStarknetView(live: LiveStarknetFixture): StarknetView {
  const at = (n: number) => live.blocks[String(n)];
  const hash = (n: number) => at(n)?.block_hash ?? madeUpHash(n);
  const first = at(live.startingCursor);
  const last = at(live.toBlock);
  return {
    chainId: BigInt(live.chainId),
    head: live.toBlock,
    block: (number) =>
      number < live.startingCursor || number > live.toBlock
        ? null
        : {
            ...(at(number) ?? {
              timestamp: timeBetween(
                number,
                live,
                first.timestamp,
                last.timestamp,
              ),
              l2_gas_price: first.l2_gas_price,
            }),
            block_number: number,
            block_hash: hash(number),
            parent_hash: hash(number - 1),
          },
    numberOf: (wanted) =>
      Object.values(live.blocks).find((b) => sameFelt(b.block_hash, wanted))
        ?.block_number ?? Number(BigInt(wanted) ^ MADE_UP),
    events: live.events,
    classHash: (address, block) =>
      live.classHashes[`${JSON.stringify(block)}:${BigInt(address)}`],
    pageSize: 37,
    continued: 0,
  };
}

/** Serves each path from its handler, answering JSON-RPC batches in order. */
export class RpcServer {
  readonly #rpc = new Map<string, AnswerRpc>();
  readonly #http = new Map<string, (request: Request) => unknown>();
  readonly #server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => this.#dispatch(request),
  });

  readonly url = `http://127.0.0.1:${this.#server.port}`;

  /** Returns the endpoint's URL. */
  rpc(path: string, answer: AnswerRpc): string {
    this.#rpc.set(path, answer);
    return this.url + path;
  }

  /** Answers every path under `prefix`. */
  http(prefix: string, answer: (request: Request) => unknown): string {
    this.#http.set(prefix, answer);
    return this.url + prefix;
  }

  async #dispatch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const answer = this.#rpc.get(pathname);
    if (answer) {
      const body = (await request.json()) as RpcRequest | RpcRequest[];
      const answers = [];
      for (const one of [body].flat()) {
        const reply = answer(one);
        if (reply instanceof Response) return reply;
        answers.push({ jsonrpc: "2.0", id: one.id, ...reply });
      }
      return Response.json(Array.isArray(body) ? answers : answers[0]);
    }
    for (const [prefix, http] of this.#http) {
      if (!pathname.startsWith(prefix)) continue;
      const reply = await http(request);
      return reply instanceof Response ? reply : Response.json(reply);
    }
    return new Response("not found", { status: 404 });
  }

  stop(): Promise<void> {
    return this.#server.stop(true);
  }
}
