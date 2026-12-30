import { rejects } from "node:assert/strict";
import { expect, test } from "bun:test";
import { createClient } from "../helpers/db.js";

test("event IDs keep the order of blocks, transactions and logs", async () => {
  const client = await createClient();
  try {
    const id = async (...position: [number, number, number]) => {
      const { rows } = await client.query<{ id: string }>(
        "SELECT compute_event_id($1, $2, $3)::text AS id",
        position,
      );
      return BigInt(rows[0].id);
    };
    const first = -(2n ** 63n) + 1n;
    expect(await id(0, 0, 0)).toBe(first);
    expect(await id(5, 6, 7)).toBe(first + (5n << 32n) + (6n << 16n) + 7n);
    // A log index carries when it needs more than 16 bits.
    expect(await id(5, 3, 70_000)).toBe(
      first + (5n << 32n) + (3n << 16n) + 70_000n,
    );
    // Halfway through the range the sum once overflowed.
    expect(await id(2 ** 31, 0, 0)).toBe(1n);
    expect(await id(2 ** 32 - 2, 65_535, 65_535)).toBe(2n ** 63n - 2n ** 32n);
    await rejects(id(5, 65_535, 65_536), /out of allowed range/);
    await rejects(id(2 ** 32 - 1, 0, 0), /out of allowed range/);
  } finally {
    await client.close();
  }
});
