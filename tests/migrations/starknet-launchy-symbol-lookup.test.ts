import { expect, test } from "bun:test";
import {
  createMigrationDatabase,
  runMigrations,
  runMigrationsThrough,
} from "../helpers/db";

const chainId = "23448594291968334";
const migration = "00149_starknet_launchy_symbol_lookup";

function word(value: string) {
  return BigInt(`0x${Buffer.from(value).toString("hex")}`).toString();
}

test("adds decoded address-keyed symbol candidates without publishing origin or metadata", async () => {
  const db = createMigrationDatabase();
  try {
    await runMigrationsThrough(db, 148);
    await db.query(
      "INSERT INTO indexer_cursor (chain_id, order_key, last_updated) VALUES ($1, 0, now())",
      [chainId],
    );
    await db.query(
      `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events) VALUES ($1, 1, 1, now(), 4)`,
      [chainId],
    );
    await db.query(
      `INSERT INTO starknet_launchy_events
        (chain_id, block_number, transaction_index, event_index, transaction_hash, emitter, factory, factory_class, kind, token, fields)
       VALUES ($1, 1, 0, 0, 1, 1, 1, 1, 'created', 10, jsonb_build_object('symbol_word', $2::text)),
              ($1, 1, 0, 1, 1, 1, 1, 1, 'created', 11, jsonb_build_object('symbol_word', $3::text)),
              ($1, 1, 0, 2, 1, 1, 1, 1, 'created', 12, jsonb_build_object('symbol_word', $2::text)),
              ($1, 1, 0, 3, 1, 1, 1, 1, 'claim', 13, '{"symbol_word":"not-a-number"}')`,
      [chainId, word("LaunchyCat"), word("  ")],
    );
    await db.query(
      `INSERT INTO erc20_tokens (chain_id,token_address,token_symbol,token_name,token_decimals,visibility_priority,sort_order)
       VALUES ($1,10,'CURATED','Curated',18,2,0), ($1,11,'HIDDEN','Hidden',18,-2,0)`,
      [chainId],
    );
    await runMigrations(db, { files: [migration] });
    expect(
      (
        await db.query(`SELECT chain_id::text, token_address::text, token_symbol
      FROM starknet_launchy_symbol_candidates_v1 ORDER BY token_address`)
      ).rows,
    ).toEqual([
      { chain_id: chainId, token_address: "10", token_symbol: "LaunchyCat" },
      { chain_id: chainId, token_address: "11", token_symbol: "0x2020" },
      { chain_id: chainId, token_address: "12", token_symbol: "LaunchyCat" },
    ]);
    expect(
      (
        await db.query(
          `SELECT visibility_priority FROM erc20_tokens ORDER BY token_address`,
        )
      ).rows,
    ).toEqual([{ visibility_priority: 2 }, { visibility_priority: -2 }]);
    for (const view of [
      "starknet_launchy_origin_v1",
      "starknet_launchy_coverage_v1",
    ]) {
      expect((await db.query(`SELECT * FROM ${view}`)).rows).toEqual([]);
    }
  } finally {
    await db.close();
  }
});
