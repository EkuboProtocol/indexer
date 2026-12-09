import { expect, test } from "bun:test";
import {
  createMigrationDatabase,
  runMigrations,
  runMigrationsThrough,
} from "../helpers/db";

const chainId = "23448594291968334";
const migration = "00150_erc20_tokens_launchy_origin";

const event = (
  block: number,
  index: number,
  kind: string,
  token: number,
  tokenClass = 7,
) =>
  `($1, ${block}, 0, ${index}, 1, 1, 1, 1, '${kind}', ${token}, ${tokenClass}, '{}')`;

const insertEvents = (rows: string[]) =>
  `INSERT INTO starknet_launchy_events
    (chain_id, block_number, transaction_index, event_index, transaction_hash,
     emitter, factory, factory_class, kind, token, token_class, fields)
   VALUES ${rows.join(", ")}`;

const insertToken = (token: number, priority: number, symbol = "T") =>
  `INSERT INTO erc20_tokens (chain_id, token_address, token_symbol, token_name,
     token_decimals, visibility_priority, sort_order)
   VALUES ($1, ${token}, '${symbol}', '${symbol}', 18, ${priority}, 0)`;

test("keeps canonical Launchy membership on token rows through sync, launches and rollback", async () => {
  const db = createMigrationDatabase();
  const flags = async () =>
    (
      await db.query<{
        token_address: string;
        visibility_priority: number;
        launchy_origin: boolean;
      }>(
        `SELECT token_address::text, visibility_priority, launchy_origin
         FROM erc20_tokens ORDER BY chain_id, token_address`,
      )
    ).rows;
  try {
    await runMigrationsThrough(db, 149);
    await db.query(
      "INSERT INTO indexer_cursor (chain_id, order_key, last_updated) VALUES ($1, 0, now())",
      [chainId],
    );
    await db.query(
      `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
       SELECT $1, n, n, now(), 1 FROM generate_series(1, 3) n`,
      [chainId],
    );
    // 10: launched before the migration (backfill). 11: created only.
    // 12: launch class differs from creation. 20: untouched control.
    await db.query(
      insertEvents([
        event(1, 0, "created", 10),
        event(1, 1, "launched", 10),
        event(1, 2, "created", 11),
        event(1, 3, "created", 12),
        event(1, 4, "launched", 12, 8),
      ]),
      [chainId],
    );
    for (const [token, priority] of [
      [10, 2],
      [11, 0],
      [12, -2],
      [20, 1],
    ])
      await db.query(insertToken(token, priority), [chainId]);
    await db.query(
      `INSERT INTO erc20_tokens (chain_id, token_address, token_symbol, token_name,
         token_decimals, visibility_priority, sort_order)
       VALUES (1, 10, 'EVM', 'EVM', 18, 0, 0)`,
    );
    await runMigrations(db, { files: [migration] });

    expect(
      (
        await db.query(`SELECT chain_id::text, token_address::text,
          launchy_origin FROM erc20_tokens ORDER BY chain_id, token_address`)
      ).rows,
    ).toEqual([
      { chain_id: "1", token_address: "10", launchy_origin: false },
      { chain_id: chainId, token_address: "10", launchy_origin: true },
      { chain_id: chainId, token_address: "11", launchy_origin: false },
      { chain_id: chainId, token_address: "12", launchy_origin: false },
      { chain_id: chainId, token_address: "20", launchy_origin: false },
    ]);
    await db.query("DELETE FROM erc20_tokens WHERE chain_id = 1");

    // A stale sync can neither assert nor clear origin, and an upsert of the
    // other columns keeps visibility independent of origin.
    await db.query(
      `UPDATE erc20_tokens SET launchy_origin = NOT launchy_origin WHERE chain_id = $1`,
      [chainId],
    );
    await db.query(
      `${insertToken(10, -1, "SYNC")}, ($1, 30, 'NEW', 'NEW', 18, 0, 0)
       ON CONFLICT (chain_id, token_address) DO UPDATE SET
         token_symbol = EXCLUDED.token_symbol,
         visibility_priority = EXCLUDED.visibility_priority`,
      [chainId],
    );
    expect(await flags()).toEqual([
      { token_address: "10", visibility_priority: -1, launchy_origin: true },
      { token_address: "11", visibility_priority: 0, launchy_origin: false },
      { token_address: "12", visibility_priority: -2, launchy_origin: false },
      { token_address: "20", visibility_priority: 1, launchy_origin: false },
      { token_address: "30", visibility_priority: 0, launchy_origin: false },
    ]);

    // Launching an already listed token tags it in the writer's transaction,
    // without changing its priority. A row synced after launch is tagged too.
    await db.query(
      insertEvents([
        event(2, 0, "launched", 11),
        event(2, 1, "created", 40),
        event(2, 2, "launched", 40),
      ]),
      [chainId],
    );
    await db.query(insertToken(40, -1), [chainId]);
    expect((await flags()).filter((r) => r.launchy_origin)).toEqual([
      { token_address: "10", visibility_priority: -1, launchy_origin: true },
      { token_address: "11", visibility_priority: 0, launchy_origin: true },
      { token_address: "40", visibility_priority: -1, launchy_origin: true },
    ]);

    // Rolling back the launch block clears the tags; the rows stay listed.
    await db.query(
      "DELETE FROM blocks WHERE chain_id = $1 AND block_number >= 2",
      [chainId],
    );
    expect((await flags()).filter((r) => r.launchy_origin)).toEqual([
      { token_address: "10", visibility_priority: -1, launchy_origin: true },
    ]);
    expect((await flags()).map((r) => r.token_address)).toEqual([
      "10",
      "11",
      "12",
      "20",
      "30",
      "40",
    ]);
    // So does rolling back the creation block of a launched token.
    await db.query("DELETE FROM blocks WHERE chain_id = $1", [chainId]);
    expect((await flags()).filter((r) => r.launchy_origin)).toEqual([]);
  } finally {
    await db.close();
  }
});
