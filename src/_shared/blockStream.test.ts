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
): ChainHead => ({
  number,
  hash: hash as `0x${string}`,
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

it("reconciles a reorg before accepting finality and preserves pending finality through rollback", async () => {
  let tick = 0;
  const ranges: number[][] = [];
  const end = new Error("end fixture");
  const adapter: ChainAdapter<string> = {
    label: "fixture",
    async fetchBlock(n) {
      if (n === 90) return head(90);
      if (n === 100) return head(n, tick <= 1 ? "0xaaa" : "0xbbb");
      return head(n, tick <= 1 ? "0xa101" : `0xb${n}`);
    },
    async fetchHead() {
      if (++tick > 4) throw end;
      return head(100 + tick, tick === 1 ? "0xa101" : `0xb${100 + tick}`);
    },
    async fetchFinalized() {
      if (tick === 0) return head(90);
      if (tick > 1) throw new Error("temporary finality outage");
      return head(101, "0xb101");
    },
    async readRange(from, to) {
      ranges.push([from, to]);
      await Bun.sleep(10);
      return from <= 100 && to >= 100
        ? [block(100, tick === 1 ? "0xaaa" : "0xbbb")]
        : [];
    },
    async completeFresh() {},
  };
  const messages: StreamMessage<string>[] = [];
  try {
    for await (const message of createBlockStream({
      adapter,
      startingCursor: { orderKey: 99n },
      options: { ...options, providerOutageBudgetMs: 1 },
    }))
      messages.push(message);
  } catch (error) {
    if (error !== end) throw error;
  }

  const rollback = messages.findIndex((m) => m._tag === "invalidate");
  const replacement = messages.findIndex(
    (m) => m._tag === "data" && m.data.data[0]?.logs[0] === "0xbbb",
  );
  const finalized = messages.findIndex(
    (m) => m._tag === "finalize" && m.finalize.cursor.orderKey === 101n,
  );
  expect(ranges[1]![0]).toBeLessThanOrEqual(100);
  expect(rollback).toBeGreaterThanOrEqual(0);
  expect(replacement).toBeGreaterThan(rollback);
  expect(finalized).toBeGreaterThan(replacement);
});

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
      async completeFresh() {},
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
      return head(101);
    },
    async fetchFinalized() {
      return head(90);
    },
    async readRange() {
      return [block(100, "0xbbb")];
    },
    async completeFresh() {},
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
      async completeFresh() {},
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
      async completeFresh() {},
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
      async completeFresh() {},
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
    loadStoredBlocks: async (from: number, to: number) => ({
      from: startingCursor + 1,
      hashes: new Map([...blocks].filter(([n]) => n >= from && n <= to)),
    }),
  };
}

const eventBearing = (n: number) => n % 3 !== 0;

function faultyChain(opts: {
  tip: number;
  lagging: () => number;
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
      const indexedTo = to - opts.lagging();
      const blocks: StreamBlock<string>[] = [];
      for (let n = from; n <= indexedTo; n++)
        if (eventBearing(n)) blocks.push(block(n, head(n).hash));
      return blocks;
    },
    async completeFresh() {},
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

for (const withStore of [true, false]) {
  it(`${withStore ? "re-indexes" : "(without the store check) permanently loses"} a block a lagging read skipped just before a restart`, async () => {
    let lag = 1;
    const chain = faultyChain({
      tip: 101,
      lagging: () => lag,
      regress: () => 0,
    });
    const store = createStore(96);

    await runUntil(
      createBlockStream({
        adapter: chain.adapter,
        startingCursor: store.cursor,
        options,
      }),
      store,
      (m) => m._tag === "data" && m.data.endCursor.orderKey === 101n,
    );
    expect([...store.blocks.keys()]).toEqual([97, 98, 100]);
    expect(store.cursor.orderKey).toBe(101n);

    lag = 0;
    chain.advance();
    await runUntil(
      createBlockStream({
        adapter: chain.adapter,
        startingCursor: store.cursor,
        loadStoredBlocks: withStore ? store.loadStoredBlocks : undefined,
        options,
      }),
      store,
      (m) => m._tag === "data" && m.data.endCursor.orderKey === 102n,
    );

    const stored = [...store.blocks.keys()].sort((a, b) => a - b);
    if (withStore) expect(stored).toEqual(expectedBlocks(97, 102));
    else expect(stored).not.toContain(101);
  });
}

it("converges on every event-bearing block through lagging reads, head regressions and restarts", async () => {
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
    lagging: () =>
      faulty && random() < 0.3 ? 1 + Math.floor(random() * 3) : 0,
    regress: () =>
      faulty && random() < 0.2 ? 1 + Math.floor(random() * 2) : 0,
  });
  const store = createStore(10);

  let restarts = 0;
  while (chain.tip < 200) {
    const stream = createBlockStream({
      adapter: chain.adapter,
      startingCursor: store.cursor,
      loadStoredBlocks: store.loadStoredBlocks,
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
      loadStoredBlocks: store.loadStoredBlocks,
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
    readRange: async () => [block(99, head(99).hash)],
    async completeFresh() {},
    ...overrides,
  };
}

it("waits for a lagging replica to cover the restart cursor before seeding", async () => {
  let polls = 0;
  const reads: number[] = [];
  const stream = createBlockStream({
    startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
    adapter: historyAdapter({
      fetchHead: async () => head(++polls === 1 ? 98 : 101),
      readRange: async (_, to) => {
        reads.push(to);
        return to < 99 ? [] : [block(99, head(99).hash)];
      },
    }),
    options,
  });
  const next = await stream.next();
  await stream.return(undefined);
  expect(reads).toEqual([101]);
  expect(next.value?._tag).toBe("data");
});

it("replays a partial same-hash block on restart and anchors the empty predecessor", async () => {
  const stream = createBlockStream({
    startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
    adapter: historyAdapter({
      readRange: async () => [
        { ...block(99, head(99).hash), logs: ["a", "b"] },
      ],
    }),
    loadStoredBlocks: async () => ({
      from: 90,
      hashes: new Map([[99, head(99).hash]]),
      counts: new Map([[99, 1]]),
    }),
    options,
  });
  const next = await stream.next();
  await stream.return(undefined);
  expect(next.value).toEqual({
    _tag: "invalidate",
    invalidate: { cursor: { orderKey: 98n, uniqueKey: head(98).hash } },
  });
});

it("does not extend a hashless rollback after a second, deeper fork", async () => {
  let fork = false;
  const stream = createBlockStream({
    startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
    adapter: historyAdapter({
      fetchBlock: async (n) => (fork && n > 80 ? head(n, "0xff") : head(n)),
      fetchHead: async () => (fork ? head(101, "0xff") : head(101)),
      readRange: async () => (fork ? [] : [block(99, head(99).hash)]),
    }),
    loadPreviousCursor: async () => ({
      orderKey: 80n,
      uniqueKey: head(80).hash,
    }),
    loadStoredBlocks: async () => ({ from: 81, hashes: new Map() }),
    options,
  });
  const first = await stream.next();
  expect(first.value?._tag).toBe("invalidate");
  fork = true;
  const second = await stream.next();
  await stream.return(undefined);
  expect(second.value).toEqual({
    _tag: "invalidate",
    invalidate: { cursor: { orderKey: 80n, uniqueKey: head(80).hash } },
  });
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
      fetchFinalized: async () => (switched ? head(100) : null),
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
  let finalized = false;
  for await (const message of stream) {
    if (message._tag === "invalidate") {
      const landing = Number(message.invalidate.cursor.orderKey);
      rewinds.push(landing);
      for (const key of positions.keys())
        if (key > landing) positions.delete(key);
    } else if (message._tag === "finalize") {
      finalized = message.finalize.cursor.orderKey === 100n;
    } else if (message._tag === "data") {
      const [b] = message.data.data;
      if (b.logs.length)
        positions.set(Number(b.header.blockNumber), b.header.blockHash);
      if (b.header.blockNumber >= 106n) break;
    }
  }
  expect(rewinds).toEqual([100]);
  expect(finalized).toBe(true);
  expect([...positions.values()]).toEqual(
    [100, 101, 102, 103, 104, 105].map((n) => canonical(n).hash),
  );
});

for (const quiet of [false, true]) {
  it(`defers a replacement fork's finality on a ${quiet ? "quiet" : "fresh"} orphaned cursor`, async () => {
    // The finalized tag comes from B. A lagging replica serves a consistent
    // empty suffix on A, then catches up when we verify the finalized header.
    let onReplacement = false;
    let readOnce = false;
    const replacement = (n: number) => head(n, `0xb${n}`);
    const stream = createBlockStream({
      startingCursor: { orderKey: 100n, uniqueKey: head(100).hash },
      loadPreviousCursor: async () => ({
        orderKey: 100n,
        uniqueKey: head(100).hash,
      }),
      options: { ...options, maxLogRangeBlocks: 20 },
      adapter: historyAdapter({
        async fetchHead() {
          return onReplacement ? replacement(110) : head(105);
        },
        async fetchFinalized() {
          return quiet && !readOnce ? head(100) : replacement(103);
        },
        async fetchBlock(n) {
          if (n === 103) onReplacement = true;
          return onReplacement && n > 100 ? replacement(n) : head(n);
        },
        async readRange(from, to) {
          readOnce = true;
          return onReplacement
            ? [101, 102, 103]
                .filter((n) => from <= n && n <= to)
                .map((n) => block(n, replacement(n).hash))
            : [];
        },
      }),
    });
    const trace: string[] = [];
    for await (const message of stream) {
      if (message._tag === "data")
        trace.push(`data ${message.data.endCursor.orderKey}`);
      if (message._tag === "invalidate")
        trace.push(`rewind ${message.invalidate.cursor.orderKey}`);
      if (
        message._tag === "finalize" &&
        message.finalize.cursor.orderKey === 103n
      ) {
        trace.push("finalize 103");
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

it("re-reads the tip after it finalizes, so a late log on a fast-finality chain is recovered", async () => {
  // Finality at the head: BNB Chain, Monad and Polygon. The log index only
  // catches up with block 101 after the stream has already finalized it.
  let tick = 0;
  let finalizedAt: number | null = null;
  const end = new Error("end fixture");
  const adapter: ChainAdapter<string> = {
    label: "fixture",
    async fetchBlock(n) {
      return head(n);
    },
    async fetchHead() {
      if (++tick > 200 || (finalizedAt !== null && tick > finalizedAt + 5))
        throw end;
      return head(100 + tick);
    },
    async fetchFinalized() {
      return head(100 + tick);
    },
    async readRange(from, to) {
      return finalizedAt !== null && from <= 101 && to >= 101
        ? [block(101, "0x65")]
        : [];
    },
    async completeFresh() {},
  };
  let recovered = 0;
  try {
    for await (const message of createBlockStream({
      adapter,
      startingCursor: { orderKey: 100n },
      options: { ...options, providerOutageBudgetMs: 1 },
    })) {
      if (
        message._tag === "finalize" &&
        message.finalize.cursor.orderKey > 101n
      )
        finalizedAt ??= tick;
      if (message._tag === "data" && message.data.data[0]?.logs[0] === "0x65")
        recovered++;
    }
  } catch (error) {
    if (error !== end) throw error;
  }

  expect(finalizedAt).not.toBeNull();
  expect(recovered).toBe(1);
});
