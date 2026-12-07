import postgres from "postgres";
import { postgresTls } from "../src/_shared/pgTls";

const connectionString = process.env.PG_CONNECTION_STRING;
if (!connectionString) throw new Error("PG_CONNECTION_STRING must be set");

const batchSize = Number(process.env.BATCH_POOLS ?? 16);
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 64) {
  throw new Error("BATCH_POOLS must be an integer between 1 and 64");
}

const sql = postgres(connectionString, {
  ssl: postgresTls(),
  max: 1,
  connection: {
    application_name: "backfill-overview-token-rollups",
    statement_timeout: 3_000,
    lock_timeout: 1_000,
  },
});

try {
  for (let steps = 0; ; steps++) {
    const [{ seeded }] = await sql<{ seeded: number }[]>`
      SELECT backfill_overview_token_rollups_step(${batchSize}::integer) AS seeded
    `;
    if (steps % 100 === 0 || seeded === 0) {
      const [{ pending }] = await sql<{ pending: number }[]>`
        SELECT count(*)::integer AS pending FROM overview_rollup_pending
      `;
      console.log({ pending });
      if (pending === 0) break;
    }
    await Bun.sleep(100);
  }
} catch (error) {
  console.error(
    "Backfill stopped; rerun to resume.",
    error instanceof postgres.PostgresError ? error.code : "connection error",
  );
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
