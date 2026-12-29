import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import {
  createClient,
  ensureIndexerCursor,
  runMigrations,
} from "../helpers/db.js";

const BEFORE = [
  "00001_chain_tables",
  "00002_core_tables",
  "00019_hourly_tables",
  "00026_hourly_tables_block_time",
  "00028_fees_accumulated_block_time",
  "00060_pool_config_v2",
  "00082_positions_protocol_fees",
  "00143_hourly_price_ohlc",
  "00144_hourly_pool_price_history",
];
const MIGRATION = "00159_ignored_swap_prices";

const CHAIN_ID = 1;
const EXTENSION = 77;
const TRADER = 91;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A swap of `amount0` for `amount1` that leaves the pool at `after`, a price in token1 per token0. */
type Swap = {
  pool: number;
  amount0: bigint;
  amount1: bigint;
  after: number;
  locker?: number;
};

let client: PGlite;
let nextBlock = 1;

/** Without fees, with a 1% fee, and with an extension. All trade the same pair. */
const FREE = 1;
const ONE_PERCENT = 2;
const EXTENDED = 3;

async function seed(db: PGlite) {
  await ensureIndexerCursor(db, CHAIN_ID);
  await db.query(
    `INSERT INTO pool_keys (pool_key_id, chain_id, core_address, pool_id, token0, token1, fee,
                            fee_denominator, tick_spacing, pool_extension)
     OVERRIDING SYSTEM VALUE
     VALUES (1, $1, 1, 1, 100, 200, 0, 1000000, 60, 0),
            (2, $1, 1, 2, 100, 200, 10000, 1000000, 60, 0),
            (3, $1, 1, 3, 100, 200, 0, 1000000, 60, $2)`,
    [CHAIN_ID, EXTENSION],
  );
}

/** Writes a block the way the worker does: with its swaps, in one transaction. */
async function addBlock(db: PGlite, time: number, swaps: Swap[]) {
  const block = nextBlock++;
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
       VALUES ($1, $2, $3, $4, $5)`,
      [CHAIN_ID, block, block, new Date(time), swaps.length],
    );
    for (const [index, swap] of swaps.entries()) {
      const sellsToken0 = swap.amount0 > 0n;
      await tx.query(
        `INSERT INTO swaps (chain_id, block_number, transaction_index, event_index,
                            transaction_hash, emitter, pool_key_id, locker, delta0, delta1,
                            sqrt_ratio_after, tick_after, liquidity_after)
         VALUES ($1, $2, 0, $3, 1, 1, $4, $5, $6, $7, $8, 0, 1)`,
        [
          CHAIN_ID,
          block,
          index,
          swap.pool,
          swap.locker ?? TRADER,
          swap.amount0.toString(),
          (sellsToken0 ? -swap.amount1 : swap.amount1).toString(),
          sqrtRatio(swap.after).toString(),
        ],
      );
    }
  });
  return block;
}

function sqrtRatio(price: number): bigint {
  return BigInt(Math.round(Math.sqrt(price) * 2 ** 40)) << 88n;
}

const buy = (pool: number, amount0: bigint, price: number, after = price) => ({
  pool,
  amount0: -amount0,
  amount1: BigInt(Math.round(Number(amount0) * price)),
  after,
});
const sell = (pool: number, amount0: bigint, price: number, after = price) => ({
  ...buy(pool, amount0, price, after),
  amount0,
});

async function removeBlocksFrom(db: PGlite, block: number) {
  await db.query(
    `DELETE FROM blocks WHERE chain_id = $1 AND block_number >= $2`,
    [CHAIN_ID, block],
  );
}

async function rowsOf(db: PGlite, table: string) {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`,
  );
  return rows.map(({ row }) => row);
}

async function hours(db: PGlite) {
  const { rows } = await db.query<{
    hour: Date;
    price: number;
    low: number;
    high: number;
    swaps: number;
  }>(
    `SELECT hour, (total / k_volume)::float8 AS price, min_price::float8 AS low,
            max_price::float8 AS high, swap_count AS swaps
     FROM hourly_price_data ORDER BY hour`,
  );
  return rows.map(({ price, low, high, swaps }) => ({
    price: Number(price.toFixed(6)),
    low,
    high,
    swaps,
  }));
}

const ignoredCount = async (db: PGlite) =>
  (await rowsOf(db, "ignored_swap_prices")).length;

beforeAll(async () => {
  client = await createClient({ files: [...BEFORE, MIGRATION] });
  await seed(client);
});

beforeEach(async () => {
  await removeBlocksFrom(client, 0);
  nextBlock = 1;
});

afterAll(async () => {
  await client.close();
});

test("a round trip within one block leaves the hour's price alone and still counts as volume", async () => {
  await addBlock(client, T0, [sell(FREE, 1_000n, 100)]);
  const before = await rowsOf(client, "hourly_price_data");

  await addBlock(client, T0 + MINUTE, [
    sell(FREE, 1_000_000n, 1, 0.01),
    buy(FREE, 1_000_000n, 1, 100),
  ]);

  expect(await rowsOf(client, "hourly_price_data")).toEqual(before);
  expect(await hours(client)).toEqual([
    { price: 100, low: 100, high: 100, swaps: 1 },
  ]);
  expect(await ignoredCount(client)).toBe(2);

  const { rows: volume } = await client.query(
    `SELECT token::int AS token, volume::int8 AS volume FROM hourly_volume_by_token ORDER BY token`,
  );
  expect(volume).toEqual([
    { token: 100, volume: 1_001_000 },
    { token: 200, volume: 1_000_000 },
  ]);
  const { rows: chart } = await client.query(
    `SELECT swap_count FROM hourly_pool_price_history`,
  );
  expect(chart).toEqual([{ swap_count: 3 }]);
});

test("prices that lasted always count", async () => {
  await addBlock(client, T0, [sell(FREE, 1_000n, 100)]);
  // Alone in its block, however far away.
  await addBlock(client, T0 + MINUTE, [sell(FREE, 1_000n, 75, 50)]);
  // Down in two steps, and it stays there.
  await addBlock(client, T0 + 2 * MINUTE, [
    sell(FREE, 1_000n, 45, 40),
    sell(FREE, 1_000n, 35, 30),
  ]);
  // Back within 2%, and a fee that explains the rest of the difference.
  await addBlock(client, T0 + 3 * MINUTE, [
    sell(FREE, 1_000n, 29.7, 29.5),
    buy(FREE, 1_000n, 29.7, 30),
  ]);
  await addBlock(client, T0 + 4 * MINUTE, [sell(ONE_PERCENT, 100_000n, 30)]);
  await addBlock(client, T0 + 5 * MINUTE, [
    sell(ONE_PERCENT, 100_000n, 29.2, 29.3),
    buy(ONE_PERCENT, 100_000n, 30.2, 30),
  ]);

  expect(await ignoredCount(client)).toBe(0);
  expect((await hours(client))[0]).toMatchObject({ low: 29.2, swaps: 9 });
});

test("the limit is 2% in either direction", async () => {
  await addBlock(client, T0, [sell(FREE, 1_000n, 100)]);
  await addBlock(client, T0 + MINUTE, [
    sell(FREE, 1_000n, 98.1),
    buy(FREE, 1_000n, 98.1, 100),
  ]);
  await addBlock(client, T0 + 2 * MINUTE, [
    buy(FREE, 1_000n, 101.9),
    sell(FREE, 1_000n, 101.9, 100),
  ]);
  expect(await ignoredCount(client)).toBe(0);

  await addBlock(client, T0 + 3 * MINUTE, [
    sell(FREE, 1_000n, 97.9),
    buy(FREE, 1_000n, 97.9, 100),
  ]);
  expect(await ignoredCount(client)).toBe(2);
  await addBlock(client, T0 + 4 * MINUTE, [
    buy(FREE, 1_000n, 102.1),
    sell(FREE, 1_000n, 102.1, 100),
  ]);
  expect(await ignoredCount(client)).toBe(4);
});

test("a pool's first block and other pools do not count as a price before", async () => {
  await addBlock(client, T0, [sell(ONE_PERCENT, 1_000n, 100)]);
  await addBlock(client, T0 + MINUTE, [
    sell(FREE, 1_000n, 10, 1),
    buy(FREE, 1_000n, 10, 100),
    sell(ONE_PERCENT, 1_000n, 100),
  ]);

  expect(await ignoredCount(client)).toBe(0);
});

test("the pool's own extension trades at real prices", async () => {
  await addBlock(client, T0, [sell(EXTENDED, 1_000n, 100)]);
  // The extension fills an order far away, and a trader brings the pool back.
  await addBlock(client, T0 + MINUTE, [
    { ...sell(EXTENDED, 1_000n, 75, 50), locker: EXTENSION },
    buy(EXTENDED, 1_000n, 75, 100),
  ]);
  expect(await ignoredCount(client)).toBe(0);

  // A trader who goes beyond the extension's price is still ignored.
  await addBlock(client, T0 + 2 * MINUTE, [
    { ...sell(EXTENDED, 1_000n, 75, 50), locker: EXTENSION },
    sell(EXTENDED, 1_000n, 20, 10),
    buy(EXTENDED, 1_000n, 20, 100),
  ]);
  expect(await ignoredCount(client)).toBe(2);
});

test("an amount too small to express the price does not count as a move", async () => {
  await addBlock(client, T0, [sell(FREE, 1_000n, 1.5)]);
  await addBlock(client, T0 + MINUTE, [
    { pool: FREE, amount0: 1n, amount1: 1n, after: 1.5 },
    { pool: FREE, amount0: -1n, amount1: 2n, after: 1.5 },
  ]);

  expect(await ignoredCount(client)).toBe(0);
});

test("an hour with nothing but passing prices has no price", async () => {
  await addBlock(client, T0, [sell(FREE, 1_000n, 100)]);
  await addBlock(client, T0 + HOUR, [
    sell(FREE, 1_000n, 10, 1),
    buy(FREE, 1_000n, 10, 100),
  ]);

  expect(await hours(client)).toHaveLength(1);
});

test("removing blocks restores the hours exactly", async () => {
  const tables = [
    "hourly_price_data",
    "hourly_volume_by_token",
    "hourly_pool_price_history",
    "ignored_swap_prices",
  ];
  const state = () => Promise.all(tables.map((t) => rowsOf(client, t)));

  await addBlock(client, T0, [sell(FREE, 1_000n, 100)]);
  await addBlock(client, T0 + MINUTE, [
    sell(FREE, 5_000n, 10, 1),
    buy(FREE, 5_000n, 10, 101),
  ]);
  const before = await state();
  const orphaned = await addBlock(client, T0 + 2 * MINUTE, [
    sell(FREE, 7_000n, 100, 99),
    sell(FREE, 9_000n, 10, 1),
    buy(FREE, 9_000n, 10, 102),
  ]);
  expect(await ignoredCount(client)).toBe(4);

  await removeBlocksFrom(client, orphaned);
  expect(await state()).toEqual(before);

  await removeBlocksFrom(client, 0);
  expect(await state()).toEqual([[], [], [], []]);
});

// Deterministic PRNG so failures reproduce.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Three days of blocks, a third of them with several swaps in a pool. */
function randomHistory(seed: number, blocks: number) {
  const random = rng(seed);
  const last = new Map<number, number>();
  return Array.from({ length: blocks }, (_, i) => {
    const swaps: Swap[] = [];
    const count = random() < 0.4 ? 2 + Math.floor(random() * 4) : 1;
    for (let j = 0; j < count; j++) {
      const pool = 1 + Math.floor(random() * 3);
      const from = last.get(pool) ?? 100;
      const back = random() < 0.4;
      const after = back ? 100 : from * (0.6 + random() * 0.8);
      const amount = BigInt(1 + Math.floor(random() ** 4 * 1e6));
      const swap = after < from ? sell : buy;
      const byExtension = pool === EXTENDED && random() < 0.3;
      swaps.push({
        ...swap(pool, amount, Math.sqrt(from * after), after),
        ...(byExtension ? { locker: EXTENSION } : {}),
      });
      last.set(pool, after);
    }
    return {
      time: T0 + Math.floor((i * 72 * HOUR) / blocks / 1000) * 1000,
      swaps,
    };
  });
}

const WHOLE = 1_000_000n;
const FEE: Record<number, bigint> = {
  [FREE]: 0n,
  [ONE_PERCENT]: 10_000n,
  [EXTENDED]: 0n,
};
const abs = (x: bigint) => (x < 0n ? -x : x);
const square = (x: bigint) => x * x;

/** The rule for one swap, written out again without SQL. Prices are squared sqrt ratios. */
function priceDidNotLast(
  swap: Swap,
  poolPrices: bigint[],
  lasting: bigint[],
): boolean {
  const low = lasting.reduce((a, b) => (a < b ? a : b));
  const high = lasting.reduce((a, b) => (a > b ? a : b));
  const kept = WHOLE - FEE[swap.pool];
  const paid = swap.amount1 << 256n;
  const got = abs(swap.amount0);
  return (
    poolPrices.some((p) => p * 100n < low * 98n || p * 98n > high * 100n) &&
    (paid * WHOLE * 100n < got * low * kept * 98n ||
      paid * kept * 98n > got * high * WHOLE * 100n)
  );
}

/** The ignored swaps of a history as "block:index". */
function expectedIgnored(history: { swaps: Swap[] }[]) {
  const last = new Map<number, bigint>();
  const ignored: string[] = [];
  for (const [i, { swaps }] of history.entries()) {
    for (const pool of new Set(swaps.map((s) => s.pool))) {
      const own = [...swaps.entries()].filter(([, s]) => s.pool === pool);
      const start = last.get(pool);
      const prices = own.map(([, s]) => square(sqrtRatio(s.after)));
      const end = prices[prices.length - 1];
      last.set(pool, end);
      if (start === undefined || own.length === 1) continue;

      const byExtension = own.map(([, s]) => s.locker === EXTENSION);
      const lasting = [start, end, ...prices.filter((_, j) => byExtension[j])];
      const before = [start, ...prices];
      for (const [j, [index, swap]] of own.entries()) {
        const moved = [before[j], prices[j]];
        if (!byExtension[j] && priceDidNotLast(swap, moved, lasting))
          ignored.push(`${i + 1}:${index}`);
      }
    }
  }
  return ignored.sort();
}

async function storedIgnored(db: PGlite) {
  const { rows } = await db.query<{ id: string }>(
    `SELECT s.block_number || ':' || s.event_index AS id
     FROM ignored_swap_prices i JOIN swaps s USING (chain_id, event_id, block_time)`,
  );
  return rows.map(({ id }) => id).sort();
}

/** Every pair hour computed again from the swaps that count, with its stored dust limits. */
async function expectHoursMatchSwaps(db: PGlite) {
  const { rows } = await db.query(`
    WITH counted AS (
      SELECT date_trunc('hour', s.block_time) AS hour, s.event_id, ABS(s.delta0) AS a0, ABS(s.delta1) AS a1,
             ABS(s.delta1 / NULLIF(s.delta0, 0)) AS price
      FROM swaps s
      WHERE NOT EXISTS (SELECT 1 FROM ignored_swap_prices i
                        WHERE i.chain_id = s.chain_id AND i.event_id = s.event_id)
    ), sums AS (
      SELECT hour, SUM(a0 * a1) AS k_volume, SUM(a1 * a1) AS total, MIN(price) AS min_price, MAX(price) AS max_price,
             (ARRAY_AGG(price ORDER BY event_id))[1] AS open_price, (ARRAY_AGG(price ORDER BY event_id DESC))[1] AS close_price,
             SUM(a0) AS volume0, SUM(a1) AS volume1, COUNT(*)::int4 AS swap_count
      FROM counted GROUP BY hour
    ), stored AS (
      SELECT hour, k_volume, total, min_price, max_price, open_price, close_price, volume0, volume1, swap_count
      FROM hourly_price_data
    )
    (SELECT 'missing' AS side, * FROM (TABLE sums EXCEPT TABLE stored) a)
    UNION ALL
    (SELECT 'extra', * FROM (TABLE stored EXCEPT TABLE sums) b)`);
  expect(rows).toEqual([]);
}

test("matches the rule written out in TypeScript, over random blocks and reorgs", async () => {
  for (const seed of [1, 2, 3]) {
    await removeBlocksFrom(client, 0);
    nextBlock = 1;
    const history = randomHistory(seed, 120);
    for (const { time, swaps } of history) await addBlock(client, time, swaps);

    const expected = expectedIgnored(history);
    expect(expected.length).toBeGreaterThan(10);
    expect(await storedIgnored(client)).toEqual(expected);
    await expectHoursMatchSwaps(client);

    // A reorg, and other blocks in its place.
    await removeBlocksFrom(client, 81);
    nextBlock = 81;
    const fork = randomHistory(seed + 100, 120).slice(80);
    for (const { time, swaps } of fork) await addBlock(client, time, swaps);
    expect(await storedIgnored(client)).toEqual(
      expectedIgnored([...history.slice(0, 80), ...fork]),
    );
    await expectHoursMatchSwaps(client);
  }
});

test("repairs existing hours: the last day at once, the rest in steps", async () => {
  const history = randomHistory(4, 120);
  const db = await createClient({ files: BEFORE });
  await seed(db);
  nextBlock = 1;
  for (const { time, swaps } of history) await addBlock(db, time, swaps);
  const volume = await rowsOf(db, "hourly_volume_by_token");
  const charts = await rowsOf(db, "hourly_pool_price_history");

  await runMigrations(db, { files: [MIGRATION] });

  const expected = expectedIgnored(history);
  const lastDay = T0 + Math.floor(history.at(-1)!.time / HOUR) * HOUR - T0;
  const recent = expected.filter(
    (id) => history[Number(id.split(":")[0]) - 1].time >= lastDay - 24 * HOUR,
  );
  expect(recent.length).toBeGreaterThan(0);
  expect(recent.length).toBeLessThan(expected.length);
  expect(await storedIgnored(db)).toEqual(recent);

  // No time left: nothing happens. Then a few blocks at a time until all are done.
  const step = async (batch: number, budget: string) =>
    (
      await db.query<{ done: boolean }>(
        `SELECT repair_passing_prices_step($1, $2) AS done`,
        [batch, budget],
      )
    ).rows[0].done;
  expect(await step(2, "0 seconds")).toBe(false);
  expect(await storedIgnored(db)).toEqual(recent);
  expect(await step(2, "1 minute")).toBe(true);
  expect(await step(2, "1 minute")).toBe(true);

  expect(await storedIgnored(db)).toEqual(expected);
  await expectHoursMatchSwaps(db);
  expect(await rowsOf(db, "hourly_volume_by_token")).toEqual(volume);
  expect(await rowsOf(db, "hourly_pool_price_history")).toEqual(charts);
  await db.close();
});

test("a repair step stops at the first block after its time is up", async () => {
  const db = await createClient({ files: BEFORE });
  await seed(db);
  nextBlock = 1;
  for (const hour of [0, 1, 2, 48])
    await addBlock(db, T0 + hour * HOUR, [buy(FREE, 1_000n, 1)]);
  await runMigrations(db, { files: [MIGRATION] });

  // Checking one block now takes longer than a step may.
  await db.exec(`
    CREATE OR REPLACE FUNCTION ignore_passing_prices(p_chain_id int8, p_block_number int8) RETURNS void AS $$
    DECLARE v_until timestamptz := clock_timestamp() + INTERVAL '600 milliseconds';
    BEGIN
      WHILE clock_timestamp() < v_until LOOP END LOOP;
    END;
    $$ LANGUAGE plpgsql`);

  const repairedFrom: string[] = [];
  for (let i = 0; i < 4; i++) {
    await db.query(
      `SELECT repair_passing_prices_step(1000, '500 milliseconds')`,
    );
    const { rows } = await db.query<{ state: string }>(
      `SELECT from_block || CASE WHEN done THEN ' done' ELSE '' END AS state FROM passing_price_repair`,
    );
    repairedFrom.push(rows[0].state);
  }
  expect(repairedFrom).toEqual(["3", "2", "1", "1 done"]);
  await db.close();
});
