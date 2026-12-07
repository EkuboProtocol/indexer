import { beforeAll, afterAll, test, expect } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { createClient, ensureIndexerCursor } from "../helpers/db.js";

const MIGRATION_FILES = [
  "00001_chain_tables",
  "00002_core_tables",
  "00019_hourly_tables",
  "00026_hourly_tables_block_time",
  "00028_fees_accumulated_block_time",
  "00060_pool_config_v2",
  "00082_positions_protocol_fees",
  "00143_hourly_price_ohlc",
] as const;

const CHAIN_ID = 1;
const ETH = "0";
const TOKEN_A = "100";
const TOKEN_B = "200";
const T0 = Date.parse("2024-01-01T00:00:00Z");
const HOUR = 3_600_000;

let client: PGlite;
let nextPoolId = 1;

beforeAll(async () => {
  client = await createClient({ files: [...MIGRATION_FILES] });
  await ensureIndexerCursor(client, CHAIN_ID);
});

afterAll(async () => {
  await client.close();
});

async function insertPool(token0: string, token1: string) {
  const {
    rows: [{ pool_key_id }],
  } = await client.query<{ pool_key_id: number }>(
    `INSERT INTO pool_keys (chain_id, core_address, pool_id, token0, token1, fee,
                            fee_denominator, tick_spacing, pool_extension)
     VALUES ($1, 1, $2, $3, $4, 100, 1000000, 60, 0)
     RETURNING pool_key_id`,
    [CHAIN_ID, nextPoolId++, token0, token1],
  );
  return Number(pool_key_id);
}

let nextBlock = 1;

async function insertBlock(time: number) {
  const blockNumber = nextBlock++;
  await client.query(
    `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
     VALUES ($1, $2, $3, $4, 0)`,
    [CHAIN_ID, blockNumber, blockNumber, new Date(time)],
  );
  return blockNumber;
}

async function insertSwap(
  blockNumber: number,
  index: number,
  poolKeyId: number,
  delta0: bigint,
  delta1: bigint,
) {
  await client.query(
    `INSERT INTO swaps (chain_id, block_number, transaction_index, event_index,
                        transaction_hash, emitter, pool_key_id, locker, delta0,
                        delta1, sqrt_ratio_after, tick_after, liquidity_after)
     VALUES ($1, $2, $3, 0, 1, 1, $4, 1, $5, $6, 1, 0, 1)`,
    [
      CHAIN_ID,
      blockNumber,
      index,
      poolKeyId,
      delta0.toString(),
      delta1.toString(),
    ],
  );
}

// Deterministic PRNG so failures reproduce.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** The OHLC columns as the API would compute them from swaps today, but with
 *  each row's stored thresholds. */
const REFERENCE = `
  SELECT pk.token0::text, pk.token1::text, date_trunc('hour', s.block_time) AS hour,
         MIN(ABS(s.delta1 / s.delta0))::text AS min_price,
         MAX(ABS(s.delta1 / s.delta0))::text AS max_price,
         (ARRAY_AGG(ABS(s.delta1 / s.delta0) ORDER BY s.block_time, s.event_id))[1]::text AS open_price,
         (ARRAY_AGG(ABS(s.delta1 / s.delta0) ORDER BY s.block_time DESC, s.event_id DESC))[1]::text AS close_price,
         SUM(ABS(s.delta0))::text AS volume0,
         SUM(ABS(s.delta1))::text AS volume1,
         COUNT(*)::int AS swap_count
  FROM swaps s
  JOIN pool_keys pk ON pk.pool_key_id = s.pool_key_id
  JOIN hourly_price_data h ON h.chain_id = pk.chain_id AND h.token0 = pk.token0
       AND h.token1 = pk.token1 AND h.hour = date_trunc('hour', s.block_time)
  WHERE s.delta0 <> 0 AND s.delta1 <> 0
    AND ABS(s.delta0) > h.dust_threshold0 AND ABS(s.delta1) > h.dust_threshold1
  GROUP BY 1, 2, 3
`;

async function expectMatchesSwaps() {
  const { rows: missing } = await client.query(
    `SELECT * FROM hourly_price_data WHERE dust_threshold0 IS NULL OR swap_count IS NULL`,
  );
  expect(missing).toEqual([]);

  const { rows: diff } = await client.query(`
    WITH ref AS (${REFERENCE}),
    stored AS (
      SELECT token0::text, token1::text, hour, min_price::text, max_price::text,
             open_price::text, close_price::text, volume0::text, volume1::text, swap_count
      FROM hourly_price_data WHERE swap_count > 0
    )
    (SELECT 'missing' AS side, * FROM (SELECT * FROM ref EXCEPT SELECT * FROM stored) a)
    UNION ALL
    (SELECT 'extra' AS side, * FROM (SELECT * FROM stored EXCEPT SELECT * FROM ref) b)
  `);
  expect(diff).toEqual([]);

  // Thresholds are the formula evaluated at the row's hour.
  const { rows: thresholds } = await client.query(`
    SELECT * FROM hourly_price_data
    WHERE dust_threshold0 <> hourly_price_dust_threshold(chain_id, token0, hour)
       OR dust_threshold1 <> hourly_price_dust_threshold(chain_id, token1, hour)
  `);
  expect(thresholds).toEqual([]);
}

test("hourly OHLC follows swaps, reorgs and the backfill", async () => {
  const ethA = await insertPool(ETH, TOKEN_A);
  const ethB = await insertPool(ETH, TOKEN_B);
  const abPools = [
    await insertPool(TOKEN_A, TOKEN_B),
    await insertPool(TOKEN_A, TOKEN_B),
  ];
  const random = rng(42);
  const amount = (scale: bigint) =>
    BigInt(Math.floor(random() * 1000)) * scale +
    BigInt(Math.floor(random() * 3));

  // Price A at ~2000 per ETH and B at ~3 per ETH, then 6 hours of trading,
  // including dust-sized swaps, zero deltas and multiple blocks per hour.
  for (let h = 0; h < 6; h++) {
    for (let b = 0; b < 4; b++) {
      const block = await insertBlock(T0 + h * HOUR + b * 600_000);
      let index = 0;
      const eth = amount(10n ** 15n) + 1n;
      await insertSwap(block, index++, ethA, eth, -eth * 2000n);
      await insertSwap(block, index++, ethB, -eth, eth * 3n);
      for (let k = 0; k < 4; k++) {
        const scale = random() < 0.3 ? 1n : 10n ** 16n;
        const d0 = random() < 0.1 ? 0n : amount(scale);
        const d1 = -(d0 * BigInt(1500 + Math.floor(random() * 1000))) / 2000n;
        const pool = abPools[Math.floor(random() * abPools.length)];
        await insertSwap(block, index++, pool, d0, random() < 0.05 ? 0n : d1);
      }
    }
  }

  const { rows: dust } = await client.query<{ t0: string; t1: string }>(
    `SELECT dust_threshold0::text AS t0, dust_threshold1::text AS t1
     FROM hourly_price_data WHERE token0 = $1 AND token1 = $2 ORDER BY hour`,
    [TOKEN_A, TOKEN_B],
  );
  expect(dust[0]).toEqual({ t0: "0", t1: "0" });
  expect(BigInt(dust[5].t0)).toBeGreaterThan(10n ** 18n);
  expect(BigInt(dust[5].t1)).toBeGreaterThan(10n ** 15n);
  await expectMatchesSwaps();

  // Reorg: drop the last block and one in the middle of hour 2 (out of order).
  await client.query(
    `DELETE FROM blocks WHERE chain_id = $1 AND block_number IN ($2, $3)`,
    [CHAIN_ID, nextBlock - 1, 10],
  );
  await expectMatchesSwaps();

  // Backfill: forget everything and rebuild it in small batches.
  const { rows: before } = await client.query<Record<string, unknown>>(
    `SELECT * FROM hourly_price_data ORDER BY chain_id, token0, token1, hour`,
  );
  await client.query(`
    UPDATE hourly_price_data SET dust_threshold0 = NULL, dust_threshold1 = NULL,
      min_price = NULL, max_price = NULL, open_price = NULL, open_event_id = NULL,
      close_price = NULL, close_event_id = NULL, volume0 = NULL, volume1 = NULL,
      swap_count = NULL
  `);

  // A swap landing in a row that is not backfilled yet completes it from swaps.
  const late = await insertBlock(T0 + 5 * HOUR + 3_000_000);
  await insertSwap(late, 0, abPools[0], 10n ** 19n, -(10n ** 19n));

  let cursor: [string, string, string] = ["-1", "-1", "1970-01-01T00:00:00Z"];
  let total = 0;
  for (;;) {
    const {
      rows: [r],
    } = await client.query<{
      examined: number;
      updated: number;
      last_token0: string | null;
      last_token1: string | null;
      last_hour: Date | null;
    }>(`SELECT * FROM backfill_hourly_price_ohlc($1, $2, $3, $4, 5)`, [
      CHAIN_ID,
      ...cursor,
    ]);
    if (r.examined === 0) break;
    total += r.updated;
    cursor = [
      String(r.last_token0),
      String(r.last_token1),
      r.last_hour!.toISOString(),
    ];
  }
  expect(total).toBe(before.length - 1);
  await expectMatchesSwaps();

  const { rows: after } = await client.query<Record<string, unknown>>(
    `SELECT * FROM hourly_price_data ORDER BY chain_id, token0, token1, hour`,
  );
  // Apart from the late swap's row, the backfill reproduces the live trigger.
  const lateHour = new Date(T0 + 5 * HOUR).getTime();
  const strip = (rows: Record<string, unknown>[]) =>
    rows.filter(
      (r) =>
        !(
          r.token0 === TOKEN_A &&
          r.token1 === TOKEN_B &&
          (r.hour as Date).getTime() === lateHour
        ),
    );
  expect(strip(after)).toEqual(strip(before));

  // The pg_cron step walks the same backfill from its progress table.
  await client.query(`
    UPDATE hourly_price_data SET dust_threshold0 = NULL, dust_threshold1 = NULL,
      min_price = NULL, max_price = NULL, open_price = NULL, open_event_id = NULL,
      close_price = NULL, close_event_id = NULL, volume0 = NULL, volume1 = NULL,
      swap_count = NULL
  `);
  await client.query(
    `INSERT INTO hourly_price_ohlc_backfill (chain_id) VALUES ($1)`,
    [CHAIN_ID],
  );
  const {
    rows: [step],
  } = await client.query<{ updated: string }>(
    `SELECT hourly_price_ohlc_backfill_step(4, '1 hour')::text AS updated`,
  );
  expect(Number(step.updated)).toBe(after.length);
  const {
    rows: [progress],
  } = await client.query<{ done: boolean; examined: string }>(
    `SELECT done, examined::text FROM hourly_price_ohlc_backfill`,
  );
  expect(progress).toEqual({ done: true, examined: String(after.length) });
  await expectMatchesSwaps();
  const { rows: rebuilt } = await client.query<Record<string, unknown>>(
    `SELECT * FROM hourly_price_data ORDER BY chain_id, token0, token1, hour`,
  );
  expect(rebuilt).toEqual(after);
});
