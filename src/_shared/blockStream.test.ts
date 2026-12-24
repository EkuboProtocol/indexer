import { describe, expect, it } from "bun:test";
import { StaleSnapshotError } from "./blockSnapshot";
import {
  createBlockStream,
  MAX_STALE_SNAPSHOTS,
  type ChainAdapter,
  type ChainHead,
  type StreamBlock,
  type StreamMessage,
} from "./blockStream";

const head = (
  number: number,
  hash = `0x${number.toString(16)}`,
  parentHash = `0x${(number - 1).toString(16)}`,
): ChainHead => ({
  number,
  hash: hash as `0x${string}`,
  parentHash: parentHash as `0x${string}`,
  timestamp: new Date(number * 1000),
  baseFeePerGas: null,
});

const block = (number: number, hash: string): StreamBlock<string> => ({
  header: {
    blockNumber: BigInt(number),
    blockHash: hash as `0x${string}`,
    timestamp: new Date(number * 1000),
    baseFeePerGas: null,
  },
  logs: [hash],
});

const options = {
  pollIntervalMs: 1,
  maxPollIntervalMs: 1,
  finalizedRefreshIntervalMs: 1,
  maxLogRangeBlocks: 100,
  heartbeatIntervalMs: 1_000_000,
};

for (const failure of ["throw", "null"] as const) {
  it(`does not read or advance when startup cursor verification returns ${failure}`, async () => {
    let reads = 0;
    let unavailable = true;
    const adapter: ChainAdapter<string> = {
      label: "fixture",
      async fetchBlock() {
        if (!unavailable) return head(100, "0xbbb");
        if (failure === "throw") throw new Error("temporary RPC outage");
        return null;
      },
      async fetchHead() {
        reads++;
        return head(101);
      },
      async fetchFinalized() {
        reads++;
        return head(90);
      },
      async readRange() {
        reads++;
        return [block(100, "0xbbb")];
      },
      async completeBlocks() {},
    };
    const args = {
      adapter,
      startingCursor: { orderKey: 100n, uniqueKey: "0xaaa" as const },
      options: { ...options, providerOutageBudgetMs: 5 },
    };
    const stream = createBlockStream(args);
    await expect(stream.next()).rejects.toThrow();
    expect(reads).toBe(0);

    unavailable = false;
    const retry = createBlockStream(args);
    expect((await retry.next()).value?._tag).toBe("invalidate");
    await retry.return(undefined);
  });
}

it("retries startup cursor verification through an outage instead of exiting", async () => {
  let fetches = 0;
  const warnings: string[] = [];
  const adapter: ChainAdapter<string> = {
    label: "fixture",
    async fetchBlock(n) {
      if (++fetches <= 3) throw new Error("HTTP request failed. Status: 503");
      return head(n, n === 100 ? "0xbbb" : `0x${n.toString(16)}`);
    },
    async fetchHead() {
      return head(101, "0x65", "0xbbb");
    },
    async fetchFinalized() {
      return head(90);
    },
    async readRange() {
      return [];
    },
    async completeBlocks() {},
  };
  const stream = createBlockStream({
    adapter,
    startingCursor: { orderKey: 100n, uniqueKey: "0xbbb" },
    options: { ...options, onWarning: (message) => warnings.push(message) },
  });
  const first = await stream.next();
  await stream.return(undefined);
  expect(first.value?._tag).toBe("data");
  expect(warnings).toEqual(Array(3).fill("provider read failed; backing off"));
});

describe("a stale snapshot", () => {
  const run = async (
    staleReads: number,
    failure: () => Error = () =>
      new StaleSnapshotError("end block not found; retry the snapshot"),
  ) => {
    let heads = 0;
    let reads = 0;
    const warnings: string[] = [];
    const adapter: ChainAdapter<string> = {
      label: "fixture",
      async fetchBlock(n) {
        return head(n);
      },
      async fetchHead() {
        heads++;
        return head(100 + heads);
      },
      async fetchFinalized() {
        return head(90);
      },
      async readRange(_from, to) {
        if (++reads <= staleReads) throw failure();
        return [block(to, head(to).hash)];
      },
      async completeBlocks() {},
    };
    const stream = createBlockStream({
      adapter,
      startingCursor: { orderKey: 99n },
      options: { ...options, onWarning: (message) => warnings.push(message) },
    });
    try {
      for await (const message of stream) {
        if (message._tag === "data") return { message, heads, warnings };
      }
      throw new Error("stream ended");
    } finally {
      await stream.return(undefined);
    }
  };

  it("is re-read from a fresh head instead of exiting", async () => {
    const { message, heads, warnings } = await run(2);
    expect(heads).toBe(3);
    expect(warnings).toEqual([
      "retrying a stale snapshot",
      "retrying a stale snapshot",
    ]);
    if (message._tag !== "data") throw new Error("unreachable");
    expect(message.data.endCursor?.orderKey).toBe(103n);
  });

  it("still exits once the streak is too long to be the tip", async () => {
    await expect(run(MAX_STALE_SNAPSHOTS + 1)).rejects.toBeInstanceOf(
      StaleSnapshotError,
    );
  });
});

describe("a provider that refuses reads at the head", () => {
  const refusal = "Invalid parameters were provided to the RPC method";
  const run = async (opts: {
    failingReads?: number;
    failingHeads?: number;
    budgetMs?: number;
  }) => {
    let heads = 0;
    let reads = 0;
    const warnings: { message: string; detail: Record<string, unknown> }[] = [];
    const adapter: ChainAdapter<string> = {
      label: "fixture",
      async fetchBlock(n) {
        return head(n);
      },
      async fetchHead() {
        if (++heads <= (opts.failingHeads ?? 0))
          throw new Error("HTTP request failed. Status: 503");
        return head(100 + heads);
      },
      async fetchFinalized() {
        return head(90);
      },
      async readRange(_from, to) {
        if (++reads <= (opts.failingReads ?? 0))
          throw new Error(`eth_getLogs failed. Cause: ${refusal}`);
        return [block(to, head(to).hash)];
      },
      async completeBlocks() {},
    };
    const stream = createBlockStream({
      adapter,
      startingCursor: { orderKey: 99n },
      options: {
        ...options,
        pollIntervalMs: 1,
        maxPollIntervalMs: 4,
        providerOutageBudgetMs: opts.budgetMs ?? 60_000,
        onWarning: (message, detail) => warnings.push({ message, detail }),
      },
    });
    try {
      for await (const message of stream) {
        if (message._tag === "data") return { message, heads, reads, warnings };
      }
      throw new Error("stream ended");
    } finally {
      await stream.return(undefined);
    }
  };

  it("backs off and re-reads a refused range instead of exiting", async () => {
    const { message, reads, warnings } = await run({ failingReads: 5 });
    expect(reads).toBe(6);
    expect(warnings.map((w) => w.message)).toEqual(
      Array(5).fill("provider read failed; backing off"),
    );
    expect(warnings.map((w) => w.detail.retryInMs)).toEqual([1, 2, 4, 4, 4]);
    expect(warnings[0]!.detail).toMatchObject({
      read: "range",
      to: 101,
      head: 101,
      cursor: 99,
    });
    expect(String(warnings[0]!.detail.error)).toContain(refusal);
    expect(warnings.map((w) => [w.detail.to, w.detail.head])).toEqual([
      [101, 101],
      [101, 102],
      [101, 103],
      [101, 104],
      [101, 105],
    ]);
    if (message._tag !== "data") throw new Error("unreachable");
    expect(message.data.endCursor?.orderKey).toBe(101n);
  });

  it("stops chasing the head while the provider's log index lags it", async () => {
    let latest = 100;
    const ranges: [number, number][] = [];
    const adapter: ChainAdapter<string> = {
      label: "fixture",
      async fetchBlock(n) {
        return n <= latest ? head(n) : null;
      },
      async fetchHead() {
        return head(++latest);
      },
      async fetchFinalized() {
        return head(90);
      },
      async readRange(from, to) {
        ranges.push([from, to]);
        if (ranges.length > 20) throw new Error("never caught up");
        // The log index trails the reported head by two blocks.
        if (to > latest - 2)
          throw new Error(`eth_getLogs failed. Cause: ${refusal}`);
        return [block(to, head(to).hash)];
      },
      async completeBlocks() {},
    };
    const stream = createBlockStream({
      adapter,
      startingCursor: { orderKey: 99n },
      options: { ...options, providerOutageBudgetMs: 60_000 },
    });
    const ends: bigint[] = [];
    try {
      for await (const message of stream) {
        if (message._tag !== "data") continue;
        ends.push(message.data.endCursor.orderKey);
        if (ends.length === 2) break;
      }
    } finally {
      await stream.return(undefined);
    }
    // Refused at 101, then held there until the index reached it; the next
    // read chases the fresh head, is refused, and is held again.
    expect(ranges.slice(0, 3).map(([, to]) => to)).toEqual([101, 101, 101]);
    expect(ends[0]).toBe(101n);
    expect(ends[1]).toBeGreaterThan(101n);
  });

  it("backs off through an unreadable head", async () => {
    const { message, warnings } = await run({ failingHeads: 3 });
    expect(warnings.map((w) => w.detail.read)).toEqual([
      "head",
      "head",
      "head",
    ]);
    if (message._tag !== "data") throw new Error("unreachable");
    expect(message.data.endCursor?.orderKey).toBe(104n);
  });

  it("still exits with the provider's error once the outage outlasts the budget", async () => {
    await expect(
      run({ failingReads: Number.MAX_SAFE_INTEGER, budgetMs: 20 }),
    ).rejects.toThrow(refusal);
  });
});

function createStore(startingCursor: number) {
  const blocks = new Map<number, string>();
  let cursor: { orderKey: bigint; uniqueKey?: `0x${string}` } = {
    orderKey: BigInt(startingCursor),
  };
  return {
    blocks,
    get cursor() {
      return cursor;
    },
    apply(message: StreamMessage<string>) {
      if (message._tag === "invalidate") {
        for (const n of [...blocks.keys()])
          if (n > Number(message.invalidate.cursor.orderKey)) blocks.delete(n);
        cursor = message.invalidate.cursor;
      } else if (message._tag === "data") {
        const [streamBlock] = message.data.data;
        const n = Number(streamBlock!.header.blockNumber);
        for (const k of [...blocks.keys()]) if (k >= n) blocks.delete(k);
        if (streamBlock!.logs.length > 0)
          blocks.set(n, streamBlock!.header.blockHash);
        cursor = message.data.endCursor;
      }
    },
  };
}

const eventBearing = (n: number) => n % 3 !== 0;

function faultyChain(opts: {
  tip: number;
  refuses: () => boolean;
  regress: () => number;
  produce?: () => boolean;
}) {
  let tip = opts.tip;
  const adapter: ChainAdapter<string> = {
    label: "fixture",
    async fetchHead() {
      if (opts.produce?.()) tip++;
      return head(Math.max(1, tip - opts.regress()));
    },
    async fetchBlock(n) {
      return n <= tip ? head(n) : null;
    },
    async fetchFinalized() {
      return null;
    },
    async readRange(from, to) {
      if (opts.refuses()) throw new Error("log index is behind the head");
      const blocks: StreamBlock<string>[] = [];
      for (let n = from; n <= to; n++)
        if (eventBearing(n)) blocks.push(block(n, head(n).hash));
      return blocks;
    },
    async completeBlocks() {},
  };
  return {
    adapter,
    advance() {
      tip++;
    },
    get tip() {
      return tip;
    },
  };
}

async function runUntil(
  stream: AsyncGenerator<StreamMessage<string>>,
  store: ReturnType<typeof createStore>,
  stop: (message: StreamMessage<string>) => boolean,
) {
  for await (const message of stream) {
    store.apply(message);
    if (stop(message)) break;
  }
  await stream.return(undefined);
}

const expectedBlocks = (from: number, to: number) => {
  const expected: number[] = [];
  for (let n = from; n <= to; n++) if (eventBearing(n)) expected.push(n);
  return expected;
};

it("indexes every event-bearing block through refused reads, head regressions and restarts", async () => {
  let seed = 0x272;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  let faulty = true;
  const chain = faultyChain({
    tip: 20,
    // Time advances independently of whether a poll emits a message.
    produce: () => faulty && random() < 0.5,
    refuses: () => faulty && random() < 0.3,
    regress: () =>
      faulty && random() < 0.2 ? 1 + Math.floor(random() * 2) : 0,
  });
  const store = createStore(10);

  let restarts = 0;
  while (chain.tip < 200) {
    const stream = createBlockStream({
      adapter: chain.adapter,
      startingCursor: store.cursor,
      options,
    });
    await runUntil(stream, store, () => random() < 0.1);
    restarts++;
  }

  faulty = false;
  chain.advance();
  await runUntil(
    createBlockStream({
      adapter: chain.adapter,
      startingCursor: store.cursor,
      options,
    }),
    store,
    (m) => m._tag === "data" && Number(m.data.endCursor.orderKey) === chain.tip,
  );

  expect(restarts).toBeGreaterThan(10);
  expect([...store.blocks.keys()].sort((a, b) => a - b)).toEqual(
    expectedBlocks(11, chain.tip),
  );
});

function historyAdapter(
  overrides: Partial<ChainAdapter<string>>,
): ChainAdapter<string> {
  return {
    label: "history",
    fetchHead: async () => head(101),
    fetchBlock: async (n) => head(n),
    fetchFinalized: async () => null,
    readRange: async () => [],
    async completeBlocks() {},
    ...overrides,
  };
}

it("waits for a lagging replica to reach the restart cursor", async () => {
  let polls = 0;
  const reads: number[] = [];
  const stream = createBlockStream({
    startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
    adapter: historyAdapter({
      fetchHead: async () => head(++polls === 1 ? 98 : 101),
      readRange: async (_, to) => {
        reads.push(to);
        return [];
      },
    }),
    options,
  });
  const next = await stream.next();
  await stream.return(undefined);
  expect(reads).toEqual([101]);
  expect(next.value?._tag).toBe("data");
});

it("replays a mid-backfill fork when a newer endpoint disagrees with the cursor", async () => {
  let switched = false;
  const canonical = (n: number) =>
    switched && n > 100 ? head(n, `0xb${n}`) : head(n);
  const stream = createBlockStream({
    startingCursor: { orderKey: 99n, uniqueKey: head(99).hash },
    options: {
      ...options,
      maxLogRangeBlocks: 6,
      finalizedRefreshIntervalMs: 30_000,
    },
    endpoints: {
      async beforeTick({ cursorBlock }) {
        if (switched || cursorBlock <= 100) return false;
        switched = true;
        return true;
      },
    },
    adapter: historyAdapter({
      fetchHead: async () => canonical(155),
      fetchBlock: async (n) => canonical(n),
      readRange: async (from, to) =>
        [100, 101, 102, 103, 104, 105]
          .filter((n) => n >= from && n <= to)
          .map((n) => block(n, canonical(n).hash)),
    }),
    loadPreviousCursor: async () => ({
      orderKey: 100n,
      uniqueKey: head(100).hash,
    }),
  });
  const positions = new Map<number, string>();
  const rewinds: number[] = [];
  for await (const message of stream) {
    if (message._tag === "invalidate") {
      const landing = Number(message.invalidate.cursor.orderKey);
      rewinds.push(landing);
      for (const key of positions.keys())
        if (key > landing) positions.delete(key);
    } else if (message._tag === "data") {
      const [b] = message.data.data;
      if (b.logs.length)
        positions.set(Number(b.header.blockNumber), b.header.blockHash);
      if (b.header.blockNumber >= 106n) break;
    }
  }
  expect(rewinds).toEqual([100]);
  expect([...positions.values()]).toEqual(
    [100, 101, 102, 103, 104, 105].map((n) => canonical(n).hash),
  );
});

it("reads each block once and only one call per idle poll", async () => {
  const calls: string[] = [];
  let latest = 101;
  const stream = createBlockStream({
    startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
    options: { ...options, finalizedRefreshIntervalMs: 1_000_000 },
    adapter: historyAdapter({
      async fetchHead() {
        calls.push("head");
        if (calls.filter((c) => c === "head").length === 4) latest = 105;
        return head(latest);
      },
      async fetchBlock(n) {
        calls.push(`block ${n}`);
        return head(n);
      },
      async readRange(from, to) {
        calls.push(`logs ${from}-${to}`);
        return [];
      },
      async fetchFinalized() {
        return head(90);
      },
    }),
  });
  for await (const message of stream)
    if (message._tag === "data" && message.data.endCursor.orderKey === 105n)
      break;
  expect(calls).toEqual([
    "block 100", // startup verification
    ...["head", "logs 101-101", "block 101"], // the head names its parent
    ...["block 90", "block 101"], // finality, once per refresh interval
    ...["head", "head"],
    ...["head", "logs 102-105", "block 101", "block 105"],
  ]);
});

it("rolls back when the head is replaced at the cursor's height", async () => {
  let replaced = false;
  const canonical = (n: number) =>
    replaced && n === 101 ? head(n, "0xb101") : head(n);
  const stream = createBlockStream({
    startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
    options,
    loadPreviousCursor: async () => ({
      orderKey: 100n,
      uniqueKey: head(100).hash,
    }),
    adapter: historyAdapter({
      fetchHead: async () => canonical(101),
      fetchBlock: async (n) => canonical(n),
    }),
  });
  const seen: string[] = [];
  for await (const m of stream) {
    if (m._tag === "data")
      seen.push(`${m.data.endCursor.orderKey} ${m.data.endCursor.uniqueKey}`);
    if (m._tag === "invalidate")
      seen.push(`rewind ${m.invalidate.cursor.orderKey}`);
    if (seen.length === 3) break;
    replaced = true;
  }
  expect(seen).toEqual(["101 0x65", "rewind 100", "101 0xb101"]);
});

it("finalizes the cursor itself on a chain that is final at the head", async () => {
  const stream = createBlockStream({
    startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
    options,
    adapter: historyAdapter({ fetchFinalized: async () => head(104) }),
  });
  for await (const m of stream) {
    if (m._tag !== "finalize") continue;
    expect(m.finalize.cursor).toEqual({
      orderKey: 101n,
      uniqueKey: head(101).hash,
    });
    break;
  }
});

for (const lagging of ["finalized block", "cursor"] as const) {
  it(`does not adopt another fork's finality when the ${lagging} read disagrees`, async () => {
    // The tag names 103 on fork B while the cursor sits at 105 on fork A. If
    // it were adopted, recovery would land on 103 and skip B's 101 and 102.
    let turn = 0;
    let onB = false;
    const b = (n: number) => (n > 100 ? head(n, `0xb${n}`) : head(n));
    const stream = createBlockStream({
      startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
      loadPreviousCursor: async () => ({
        orderKey: 100n,
        uniqueKey: head(100).hash,
      }),
      options,
      adapter: historyAdapter({
        async fetchHead() {
          if (++turn > 1) onB = true;
          return onB ? b(110) : head(105);
        },
        async fetchFinalized() {
          if (lagging === "cursor") onB = true;
          return b(103);
        },
        fetchBlock: async (n) => (onB ? b(n) : head(n)),
        readRange: async (from, to) =>
          onB
            ? [101, 102, 103]
                .filter((n) => from <= n && n <= to)
                .map((n) => block(n, b(n).hash))
            : [],
      }),
    });
    const trace: string[] = [];
    for await (const m of stream) {
      if (m._tag === "data") trace.push(`data ${m.data.endCursor.orderKey}`);
      if (m._tag === "invalidate")
        trace.push(`rewind ${m.invalidate.cursor.orderKey}`);
      if (m._tag === "finalize") {
        trace.push(`finalize ${m.finalize.cursor.orderKey}`);
        break;
      }
    }
    expect(trace).toEqual([
      "data 105",
      "rewind 100",
      "data 101",
      "data 102",
      "data 103",
      "data 110",
      "finalize 103",
    ]);
  });
}
