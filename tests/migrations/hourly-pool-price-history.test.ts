import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import {
  createClient,
  ensureIndexerCursor,
  runMigrations,
} from "../helpers/db";

let db: PGlite;
const migration = "00144_hourly_pool_price_history";

beforeAll(async () => {
  db = await createClient({
    files: [
      "00001_chain_tables",
      "00002_core_tables",
      "00019_hourly_tables",
      "00026_hourly_tables_block_time",
      "00028_fees_accumulated_block_time",
    ],
  });
  await ensureIndexerCursor(db, 1);
  await db.exec(`
    INSERT INTO pool_keys (chain_id, core_address, pool_id, token0, token1, fee,
                           fee_denominator, tick_spacing, pool_extension)
    VALUES (1, 1, 1, 100, 200, 0, 1000000, 60, 0), (1, 1, 2, 100, 200, 0, 1000000, 60, 0);
    INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
    VALUES (1, 1, 1, '2026-01-01 00:05+00', 0), (1, 2, 2, '2026-01-01 00:04+00', 0),
           (1, 3, 3, '2026-01-01 03:00+00', 0), (1, 4, 4, '2026-01-01 04:00+00', 0);
  `);
});

afterAll(async () => {
  await db.close();
});

async function insertSwaps(values: string) {
  await db.exec(`
    INSERT INTO swaps (chain_id, block_number, transaction_index, event_index, transaction_hash,
                       emitter, pool_key_id, locker, delta0, delta1, sqrt_ratio_after, tick_after, liquidity_after)
    SELECT 1, block, 0, event, 1, 1, pool, 1, d0, d1, ratio, 0, 1
    FROM (VALUES ${values}) AS t(block, event, pool, d0, d1, ratio)
  `);
}

async function assertParity() {
  const actual = await db.query(`
    SELECT pool_key_id, hour, open_sqrt_ratio, high_sqrt_ratio, low_sqrt_ratio,
           close_sqrt_ratio, volume0, volume1, swap_count
    FROM hourly_pool_price_history ORDER BY pool_key_id, hour
  `);
  const reference = await db.query(
    `
    SELECT pool_key_id, date_bin('1 hour', block_time, '2000-01-01 00:00+00'::timestamptz) AS hour,
           (array_agg(sqrt_ratio_after ORDER BY block_time, event_id))[1],
           max(sqrt_ratio_after), min(sqrt_ratio_after),
           (array_agg(sqrt_ratio_after ORDER BY block_time DESC, event_id DESC))[1],
           sum(abs(delta0)), sum(abs(delta1)), count(*)
    FROM swaps GROUP BY 1, 2 ORDER BY 1, 2
  `,
    [],
    { rowMode: "array" },
  );
  expect<unknown>(
    actual.rows.map((row) => Object.values(row as Record<string, unknown>)),
  ).toEqual(reference.rows);
}

test("resumes history, includes live writes once and tracks exact reorg candles", async () => {
  await insertSwaps(
    "(1, 1, 1, -10, 2, 3), (1, 2, 2, 1, -3, 9), (3, 1, 1, 2, -3, 5)",
  );
  await runMigrations(db, { files: [migration] });
  await insertSwaps(
    "(1, 3, 1, 0, 0, 10), (2, 1, 1, -7, 2, 6), (4, 1, 2, 2, -3, 8)",
  );

  let more = true;
  for (let step = 0; step < 10 && more; step++) {
    const { rows } = await db.query<{ more: boolean }>(
      "SELECT backfill_hourly_pool_price_step(1) AS more",
    );
    more = rows[0].more;
  }
  expect(more).toBe(false);
  await assertParity();

  await insertSwaps("(1, 4, 1, 3, -10, 11), (1, 5, 1, -2, 4, 1)");
  await assertParity();
  await db.exec(
    "DELETE FROM blocks WHERE chain_id = 1 AND block_number IN (1, 3)",
  );
  await assertParity();
  await db.exec("DELETE FROM blocks WHERE chain_id = 1 AND block_number = 2");
  await assertParity();
});
