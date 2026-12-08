import type { TransactionSql } from "postgres";
import type { IndexerCursor } from "../_shared/dao";
import type { StarknetStreamBlock } from "./eventStream";
import { LAUNCHY_CHAIN, LAUNCHY_START } from "./launchyDeployments";

type Tx = TransactionSql<{ numeric: bigint; bigint: bigint }>;

// Under the chain writer lock. A discontinuity (including an old binary having
// run since capture) starts a new prefix obligation; never bridge it silently.
export async function openCapture(tx: Tx, cursor: IndexerCursor) {
  if (!cursor.uniqueKey || cursor.orderKey < BigInt(LAUNCHY_START)) return null;
  await tx`SET LOCAL lock_timeout='250ms'`;
  await tx`SET LOCAL statement_timeout='750ms'`;
  const [head] =
    await tx`SELECT head_block_time, fork_counter FROM indexer_cursor WHERE chain_id=${LAUNCHY_CHAIN}
    AND order_key=${cursor.orderKey} AND unique_key=${BigInt(cursor.uniqueKey)} AND head_block_number=order_key AND head_block_hash=unique_key FOR UPDATE`;
  if (!head?.head_block_time) return null;
  const [existing] =
    await tx`SELECT boundary FROM starknet_launchy_capture WHERE chain_id=${LAUNCHY_CHAIN} AND through_block=${cursor.orderKey}
    AND through_hash=${BigInt(cursor.uniqueKey)} AND fork_counter=${head.fork_counter}`;
  if (existing) return Number(existing.boundary);
  await tx`INSERT INTO blocks(chain_id,block_number,block_hash,block_time,num_events)
    VALUES (${LAUNCHY_CHAIN},${cursor.orderKey},${BigInt(cursor.uniqueKey)},${head.head_block_time},0) ON CONFLICT DO NOTHING`;
  const [opened] =
    await tx`INSERT INTO starknet_launchy_capture(chain_id,boundary,boundary_hash,through_block,through_hash,fork_counter)
    SELECT chain_id,block_number,block_hash,block_number,block_hash,${head.fork_counter} FROM blocks WHERE chain_id=${LAUNCHY_CHAIN}
      AND block_number=${cursor.orderKey} AND block_hash=${BigInt(cursor.uniqueKey)} AND block_time=${head.head_block_time}
    ON CONFLICT(chain_id) DO UPDATE SET boundary=EXCLUDED.boundary,boundary_hash=EXCLUDED.boundary_hash,
      through_block=EXCLUDED.through_block,through_hash=EXCLUDED.through_hash,fork_counter=EXCLUDED.fork_counter RETURNING boundary`;
  if (!opened) throw new Error("Conflicting Launchy capture anchor");
  return Number(opened.boundary);
}

export async function journalBlock(
  tx: Tx,
  previous: IndexerCursor,
  block: StarknetStreamBlock,
  ordinaryFilters: number,
) {
  if (!previous.uniqueKey) return false;
  // Scope deadlines to this savepoint, restoring the caller's settings on
  // success. A timeout rolls back the savepoint and its settings together.
  const [old] =
    await tx`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`;
  await tx`SELECT set_config('lock_timeout','250ms',true), set_config('statement_timeout','750ms',true)`;
  const [advanced] =
    await tx`UPDATE starknet_launchy_capture c SET through_block=${block.header.blockNumber},through_hash=${BigInt(block.header.blockHash)}
    FROM indexer_cursor i WHERE c.chain_id=${LAUNCHY_CHAIN} AND i.chain_id=c.chain_id AND i.fork_counter=c.fork_counter
    AND i.order_key=c.through_block AND i.unique_key=c.through_hash AND c.through_block=${previous.orderKey}
    AND c.through_hash=${BigInt(previous.uniqueKey)} AND c.through_block<${block.header.blockNumber} RETURNING 1`;
  if (!advanced) throw new Error("Capture cursor or fork changed");
  const transactions = new Set(
    block.logs
      .filter((e) => e.filterIds.some((id) => id > ordinaryFilters))
      .map((e) => e.transactionIndex),
  );
  if (transactions.size) {
    const logs = block.logs.filter((e) => transactions.has(e.transactionIndex));
    await tx`INSERT INTO starknet_launchy_capture_blocks(chain_id,block_number,logs) VALUES (${LAUNCHY_CHAIN},${block.header.blockNumber},${tx.json(logs)})`;
  }
  await tx`SELECT set_config('lock_timeout',${old.lock},true), set_config('statement_timeout',${old.statement},true)`;
  return true;
}
