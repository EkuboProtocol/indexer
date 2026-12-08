import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { createMigrationDatabase, runMigrations } from "../helpers/db";

const parity = `
WITH source AS (
  SELECT 'tvl' AS metric, pk.chain_id, h.hour, h.token, h.delta AS amount, 0::numeric AS fees, 0::numeric AS ve33_fees
  FROM hourly_tvl_delta_by_token h JOIN pool_keys pk USING (pool_key_id)
  UNION ALL
  SELECT 'volume', pk.chain_id, h.hour, h.token, h.volume, h.fees, h.ve33_fees
  FROM hourly_volume_by_token h JOIN pool_keys pk USING (pool_key_id)
), expected AS (
  SELECT metric, daily, CASE WHEN daily THEN date_trunc('day', hour, 'UTC') ELSE hour END AS bucket,
         chain_id, token, sum(amount), sum(fees), sum(ve33_fees), count(*)
  FROM source CROSS JOIN (VALUES (false), (true)) AS d(daily)
  WHERE hour >= (SELECT since FROM overview_rollup_coverage)
  GROUP BY 1, 2, 3, 4, 5
)
(SELECT * FROM expected EXCEPT SELECT * FROM overview_token_rollups)
UNION ALL
(SELECT * FROM overview_token_rollups EXCEPT SELECT * FROM expected)
`;

test("overview rollups preserve exact UTC amounts and row presence through seeding and reorgs", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      SET TIME ZONE 'America/New_York';
      CREATE TABLE pool_keys (pool_key_id bigint PRIMARY KEY, chain_id bigint NOT NULL);
      CREATE TABLE hourly_tvl_delta_by_token (
        pool_key_id bigint REFERENCES pool_keys, hour timestamptz, token numeric, delta numeric NOT NULL,
        PRIMARY KEY (pool_key_id, hour, token)
      );
      CREATE TABLE hourly_volume_by_token (
        pool_key_id bigint REFERENCES pool_keys, hour timestamptz, token numeric,
        volume numeric NOT NULL, fees numeric NOT NULL, ve33_fees numeric NOT NULL,
        PRIMARY KEY (pool_key_id, hour, token)
      );
      INSERT INTO pool_keys VALUES (1, 10), (2, 10), (3, 11);
      INSERT INTO hourly_tvl_delta_by_token VALUES
        (1, date_trunc('day', now(), 'UTC') - interval '1 hour', 7, 75),
        (2, date_trunc('day', now(), 'UTC') - interval '1 hour', 7, -75),
        (1, date_trunc('day', now(), 'UTC'), 7, 8),
        (2, date_trunc('day', now(), 'UTC') - interval '1000 hours', 7, 42);
      INSERT INTO hourly_volume_by_token VALUES
        (1, date_trunc('day', now(), 'UTC'), 7, 1e30, 12, 7),
        (3, date_trunc('day', now(), 'UTC'), 7, 9, 2, 1);
    `);
    await db.transaction(async (tx) => {
      await tx.exec(
        await Bun.file(
          "migrations/00145_overview_token_rollups/index.sql",
        ).text(),
      );
    });
    await db.exec(`
      UPDATE hourly_volume_by_token SET ve33_fees = 22 WHERE pool_key_id = 1;
      INSERT INTO pool_keys VALUES (4, 10);
      INSERT INTO hourly_volume_by_token VALUES (4, date_trunc('day', now(), 'UTC'), 7, 3, 1, 9);
      SELECT backfill_overview_token_rollups_step(1);
      UPDATE hourly_tvl_delta_by_token SET delta = 11 WHERE pool_key_id = 1 AND delta = 8;
      DELETE FROM hourly_volume_by_token WHERE pool_key_id = 3;
      SELECT backfill_overview_token_rollups_step(64);
      SELECT backfill_overview_token_rollups_step(64);
      SELECT backfill_overview_token_rollups_step(64);
    `);
    expect((await db.query(parity)).rows).toEqual([]);
    await db.exec(`
      DELETE FROM hourly_tvl_delta_by_token WHERE pool_key_id = 1;
      DELETE FROM hourly_volume_by_token WHERE pool_key_id = 1;
      INSERT INTO hourly_volume_by_token VALUES (4, date_trunc('day', now(), 'UTC'), 7, 4, 5, 6)
      ON CONFLICT (pool_key_id, hour, token) DO UPDATE SET volume = EXCLUDED.volume, fees = EXCLUDED.fees;
      INSERT INTO hourly_tvl_delta_by_token VALUES
        (3, date_trunc('day', now(), 'UTC'), 7, 0),
        (3, date_trunc('day', now(), 'UTC') + interval '1 hour', 7, 10);
      DELETE FROM hourly_tvl_delta_by_token WHERE pool_key_id = 3 AND delta = 10;
    `);
    expect((await db.query(parity)).rows).toEqual([]);
  } finally {
    await db.close();
  }
});

test("the overview migration applies after the complete indexer schema", async () => {
  const db = createMigrationDatabase();
  try {
    await runMigrations(db);
    expect(
      (await db.query("SELECT * FROM overview_rollup_pending")).rows,
    ).toEqual([]);
  } finally {
    await db.close();
  }
});
