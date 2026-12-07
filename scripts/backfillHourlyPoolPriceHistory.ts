import postgres from "postgres";
import { postgresTls } from "../src/_shared/pgTls";

const connectionString = process.env.PG_CONNECTION_STRING;
if (!connectionString) throw new Error("PG_CONNECTION_STRING must be set");

const hours = Number(process.env.BATCH_HOURS ?? 6);
const pause = Number(process.env.PAUSE_MS ?? 200);
if (!Number.isInteger(hours) || hours < 1 || hours > 24) {
  throw new Error("BATCH_HOURS must be an integer between 1 and 24");
}
if (!Number.isInteger(pause) || pause < 50) {
  throw new Error("PAUSE_MS must be an integer of at least 50");
}

const sql = postgres(connectionString, {
  ssl: postgresTls(),
  max: 1,
  connection: {
    application_name: "backfill-hourly-pool-price",
    statement_timeout: 10_000,
    lock_timeout: 1_000,
  },
});

try {
  for (let steps = 0; ; steps++) {
    const [{ more }] = await sql<{ more: boolean }[]>`
      SELECT backfill_hourly_pool_price_step(${hours}::integer) AS more
    `;
    if (!more || steps % 100 === 0) {
      const [progress] = await sql`
        SELECT through_pool, last_pool, next_hour FROM hourly_pool_price_backfill
      `;
      console.log(progress);
    }
    if (!more) break;
    await Bun.sleep(pause);
  }
} catch (error) {
  // Do not log connection parameters. Every completed step is checkpointed.
  console.error(
    "Backfill stopped; rerun to resume.",
    error instanceof postgres.PostgresError ? error.code : "connection error",
  );
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
