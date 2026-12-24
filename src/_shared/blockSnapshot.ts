import type { ChainAdapter, ChainHead, StreamBlock } from "./blockStream";
import { requireBlockInRange } from "./rpcRecords";

export class StaleSnapshotError extends Error {
  override readonly name = "StaleSnapshotError";
}

export function requireHeader(
  block: ChainHead | null,
  number: number,
  Failure: new (message: string) => Error = Error,
): ChainHead {
  if (
    !block ||
    block.number !== number ||
    !Number.isFinite(block.timestamp.getTime())
  ) {
    throw new Failure(
      `Could not read valid block ${number}; refusing to advance the cursor`,
    );
  }
  return block;
}

export function sameHash(a: string, b: string): boolean {
  return BigInt(a) === BigInt(b);
}

/**
 * Reads the planned range between two looks at its end block, so everything in
 * it belongs to that block's ancestry, and reports whether the cursor does too.
 */
export async function readSnapshot<T>(
  adapter: ChainAdapter<T>,
  plan: { from: number; to: number; head: ChainHead },
  cursor: { number: number; hash: string | null },
): Promise<{
  blocks: StreamBlock<T>[];
  anchor: ChainHead;
  cursorChanged: boolean;
}> {
  const read = async (number: number) =>
    requireHeader(await adapter.fetchBlock(number), number, StaleSnapshotError);

  const anchor =
    plan.to === plan.head.number
      ? requireHeader(plan.head, plan.to, StaleSnapshotError)
      : await read(plan.to);
  const blocks =
    plan.from <= plan.to
      ? await adapter.readRange(plan.from, plan.to, anchor.hash)
      : [];
  validateRangeBlocks(blocks, plan.from, anchor);
  await adapter.completeBlocks(blocks, anchor);

  // The end block names its parent, so a one-block range needs no cursor read.
  const cursorHash =
    cursor.hash === null
      ? null
      : anchor.number === cursor.number + 1
        ? anchor.parentHash
        : (await read(cursor.number)).hash;
  const end = await read(anchor.number);
  if (!sameHash(anchor.hash, end.hash)) {
    throw new StaleSnapshotError(
      `Block ${anchor.number} changed hash during the range read; retry the snapshot`,
    );
  }
  return {
    blocks,
    anchor,
    cursorChanged: cursorHash !== null && !sameHash(cursor.hash!, cursorHash),
  };
}

function validateRangeBlocks<T>(
  blocks: StreamBlock<T>[],
  from: number,
  anchor: ChainHead,
): void {
  let previous = from - 1;
  for (const block of blocks) {
    const number = Number(block.header.blockNumber);
    requireBlockInRange(number, from, anchor.number);
    if (number <= previous || block.logs.length === 0) {
      throw new Error(
        "RPC range must contain ordered, distinct event-bearing blocks",
      );
    }
    if (
      number === anchor.number &&
      !sameHash(block.header.blockHash, anchor.hash)
    ) {
      throw new Error(`Range events disagree with end block ${anchor.number}`);
    }
    previous = number;
  }
}
