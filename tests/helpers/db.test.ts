import { expect, test } from "bun:test";
import { createClient } from "./db.js";

test("a migrated database starts clean after another client changes its schema", async () => {
  const first = await createClient();
  try {
    await first.exec("CREATE TABLE fixture_marker (id integer)");
  } finally {
    await first.close();
  }

  const second = await createClient();
  try {
    const { rows } = await second.query(
      "SELECT to_regclass('fixture_marker') AS marker, to_regclass('blocks')::text AS blocks",
    );
    expect(rows).toEqual([{ marker: null, blocks: "blocks" }]);
  } finally {
    await second.close();
  }
});
