import { expect, test } from "bun:test";
import {
  createMigrationDatabase,
  runMigrations,
  runMigrationsThrough,
} from "../helpers/db";

const insertToken = (token: number, tags?: string) =>
  `INSERT INTO erc20_tokens (chain_id, token_address, token_symbol, token_name,
     token_decimals, visibility_priority, sort_order${tags ? ", list_tags" : ""})
   VALUES (23448594291968334, ${token}, 'T', 'T', 18, 0, 0${tags ? `, ${tags}` : ""})`;

test("adds sync-owned list tags that default to empty and never hold launchy", async () => {
  const db = createMigrationDatabase();
  try {
    await runMigrationsThrough(db, 151);
    await db.query(insertToken(1));
    await runMigrations(db, { files: ["00152_erc20_tokens_list_tags"] });

    await db.query(insertToken(2, "ARRAY['qubyt']"));
    const rows = (
      await db.query<{ token_address: string; list_tags: string[] }>(
        "SELECT token_address::text, list_tags FROM erc20_tokens ORDER BY token_address",
      )
    ).rows;
    expect(rows).toEqual([
      { token_address: "1", list_tags: [] },
      { token_address: "2", list_tags: ["qubyt"] },
    ]);

    const rejected = (query: string) =>
      db.query(query).then(
        () => false,
        () => true,
      );
    expect(await rejected(insertToken(3, "ARRAY['launchy']"))).toBe(true);
    expect(
      await rejected(
        "UPDATE erc20_tokens SET list_tags = NULL WHERE token_address = 1",
      ),
    ).toBe(true);
  } finally {
    await db.close();
  }
});
