import { createHash } from "node:crypto";
import type { TransactionSql } from "postgres";
import type { DAO, IndexerCursor } from "../_shared/dao";
import { logger } from "../_shared/logger";
import { CORE, LAUNCHY_CHAIN, LAUNCHY_START } from "./launchyDeployments";

type Tx = TransactionSql<{ numeric: bigint; bigint: bigint }>;

export type LaunchyStartupPlan = {
  cutoff: { number: number; hash: string; time: number };
  fork: string;
  stagedThrough: number;
  batches: {
    number: number;
    hash: string;
    time: number;
    rows: Record<string, unknown>[];
  }[];
};

export async function readLaunchyStartupPlan(
  path: string,
  expectedSha: string,
) {
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size > 8_000_000)
    throw new Error("Missing or oversized Launchy startup plan");
  const bytes = await file.bytes();
  if (createHash("sha256").update(bytes).digest("hex") !== expectedSha)
    throw new Error("Launchy startup plan checksum mismatch");
  // This is a locally reconciled, operator-pinned artifact, not RPC input.
  const plan = JSON.parse(
    new TextDecoder().decode(bytes),
  ) as LaunchyStartupPlan & {
    version: number;
    chain: string;
    start: { number: number };
  };
  if (
    plan.version !== 1 ||
    plan.chain !== LAUNCHY_CHAIN.toString() ||
    plan.start.number !== LAUNCHY_START
  )
    throw new Error("Invalid Launchy startup plan identity");
  validateStartupBoundary(plan);
  return plan;
}

function validateStartupBoundary(plan: LaunchyStartupPlan) {
  if (
    !/^\d+$/.test(plan.fork) ||
    !Number.isSafeInteger(plan.stagedThrough) ||
    plan.stagedThrough < LAUNCHY_START ||
    !Number.isSafeInteger(plan.cutoff.number) ||
    plan.stagedThrough > plan.cutoff.number
  )
    throw new Error("Invalid Launchy startup plan boundary");
}

function prepareLaunchyStartup(
  plan: LaunchyStartupPlan,
  cursor: IndexerCursor,
) {
  if (
    cursor.orderKey !== BigInt(plan.cutoff.number) ||
    !cursor.uniqueKey ||
    BigInt(cursor.uniqueKey) !== BigInt(plan.cutoff.hash)
  )
    throw new Error(
      "Launchy startup plan does not cover the exact writer cursor",
    );
  const rows = plan.batches.flatMap((batch) => batch.rows);
  const tail = plan.batches.filter(
    (batch) => batch.number > plan.stagedThrough,
  );
  if (
    rows.length > 10_000 ||
    tail.reduce((sum, batch) => sum + batch.rows.length, 0) > 100
  )
    throw new Error("Launchy startup plan exceeds the overlap budget");
  if (
    plan.batches.some(
      (batch) =>
        batch.number < LAUNCHY_START ||
        batch.number > plan.cutoff.number ||
        !batch.rows.length ||
        batch.rows.some((row) => row.block_number !== batch.number),
    )
  )
    throw new Error("Launchy startup plan includes rows outside its boundary");
  return {
    rows,
    tail,
    parents: plan.batches.map((batch) => ({
      number: batch.number,
      hash: BigInt(batch.hash).toString(),
      time: new Date(batch.time * 1000).toISOString(),
    })),
  };
}

const expectedColumns = `block_number bigint, transaction_index int, event_index int,
  transaction_hash numeric, emitter numeric, factory numeric, factory_class numeric,
  kind text, token numeric, token_class numeric, fields jsonb`;

async function insertTail(tx: Tx, tail: LaunchyStartupPlan["batches"]) {
  const parents = tail.map((batch) => ({
    number: batch.number,
    hash: BigInt(batch.hash).toString(),
    time: new Date(batch.time * 1000).toISOString(),
  }));
  await tx`INSERT INTO blocks (chain_id,block_number,block_hash,block_time,num_events)
    SELECT ${LAUNCHY_CHAIN}::bigint, number, hash, time, 0
    FROM jsonb_to_recordset(${tx.json(parents)}::jsonb) AS p(number bigint,hash numeric,time timestamptz)
    ON CONFLICT DO NOTHING`;
  await tx`INSERT INTO starknet_launchy_events
    (chain_id,block_number,transaction_index,event_index,transaction_hash,emitter,factory,factory_class,kind,token,token_class,fields)
    SELECT ${LAUNCHY_CHAIN}, e.* FROM jsonb_to_recordset(${tx.json(tail.flatMap((b) => b.rows))}::jsonb)
    AS e(${tx.unsafe(expectedColumns)}) ON CONFLICT (chain_id,event_id) DO NOTHING`;
}

export async function stageLaunchyBatch(
  tx: Tx,
  batch: LaunchyStartupPlan["batches"][number],
  fork: string,
) {
  if (
    batch.rows.length < 1 ||
    batch.rows.length > 256 ||
    batch.number < LAUNCHY_START ||
    batch.rows.some((row) => row.block_number !== batch.number)
  )
    throw new Error("Invalid Launchy import batch");
  await tx`SET LOCAL lock_timeout='250ms'`;
  await tx`SET LOCAL statement_timeout='750ms'`;
  const [pinned] =
    await tx`SELECT 1 FROM indexer_cursor WHERE chain_id=${LAUNCHY_CHAIN} AND fork_counter=${fork} AND order_key>=${batch.number} AND head_block_number=order_key AND head_block_hash=unique_key FOR SHARE NOWAIT`;
  if (!pinned) throw new Error("Launchy import cursor or fork changed");
  const [published] =
    await tx`SELECT 1 FROM starknet_launchy_coverage WHERE chain_id=${LAUNCHY_CHAIN}`;
  if (published) throw new Error("Launchy coverage was already published");
  await insertTail(tx, [batch]);
  const [parent] =
    await tx`SELECT 1 FROM blocks WHERE chain_id=${LAUNCHY_CHAIN} AND block_number=${batch.number} AND block_hash=${BigInt(batch.hash)} AND block_time=${new Date(batch.time * 1000)}`;
  if (!parent) throw new Error("Launchy import parent mismatch");
  const [diff] =
    await tx`SELECT 1 FROM (SELECT * FROM jsonb_to_recordset(${tx.json(batch.rows)}::jsonb) AS e(${tx.unsafe(expectedColumns)}) EXCEPT SELECT block_number,transaction_index,event_index,transaction_hash,emitter,factory,factory_class,kind,token,token_class,fields FROM starknet_launchy_events WHERE chain_id=${LAUNCHY_CHAIN} AND block_number=${batch.number}) AS diff LIMIT 1`;
  if (diff) throw new Error("Launchy import row mismatch");
}

async function verifyStartupHistory(
  tx: Tx,
  plan: LaunchyStartupPlan,
  expected: ReturnType<typeof prepareLaunchyStartup>,
) {
  const [badParent] =
    await tx`SELECT 1 FROM jsonb_to_recordset(${tx.json(expected.parents)}::jsonb)
    AS e(number bigint,hash numeric,time timestamptz)
    LEFT JOIN blocks b ON b.chain_id=${LAUNCHY_CHAIN} AND b.block_number=e.number AND b.block_hash=e.hash AND b.block_time=e.time
    WHERE b.block_number IS NULL LIMIT 1`;
  if (badParent) throw new Error("Launchy startup parent mismatch");
  const [diff] = await tx`WITH expected AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(${tx.json(expected.rows)}::jsonb) AS e(${tx.unsafe(expectedColumns)})
  ), actual AS MATERIALIZED (
    SELECT block_number,transaction_index,event_index,transaction_hash,emitter,factory,factory_class,kind,token,token_class,fields
    FROM starknet_launchy_events WHERE chain_id=${LAUNCHY_CHAIN} AND block_number BETWEEN ${LAUNCHY_START} AND ${plan.cutoff.number}
  ) SELECT 1 FROM ((SELECT * FROM expected EXCEPT SELECT * FROM actual)
    UNION ALL (SELECT * FROM actual EXCEPT SELECT * FROM expected)) AS diff LIMIT 1`;
  if (diff)
    throw new Error("Launchy startup rows differ from the verified artifact");
}

export async function prepareLaunchyWriter(dao: DAO, cursor: IndexerCursor) {
  try {
    if (await dao.hasReadyLaunchyCoverage(BigInt(CORE))) return true;
    const { LAUNCHY_STARTUP_PLAN, LAUNCHY_STARTUP_SHA256 } = process.env;
    if (!LAUNCHY_STARTUP_PLAN || !LAUNCHY_STARTUP_SHA256)
      throw new Error("No verified Launchy startup plan configured");
    const plan = await readLaunchyStartupPlan(
      LAUNCHY_STARTUP_PLAN,
      LAUNCHY_STARTUP_SHA256,
    );
    await dao.seedLaunchyStartup(plan, cursor);
    return true;
  } catch {
    // Do not print raw errors: they may include the local plan or database values.
    logger.warn({
      message:
        "Launchy startup handoff declined; continuing ordinary Starknet indexing",
    });
    return false;
  }
}

export async function seedLaunchyStartup(
  tx: Tx,
  plan: LaunchyStartupPlan,
  cursor: IndexerCursor,
) {
  const expected = prepareLaunchyStartup(plan, cursor);
  await tx`SET LOCAL lock_timeout = '250ms'`;
  await tx`SET LOCAL statement_timeout = '750ms'`;
  // Use statement deadlines, not transaction_timeout: the latter terminates the writer session.
  const [pinned] =
    await tx`SELECT 1 FROM indexer_cursor WHERE chain_id=${LAUNCHY_CHAIN}
    AND order_key=${cursor.orderKey} AND unique_key=${BigInt(plan.cutoff.hash)}
    AND head_block_number=order_key AND head_block_hash=unique_key AND fork_counter=${plan.fork} FOR UPDATE`;
  if (!pinned) throw new Error("Launchy startup fork or cursor changed");
  await insertTail(tx, expected.tail);
  await verifyStartupHistory(tx, plan, expected);
  await publishCoverage(tx, plan.cutoff);
}

// The verifier may finish after the cursor has moved. Only an event-free
// journal suffix can bridge that gap; otherwise reconcile a newer capture.
export async function joinLaunchyCapture(tx: Tx, plan: LaunchyStartupPlan) {
  validateStartupBoundary(plan);
  if (plan.stagedThrough !== plan.cutoff.number)
    throw new Error("Stage the verified history before joining");
  const expected = prepareLaunchyStartup(plan, {
    orderKey: BigInt(plan.cutoff.number),
    uniqueKey: `0x${BigInt(plan.cutoff.hash).toString(16)}`,
  });
  await tx`SET LOCAL lock_timeout='250ms'`;
  await tx`SET LOCAL statement_timeout='750ms'`;
  // Lock in the writer's order: capture row first, cursor second. Staging also
  // locks the cursor, so the verified rows cannot change before publication.
  const [capture] =
    await tx`SELECT boundary,through_block,through_hash FROM starknet_launchy_capture WHERE chain_id=${LAUNCHY_CHAIN} AND boundary<=${plan.cutoff.number} AND through_block>=${plan.cutoff.number} AND fork_counter=${plan.fork} FOR UPDATE NOWAIT`;
  if (!capture) throw new Error("Capture no longer covers the verified prefix");
  const [head] =
    await tx`SELECT order_key,unique_key,head_block_time FROM indexer_cursor WHERE chain_id=${LAUNCHY_CHAIN} AND order_key=${capture.through_block} AND unique_key=${capture.through_hash} AND head_block_number=order_key AND head_block_hash=unique_key AND fork_counter=${plan.fork} FOR UPDATE NOWAIT`;
  if (!head) throw new Error("Capture does not meet the writer cursor");
  await verifyStartupHistory(tx, plan, expected);
  const [anchor] =
    await tx`SELECT 1 FROM blocks WHERE chain_id=${LAUNCHY_CHAIN} AND block_number=${plan.cutoff.number} AND block_hash=${BigInt(plan.cutoff.hash)} AND block_time=${new Date(plan.cutoff.time * 1000)}`;
  if (!anchor)
    throw new Error("Use a retained canonical cutoff for the split join");
  const [pending] =
    await tx`SELECT 1 FROM starknet_launchy_capture_blocks WHERE chain_id=${LAUNCHY_CHAIN} AND block_number>${plan.cutoff.number} AND block_number<=${head.order_key} LIMIT 1`;
  if (pending)
    throw new Error("Unreconciled forward events after the verified cutoff");
  const [unexpected] =
    await tx`SELECT 1 FROM starknet_launchy_events WHERE chain_id=${LAUNCHY_CHAIN} AND block_number>${plan.cutoff.number} LIMIT 1`;
  if (unexpected)
    throw new Error("Unexpected staged events beyond the verified cutoff");
  await publishCoverage(tx, {
    number: Number(head.order_key),
    hash: String(head.unique_key),
    time: new Date(head.head_block_time).getTime() / 1000,
  });
  await tx`DELETE FROM starknet_launchy_capture WHERE chain_id=${LAUNCHY_CHAIN}`;
}

async function publishCoverage(tx: Tx, cutoff: LaunchyStartupPlan["cutoff"]) {
  // Anchor at the seam itself: rewinding across it must delete this readiness proof.
  const time = new Date(cutoff.time * 1000);
  await tx`INSERT INTO blocks (chain_id,block_number,block_hash,block_time,num_events)
    VALUES (${LAUNCHY_CHAIN},${cutoff.number},${BigInt(cutoff.hash)},${time},0) ON CONFLICT DO NOTHING`;
  const [record] = await tx`INSERT INTO starknet_launchy_coverage
    (chain_id,core_address,from_block,anchor_block,through_block,through_hash)
    SELECT b.chain_id,${BigInt(CORE)},${LAUNCHY_START},b.block_number,b.block_number,b.block_hash
    FROM blocks b WHERE b.chain_id=${LAUNCHY_CHAIN} AND b.block_number=${cutoff.number}
      AND b.block_hash=${BigInt(cutoff.hash)} AND b.block_time=${time}
    ON CONFLICT (chain_id,core_address) DO UPDATE SET anchor_block=EXCLUDED.anchor_block,
      through_block=EXCLUDED.through_block,through_hash=EXCLUDED.through_hash RETURNING 1`;
  if (!record) throw new Error("Launchy startup anchor mismatch");
}
