import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { createClient } from "../helpers/db.js";

let client: PGlite;

beforeAll(async () => {
  client = await createClient();
});

afterAll(async () => {
  await client.close();
});

test("all migrations apply successfully", async () => {
  const {
    rows: [{ result }],
  } = await client.query<{ result: number }>(
    `SELECT count(1) as result FROM information_schema.tables WHERE table_schema = 'public'`,
  );

  // 00129 adds two extension tables and the latest-event view; 00134 adds
  // the hourly token price history; 00137 adds the TWAMM hourly volume ledger;
  // 00139 adds five MEVCapture v2.1 tables and the pool-states view; 00141
  // adds the token UI multiplier table and its effective-value view; 00142
  // adds eight zero-seed launch tables and the launch claims view; 00143 adds
  // the hourly OHLC backfill progress table; 00144 adds the hourly per-pool
  // summary and its backfill progress table; 00145 adds the overview rollup,
  // pending pool and coverage tables; 00146 adds daily token-price closes
  // and their backfill/prune state table; 00147 adds two Launchy tables and three views;
  // 00148 adds the forward capture checkpoint and candidate block journal;
  // 00149 adds the Launchy symbol candidates view; 00151 adds the Launchy
  // pool state table; 00152 adds the list_tags column to erc20_tokens; 00153
  // adds seven EVM limit order book and sync state tables.
  expect(result).toBe(131);
});

test("chain tables refresh planner statistics after one percent changes", async () => {
  const { rows } = await client.query<{ relname: string }>(`
    SELECT relname FROM pg_class
    WHERE relnamespace = 'public'::regnamespace
      AND relname IN ('blocks', 'position_updates', 'swaps')
      AND 'autovacuum_analyze_scale_factor=0.01' = ANY(reloptions)
    ORDER BY relname
  `);
  expect(rows.map((row) => row.relname)).toEqual([
    "blocks",
    "position_updates",
    "swaps",
  ]);
});
