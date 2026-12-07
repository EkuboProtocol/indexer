/**
 * Fill hourly_price_data's OHLC columns for the rows written before 00143.
 *
 *   PG_CONNECTION_STRING=... bun scripts/backfillHourlyPriceOhlc.ts [chainId ...]
 *
 * Walks each chain's rows in primary key order through
 * backfill_hourly_price_ohlc, BATCH rows per transaction, sleeping PAUSE_MS
 * between batches so the indexer's writes and the API's reads keep priority.
 * Idempotent and resumable: rows that already have thresholds are skipped, so
 * it can be stopped and rerun at any time, also beside the live trigger.
 * Without chain ids it does every chain present in hourly_price_data.
 */
import postgres from "postgres";
import { postgresTls } from "../src/_shared/pgTls";

const BATCH = Number(process.env.BATCH ?? 2000);
const PAUSE_MS = Number(process.env.PAUSE_MS ?? 200);
const STATEMENT_TIMEOUT_MS = Number(process.env.STATEMENT_TIMEOUT_MS ?? 60_000);

const connectionString = process.env.PG_CONNECTION_STRING;
if (!connectionString) throw new Error("PG_CONNECTION_STRING must be set");

const sql = postgres(connectionString, {
  ssl: postgresTls(),
  max: 1,
  types: { bigint: postgres.BigInt },
  connection: {
    application_name: "backfill-hourly-price-ohlc",
    statement_timeout: STATEMENT_TIMEOUT_MS,
  },
});

type Cursor = { token0: string; token1: string; hour: Date };

async function backfillChain(chainId: string) {
  let cursor: Cursor = { token0: "-1", token1: "-1", hour: new Date(0) };
  let examined = 0;
  let updated = 0;
  const startedAt = Date.now();

  for (;;) {
    const [row] = await sql<
      {
        examined: number;
        updated: number;
        last_token0: string | null;
        last_token1: string | null;
        last_hour: Date | null;
      }[]
    >`
      SELECT examined, updated, last_token0::text, last_token1::text, last_hour
      FROM backfill_hourly_price_ohlc(
        ${chainId}::int8, ${cursor.token0}::numeric, ${cursor.token1}::numeric,
        ${cursor.hour}::timestamptz, ${BATCH}::int
      )
    `;
    if (!row || row.examined === 0 || row.last_hour === null) break;

    examined += row.examined;
    updated += row.updated;
    cursor = {
      token0: row.last_token0!,
      token1: row.last_token1!,
      hour: row.last_hour,
    };
    console.log(
      `chain ${chainId}: examined ${examined}, updated ${updated}, at ${cursor.hour.toISOString()}, ${Math.round((Date.now() - startedAt) / 1000)} s`,
    );
    await Bun.sleep(PAUSE_MS);
  }

  console.log(
    `chain ${chainId}: done, ${updated} of ${examined} rows filled in ${Math.round((Date.now() - startedAt) / 1000)} s`,
  );
}

async function main() {
  const requested = process.argv.slice(2);
  const chainIds =
    requested.length > 0
      ? requested
      : (
          await sql<{ chain_id: string }[]>`
            SELECT DISTINCT chain_id::text AS chain_id FROM hourly_price_data ORDER BY 1
          `
        ).map((r) => r.chain_id);

  for (const chainId of chainIds) await backfillChain(chainId);

  const [{ remaining }] = await sql<{ remaining: string }[]>`
    SELECT COUNT(*)::text AS remaining FROM hourly_price_data WHERE dust_threshold0 IS NULL
  `;
  console.log(`rows still without OHLC: ${remaining}`);
}

try {
  await main();
} finally {
  await sql.end({ timeout: 5 });
}
