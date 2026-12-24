import type { IndexerCursor } from "./dao";
import type { ChainAdapter, Checkpoint } from "./blockStream";

export type LoadPreviousCursor = (
  before: number,
) => Promise<IndexerCursor | null>;

/**
 * The highest cursor below `before` that is still on the chain being read.
 *
 * Candidates are the stored event-bearing blocks plus the stream's finalized
 * checkpoint, highest first. The checkpoint matters on a chain whose last event
 * is weeks old: the newest stored block is weeks back, and rewinding to it
 * replays every empty block since (gnosis fell 33 days behind for a minute on
 * 2026-10-12, EKU-1622).
 */
export async function commonStoredCursor<T>(
  adapter: ChainAdapter<T>,
  before: number,
  loadPrevious: LoadPreviousCursor = async () => null,
  finalized: Checkpoint | null = null,
): Promise<IndexerCursor> {
  for (;;) {
    const candidate = higherBelow(
      before,
      await loadPrevious(before),
      finalized,
    );
    // With no verified checkpoint, guessing a bounded rewind can retain an
    // arbitrarily old orphan. Rebuild from the beginning instead.
    if (!candidate) return { orderKey: 0n };
    const verified = await verifyCandidate(adapter, candidate, before);
    if (verified) return verified;
    before = Number(candidate.orderKey);
  }
}

function higherBelow(
  before: number,
  stored: IndexerCursor | null,
  finalized: Checkpoint | null,
): IndexerCursor | null {
  if (!finalized || finalized.number >= before) return stored;
  if (stored && Number(stored.orderKey) >= finalized.number) return stored;
  return { orderKey: BigInt(finalized.number), uniqueKey: finalized.hash };
}

async function verifyCandidate<T>(
  adapter: ChainAdapter<T>,
  candidate: IndexerCursor,
  before: number,
): Promise<IndexerCursor | null> {
  const number = Number(candidate.orderKey);
  if (!Number.isSafeInteger(number) || number < 0 || number >= before) {
    throw new Error("Recovery cursors must descend strictly");
  }
  const block = await adapter.fetchBlock(number);
  if (!block || block.number !== number) {
    throw new Error(`Could not verify recovery block ${number}`);
  }
  if (candidate.uniqueKey === undefined)
    return { orderKey: candidate.orderKey, uniqueKey: block.hash };
  return BigInt(candidate.uniqueKey) === BigInt(block.hash) ? candidate : null;
}
