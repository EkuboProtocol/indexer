import type { Hex } from "viem";
import type { IndexerCursor } from "./dao";
import { readSnapshot, sameHash, StaleSnapshotError } from "./blockSnapshot";
import { commonStoredCursor, type LoadPreviousCursor } from "./cursorRecovery";

export type ChainHead = {
  number: number;
  hash: Hex;
  parentHash: Hex;
  timestamp: Date;
  baseFeePerGas: bigint | null;
};

export interface StreamBlock<TEvent> {
  header: {
    blockNumber: bigint;
    blockHash: Hex;
    timestamp: Date;
    baseFeePerGas: bigint | null;
  };
  logs: TEvent[];
}

export type StreamMessage<TEvent> =
  | { _tag: "heartbeat" }
  | { _tag: "finalize"; finalize: { cursor: IndexerCursor } }
  | { _tag: "invalidate"; invalidate: { cursor: IndexerCursor } }
  | {
      _tag: "data";
      data: { endCursor: IndexerCursor; data: [StreamBlock<TEvent>] };
    };

export interface ChainAdapter<TEvent> {
  readonly label: string;
  fetchHead(): Promise<ChainHead | null>;

  fetchBlock(blockNumber: number): Promise<ChainHead | null>;

  fetchFinalized(): Promise<ChainHead | null>;

  /**
   * Every event we match in `[from, to]`, grouped into blocks in ascending
   * block order, events within a block in the order they were emitted.
   *
   * Must refuse rather than truncate: each range is read once, so a short
   * answer would be a permanent gap. Blocks carrying no matched event are
   * omitted.
   */
  readRange(
    from: number,
    to: number,
    endHash?: Hex,
  ): Promise<StreamBlock<TEvent>[]>;

  /** Fills in whatever `readRange` could not carry. */
  completeBlocks(blocks: StreamBlock<TEvent>[], head: ChainHead): Promise<void>;
}

export interface TickSignal {
  cursorBlock: number;
  lastReadFailed: boolean;
  lastHead: ChainHead | null;
}

export interface EndpointSelector {
  beforeTick(signal: TickSignal): Promise<boolean>;
}

export interface BlockStreamOptions {
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  quietPollsBeforeBackoff?: number;
  maxLogRangeBlocks?: number;
  finalizedRefreshIntervalMs?: number;
  heartbeatIntervalMs?: number;
  providerOutageBudgetMs?: number;
  onWarning?: (message: string, detail: Record<string, unknown>) => void;
}

export const BLOCK_STREAM_DEFAULTS = {
  pollIntervalMs: 2_000,
  maxPollIntervalMs: 30_000,
  quietPollsBeforeBackoff: 30,
  maxLogRangeBlocks: 1_000,
  finalizedRefreshIntervalMs: 300_000,
  heartbeatIntervalMs: 10_000,
  providerOutageBudgetMs: 10 * 60_000,
} as const;

export type Resolved = Required<Omit<BlockStreamOptions, "onWarning">> &
  Pick<BlockStreamOptions, "onWarning">;

/** A block whose whole ancestry is indexed. */
export type Checkpoint = { number: number; hash: Hex };

export interface StreamState {
  cursorBlock: number;
  cursorHash: Hex | null;
  /** The highest block known to be both final and an ancestor of the cursor. */
  finalized: Checkpoint | null;
  lastFinalizedRefresh: number;
  lastHeartbeat: number;
  quietPolls: number;
  staleSnapshots: number;
  failedReads: number;
  failingSince: number | null;
  lastReadFailed: boolean;
  lastHead: ChainHead | null;
  /**
   * The lowest end of a range read that failed in the current failure streak.
   *
   * A provider can report a head before its log index has caught up with it,
   * and then refuse any range ending there. Retrying against a fresh head each
   * time chases a block that is always just as new, so a lag longer than the
   * backoff never clears. Re-reading only up to an end that was already the
   * head earlier gives the index time to reach it, whatever the provider calls
   * the refusal.
   */
  rangeCap: number | null;
}

export const MAX_EVENT_INDEX = 65_536;

/**
 * Fails loudly, and early, on an event index `compute_event_id` cannot hold.
 *
 * `compute_event_id` packs the index into 16 bits and raises above 65,535, so a
 * block whose numbering reaches that cannot be indexed under this scheme at
 * all. Which number is being packed differs by chain -- EVM uses the block-wide
 * log index, Starknet the index within its transaction -- and that difference
 * is inherited from the streams these replace, not introduced here. Re-basing
 * `event_id` is a migration, not a stream change.
 *
 * What this does is convert a confusing failure deep in a Postgres function
 * into one that names the cause at the point of origin.
 */
export function requireRepresentableIndex(
  eventIndex: number,
  blockNumber: number,
  numbering: string,
): number {
  if (
    !Number.isSafeInteger(eventIndex) ||
    eventIndex < 0 ||
    eventIndex >= MAX_EVENT_INDEX
  ) {
    throw new Error(
      `Block ${blockNumber} contains an event at index ${eventIndex}, which compute_event_id cannot represent (the limit is ${MAX_EVENT_INDEX}). event_index is ${numbering}, so a block reaching that many cannot be indexed without re-basing event_id.`,
    );
  }
  return eventIndex;
}

export function countFilterMatches(
  block: StreamBlock<{ filterIds: number[] }>,
): number {
  return block.logs.reduce((total, event) => total + event.filterIds.length, 0);
}

/** Restarts the stream from a verified ancestor of the chain being read. */
function rollbackTo<TEvent>(
  state: StreamState,
  cursor: IndexerCursor,
): StreamMessage<TEvent> {
  state.cursorBlock = Number(cursor.orderKey);
  state.cursorHash =
    typeof cursor.uniqueKey === "string" ? cursor.uniqueKey : null;
  state.rangeCap = null;
  state.lastFinalizedRefresh = 0;
  if (state.finalized && state.finalized.number > state.cursorBlock)
    state.finalized = null;
  return { _tag: "invalidate", invalidate: { cursor } };
}

function dataMessage<TEvent>(
  block: StreamBlock<TEvent>,
): StreamMessage<TEvent> {
  return {
    _tag: "data",
    data: {
      endCursor: {
        orderKey: block.header.blockNumber,
        uniqueKey: block.header.blockHash,
      },
      data: [block],
    },
  };
}

/**
 * The highest block that is final and beneath the cursor, or null.
 *
 * The tag can come from a replica on another fork than the one just indexed.
 * Recovery trusts everything under a finalized block, so accepting it then
 * would skip the events between the fork and that block. Reading it by number,
 * and the cursor after it, puts both on one chain first.
 */
async function finalizedBeneathCursor<TEvent>(
  adapter: ChainAdapter<TEvent>,
  cursor: Checkpoint,
): Promise<Checkpoint | null> {
  const confirm = async ({ number, hash }: Checkpoint) => {
    const block = await adapter.fetchBlock(number);
    return block?.number === number && sameHash(block.hash, hash);
  };
  const seen = await adapter.fetchFinalized();
  if (!seen) return null;
  const beneath = seen.number < cursor.number;
  if (beneath && !(await confirm(seen))) return null;
  if (!(await confirm(cursor))) return null;
  return beneath ? seen : cursor;
}

/** Call only when caught up, so a backfill spends nothing on finality. */
async function* refreshFinality<TEvent>(
  adapter: ChainAdapter<TEvent>,
  state: StreamState,
  opts: Resolved,
): AsyncGenerator<StreamMessage<TEvent>> {
  const now = Date.now();
  if (
    state.cursorHash === null ||
    now - state.lastFinalizedRefresh < opts.finalizedRefreshIntervalMs
  )
    return;
  state.lastFinalizedRefresh = now;

  const finalized = await finalizedBeneathCursor(adapter, {
    number: state.cursorBlock,
    hash: state.cursorHash,
  }).catch((error: unknown) => {
    opts.onWarning?.("could not read the finalized block", {
      error: String(error).slice(0, 200),
    });
    return null;
  });
  if (!finalized || finalized.number <= (state.finalized?.number ?? 0)) return;
  state.finalized = finalized;
  yield {
    _tag: "finalize",
    finalize: {
      cursor: { orderKey: BigInt(finalized.number), uniqueKey: finalized.hash },
    },
  };
}

function* heartbeatIfDue<TEvent>(
  state: StreamState,
  opts: Resolved,
  now: number,
): Generator<StreamMessage<TEvent>> {
  if (now - state.lastHeartbeat < opts.heartbeatIntervalMs) return;
  state.lastHeartbeat = now;
  yield { _tag: "heartbeat" };
}

export function pollIntervalFor(
  state: Pick<StreamState, "quietPolls">,
  opts: Pick<
    Resolved,
    "pollIntervalMs" | "maxPollIntervalMs" | "quietPollsBeforeBackoff"
  >,
): number {
  const over = state.quietPolls - opts.quietPollsBeforeBackoff;
  if (over <= 0) return opts.pollIntervalMs;
  // Cap the exponent: `2 ** 1024` is Infinity, and a chain quiet for a week
  // would get there.
  return Math.max(
    opts.pollIntervalMs,
    Math.min(
      opts.maxPollIntervalMs,
      opts.pollIntervalMs * 2 ** Math.min(over, 32),
    ),
  );
}

type Plan = { from: number; to: number; head: ChainHead };

/**
 * Plans the next unread range, or null when the head is behind the cursor.
 *
 * Nothing below the cursor is read again. The cursor's hash commits to its
 * whole ancestry, so finding it canonical proves the prefix beneath it, and
 * finding it replaced is what triggers recovery. `from` is above `to` when the
 * head sits at the cursor, which leaves only that check to make.
 */
async function planRead<TEvent>(
  adapter: ChainAdapter<TEvent>,
  state: StreamState,
  opts: Resolved,
): Promise<Plan | null> {
  const head = await adapter.fetchHead();
  if (!head) return null;
  state.lastHead = head;
  if (head.number < state.cursorBlock) return null;
  const from = state.cursorBlock + 1;
  const to = Math.min(
    head.number,
    state.cursorBlock + opts.maxLogRangeBlocks,
    state.rangeCap !== null && state.rangeCap >= from
      ? state.rangeCap
      : Number.POSITIVE_INFINITY,
  );
  return { from, to, head };
}

export function initStreamState(
  startingCursor: IndexerCursor,
  options: BlockStreamOptions = {},
): { opts: Resolved; state: StreamState } {
  const opts: Resolved = { ...BLOCK_STREAM_DEFAULTS, ...options };

  for (const [name, value] of Object.entries(opts)) {
    if (name === "onWarning") continue;
    if (!Number.isSafeInteger(value) || Number(value) <= 0) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
  const cursorNumber = Number(startingCursor.orderKey);
  if (!Number.isSafeInteger(cursorNumber) || cursorNumber < 0) {
    throw new Error("Starting cursor must be a non-negative safe integer");
  }

  return {
    opts,
    state: {
      cursorBlock: Number(startingCursor.orderKey),
      cursorHash:
        typeof startingCursor.uniqueKey === "string"
          ? startingCursor.uniqueKey
          : null,
      finalized: null,
      lastFinalizedRefresh: 0,
      lastHeartbeat: Date.now(),
      quietPolls: 0,
      staleSnapshots: 0,
      failedReads: 0,
      failingSince: null,
      lastReadFailed: false,
      lastHead: null,
      rangeCap: null,
    },
  };
}

async function checkStartingCursor<TEvent>(
  adapter: ChainAdapter<TEvent>,
  state: StreamState,
  startingCursor: IndexerCursor,
  opts: Resolved,
  loadPreviousCursor?: LoadPreviousCursor,
): Promise<StreamMessage<TEvent> | null> {
  if (state.cursorBlock <= 0) return null;
  const expected = startingCursor.uniqueKey;
  if (typeof expected !== "string" && !loadPreviousCursor) return null;
  const block = await adapter.fetchBlock(state.cursorBlock);
  if (!block || block.number !== state.cursorBlock) {
    throw new Error(
      `Could not verify the stored cursor at block ${state.cursorBlock}`,
    );
  }
  if (typeof expected === "string" && BigInt(block.hash) === BigInt(expected))
    return null;

  const cursor = await commonStoredCursor(
    adapter,
    state.cursorBlock + 1,
    loadPreviousCursor,
  );
  opts.onWarning?.(
    "stored cursor is not canonical; rolling back to verified history",
    {
      block: state.cursorBlock,
      expected,
      found: block.hash,
      rollbackTo: Number(cursor.orderKey),
    },
  );
  return rollbackTo<TEvent>(state, cursor);
}

export const MAX_STALE_SNAPSHOTS = 30;

/**
 * `readSnapshot`, or null when the snapshot went stale and should be re-planned.
 *
 * Nothing from a stale snapshot has been emitted, so re-planning from a fresh
 * head is the whole recovery. Exiting instead restarted the Starknet worker
 * about once a minute at the tip. A streak this long is not the tip, though.
 */
async function readFreshSnapshot<TEvent>(
  adapter: ChainAdapter<TEvent>,
  state: StreamState,
  plan: Plan,
  opts: Resolved,
): Promise<Awaited<ReturnType<typeof readSnapshot<TEvent>>> | null> {
  try {
    const snapshot = await readSnapshot(adapter, plan, {
      number: state.cursorBlock,
      hash: state.cursorHash,
    });
    state.staleSnapshots = 0;
    return snapshot;
  } catch (error) {
    if (
      !(error instanceof StaleSnapshotError) ||
      ++state.staleSnapshots > MAX_STALE_SNAPSHOTS
    ) {
      throw error;
    }
    opts.onWarning?.("retrying a stale snapshot", {
      head: plan.head.number,
      attempt: state.staleSnapshots,
      reason: error.message,
    });
    return null;
  }
}

function backOffAfterReadFailure(
  state: StreamState,
  opts: Resolved,
  error: unknown,
  context: Record<string, unknown>,
): number {
  if (error instanceof StaleSnapshotError) throw error;
  const now = Date.now();
  state.failingSince ??= now;
  if (now - state.failingSince > opts.providerOutageBudgetMs) throw error;
  state.failedReads++;
  state.lastReadFailed = true;
  const delay = Math.max(
    opts.pollIntervalMs,
    Math.min(
      opts.maxPollIntervalMs,
      opts.pollIntervalMs * 2 ** Math.min(state.failedReads - 1, 32),
    ),
  );
  opts.onWarning?.("provider read failed; backing off", {
    ...context,
    attempt: state.failedReads,
    failingForMs: now - state.failingSince,
    retryInMs: delay,
    error: (error instanceof Error ? error.message : String(error)).slice(
      0,
      500,
    ),
  });
  return delay;
}

function clearReadFailures(state: StreamState): void {
  state.failedReads = 0;
  state.failingSince = null;
  state.lastReadFailed = false;
  state.rangeCap = null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function planOrWait<TEvent>(
  adapter: ChainAdapter<TEvent>,
  state: StreamState,
  opts: Resolved,
): Promise<Plan | null> {
  try {
    const plan = await planRead(adapter, state, opts);
    // An unreadable head is not evidence the chain is quiet, so this does not
    // count towards backoff -- but it must not poll a struggling endpoint
    // faster than a healthy one either, so it sleeps for the interval already
    // in force.
    if (!plan) await sleep(pollIntervalFor(state, opts));
    return plan;
  } catch (error) {
    await sleep(
      backOffAfterReadFailure(state, opts, error, {
        read: "head",
        cursor: state.cursorBlock,
      }),
    );
    return null;
  }
}

async function snapshotOrWait<TEvent>(
  adapter: ChainAdapter<TEvent>,
  state: StreamState,
  plan: Plan,
  opts: Resolved,
): Promise<Awaited<ReturnType<typeof readSnapshot<TEvent>>> | null> {
  try {
    const snapshot = await readFreshSnapshot(adapter, state, plan, opts);
    if (!snapshot) await sleep(opts.pollIntervalMs);
    return snapshot;
  } catch (error) {
    // After the backoff decision, which rethrows anything that ends the stream.
    const delay = backOffAfterReadFailure(state, opts, error, {
      read: "range",
      from: plan.from,
      to: plan.to,
      head: plan.head.number,
      cursor: state.cursorBlock,
    });
    state.rangeCap = Math.min(state.rangeCap ?? plan.to, plan.to);
    await sleep(delay);
    return null;
  }
}

/**
 * Lets the selector switch endpoints, and forgets what only the old one said.
 *
 * `lastReadFailed` described the old endpoint, so it is cleared too; the
 * failure streak and its budget carry on, since the outage has not ended just
 * because the endpoint changed.
 */
async function selectEndpoint<TEvent>(
  args: CreateBlockStreamArgs<TEvent>,
  state: StreamState,
): Promise<void> {
  if (!args.endpoints) return;
  const switched = await args.endpoints.beforeTick({
    cursorBlock: state.cursorBlock,
    lastReadFailed: state.lastReadFailed,
    lastHead: state.lastHead,
  });
  if (switched) {
    state.lastHead = null;
    state.lastReadFailed = false;
    state.rangeCap = null;
  }
}

async function verifiedStart<TEvent>(
  args: CreateBlockStreamArgs<TEvent>,
  state: StreamState,
  opts: Resolved,
): Promise<StreamMessage<TEvent> | null> {
  for (;;) {
    await selectEndpoint(args, state);
    try {
      const message = await checkStartingCursor(
        args.adapter,
        state,
        args.startingCursor,
        opts,
        args.loadPreviousCursor,
      );
      clearReadFailures(state);
      return message;
    } catch (error) {
      await sleep(
        backOffAfterReadFailure(state, opts, error, {
          read: "starting cursor",
          cursor: state.cursorBlock,
        }),
      );
    }
  }
}

function atHead(state: StreamState, head: ChainHead): boolean {
  return (
    head.number === state.cursorBlock &&
    state.cursorHash !== null &&
    sameHash(head.hash, state.cursorHash)
  );
}

/** Finds the newest indexed block still on the chain and restarts from it. */
async function recover<TEvent>(
  args: CreateBlockStreamArgs<TEvent>,
  state: StreamState,
  opts: Resolved,
): Promise<StreamMessage<TEvent>> {
  opts.onWarning?.("reorg detected", { cursor: state.cursorBlock });
  return rollbackTo<TEvent>(
    state,
    await commonStoredCursor(
      args.adapter,
      state.cursorBlock + 1,
      args.loadPreviousCursor,
      state.finalized,
    ),
  );
}

function* emitSnapshot<TEvent>(
  state: StreamState,
  { blocks, anchor }: { blocks: StreamBlock<TEvent>[]; anchor: ChainHead },
): Generator<StreamMessage<TEvent>> {
  if (blocks.length > 0) state.quietPolls = 0;
  for (const block of blocks) {
    state.lastHeartbeat = Date.now();
    yield dataMessage(block);
  }
  // An empty end block still moves the cursor, so record it too.
  if (Number(blocks.at(-1)?.header.blockNumber) !== anchor.number)
    yield dataMessage<TEvent>({
      header: {
        blockNumber: BigInt(anchor.number),
        blockHash: anchor.hash,
        timestamp: anchor.timestamp,
        baseFeePerGas: anchor.baseFeePerGas,
      },
      logs: [],
    });
  state.cursorBlock = anchor.number;
  state.cursorHash = anchor.hash;
}

export interface CreateBlockStreamArgs<TEvent> {
  adapter: ChainAdapter<TEvent>;
  endpoints?: EndpointSelector;
  startingCursor: IndexerCursor;
  loadPreviousCursor?: LoadPreviousCursor;
  options?: BlockStreamOptions;
}

export async function* createBlockStream<TEvent>(
  args: CreateBlockStreamArgs<TEvent>,
): AsyncGenerator<StreamMessage<TEvent>> {
  const { adapter } = args;
  const { opts, state } = initStreamState(args.startingCursor, args.options);

  const notCanonical = await verifiedStart(args, state, opts);
  if (notCanonical) yield notCanonical;

  while (true) {
    await selectEndpoint(args, state);

    yield* heartbeatIfDue<TEvent>(state, opts, Date.now());

    const plan = await planOrWait(adapter, state, opts);
    if (!plan) continue;

    if (atHead(state, plan.head)) {
      // Provably nothing new: a head hash commits to its whole ancestry. It
      // counts as a quiet poll, which is what lets a chain with a block time
      // longer than the poll interval back off at all.
      clearReadFailures(state);
      state.quietPolls++;
      yield* refreshFinality(adapter, state, opts);
      await sleep(pollIntervalFor(state, opts));
      continue;
    }

    const snapshot = await snapshotOrWait(adapter, state, plan, opts);
    if (!snapshot) continue;
    clearReadFailures(state);
    if (snapshot.cursorChanged) {
      yield await recover(args, state, opts);
      state.quietPolls = 0;
      // An endpoint serving two views alternately would otherwise roll back,
      // re-read and roll back again with no pause, one DB transaction per turn.
      await sleep(opts.pollIntervalMs);
      continue;
    }

    yield* emitSnapshot(state, snapshot);
    if (plan.to < plan.head.number) continue;
    if (snapshot.blocks.length === 0) state.quietPolls++;
    yield* refreshFinality(adapter, state, opts);
    await sleep(pollIntervalFor(state, opts));
  }
}
