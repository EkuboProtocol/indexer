import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { createClient } from "../helpers/db.js";

const chain = "23448594291968334";
const core = "1000";
const guard = "6000";
let client: PGlite;

beforeAll(async () => {
  client = await createClient();
  await client.query(
    "INSERT INTO indexer_cursor (chain_id, order_key, last_updated) VALUES ($1, 0, now())",
    [chain],
  );
  await client.query(
    `INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
     VALUES ($1, 5, 55, to_timestamp(1700000000), 3)`,
    [chain],
  );
});

afterAll(async () => {
  await client.close();
});

async function pool(poolId: string, extension: string, chainId = chain) {
  const {
    rows: [{ pool_key_id }],
  } = await client.query<{ pool_key_id: bigint }>(
    `INSERT INTO pool_keys (chain_id, core_address, pool_id, token0, token1, fee,
        fee_denominator, tick_spacing, pool_extension)
     VALUES ($1,$2,$3,'3000','4000','10','1000',60,$4) RETURNING pool_key_id`,
    [chainId, core, poolId, extension],
  );
  await client.query(
    `INSERT INTO pool_states (pool_key_id, sqrt_ratio, tick, liquidity, last_event_id,
        last_position_update_event_id) VALUES ($1,'100',5,'200',10,NULL)`,
    [pool_key_id],
  );
  return pool_key_id;
}

async function event(
  index: number,
  kind: string,
  token: string,
  fields: Record<string, string>,
) {
  await client.query(
    `INSERT INTO starknet_launchy_events (chain_id, block_number, transaction_index,
        event_index, transaction_hash, emitter, factory, factory_class, kind, token,
        token_class, fields)
     VALUES ($1, 5, 0, $2, 9, 70, 70, 71, $3, $4, 72, $5)`,
    [chain, index, kind, token, JSON.stringify(fields)],
  );
}

const launched = (poolId: string, extra: Record<string, string> = {}) => ({
  core,
  pool_id: poolId,
  guard,
  guard_class: "73",
  quote: "3000",
  locker: "74",
  position: "75",
  duration: "900",
  route_model: "1",
  ...extra,
});

async function launch(poolKeyId: bigint) {
  const { rows } = await client.query<Record<string, string | boolean | null>>(
    `SELECT is_starknet_launchy_pool, starknet_launchy_routable,
            starknet_launchy_token::text AS token, starknet_launchy_quote::text AS quote,
            starknet_launchy_initial_supply::text AS supply,
            starknet_launchy_launch_start::text AS launch_start,
            starknet_launchy_protection_expiry::text AS expiry,
            starknet_launchy_factory::text AS factory,
            starknet_launchy_factory_class::text AS factory_class,
            starknet_launchy_token_class::text AS token_class,
            starknet_launchy_guard_class::text AS guard_class,
            starknet_launchy_positions::text AS positions,
            starknet_launchy_position_id::text AS position_id
     FROM all_pool_states_view WHERE pool_key_id = $1`,
    [poolKeyId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

test("a launched Holder Rewards pool carries its launch on the pool row", async () => {
  const id = await pool("2000", guard);
  await event(0, "created", "4000", { initial_supply: "123456789" });
  await event(1, "launched", "4000", launched("2000"));

  expect(await launch(id)).toEqual({
    is_starknet_launchy_pool: true,
    starknet_launchy_routable: true,
    token: "4000",
    quote: "3000",
    supply: "123456789",
    launch_start: "1700000000",
    expiry: "1700000900",
    factory: "70",
    factory_class: "71",
    token_class: "72",
    guard_class: "73",
    positions: "74",
    position_id: "75",
  });
});

test("an unreviewed route model is flagged, not routable", async () => {
  const id = await pool("2001", guard);
  await event(2, "created", "4001", { initial_supply: "5" });
  await event(3, "launched", "4001", launched("2001", { route_model: "0" }));

  const row = await launch(id);
  expect(row.is_starknet_launchy_pool).toBe(true);
  expect(row.starknet_launchy_routable).toBe(false);
});

test("other pools, extensions and chains get no launch", async () => {
  const empty = {
    is_starknet_launchy_pool: false,
    starknet_launchy_routable: false,
    token: null,
    quote: null,
    supply: null,
    launch_start: null,
    expiry: null,
    factory: null,
    factory_class: null,
    token_class: null,
    guard_class: null,
    positions: null,
    position_id: null,
  };
  // A guard pool whose launch is not indexed.
  expect(await launch(await pool("2002", guard))).toEqual(empty);
  // Same Core and pool id, but not the guard the launch names.
  await event(4, "created", "4003", { initial_supply: "5" });
  await event(5, "launched", "4003", launched("2003"));
  expect(await launch(await pool("2003", "0"))).toEqual(empty);
  // The launched pool id on another chain.
  expect(await launch(await pool("2000", guard, "1"))).toEqual(empty);
});

test("the launch moves the pool's last_event_id so the incremental poll sees it", async () => {
  const id = await pool("2010", guard);
  // A real pool state event, earlier in the launch block (the pool helper's
  // 10 sorts above every compute_event_id).
  await client.query(
    `UPDATE pool_states SET last_event_id = compute_event_id(5, 0, 9) WHERE pool_key_id = $1`,
    [id],
  );
  await event(10, "created", "4010", { initial_supply: "7" });
  await event(11, "launched", "4010", launched("2010"));
  const {
    rows: [row],
  } = await client.query<{ view: string; launch: string }>(
    `SELECT v.last_event_id::text AS view, compute_event_id(5, 0, 11)::text AS launch
     FROM all_pool_states_view v WHERE v.pool_key_id = $1`,
    [id],
  );
  expect(row.view).toBe(row.launch);
});

test("claims and payouts do not touch the launch state", async () => {
  const { rows: before } = await client.query(
    `SELECT * FROM starknet_launchy_pool_states ORDER BY pool_key_id`,
  );
  await event(12, "claim", "4010", { token0: "3000", token1: "4010" });
  await event(13, "payout", "4010", {});
  const { rows: after } = await client.query(
    `SELECT * FROM starknet_launchy_pool_states ORDER BY pool_key_id`,
  );
  expect(after).toEqual(before);
});

test("a creation imported after its launch makes the pool routable", async () => {
  const id = await pool("2020", guard);
  // Event ids keep chain order; only the insert order is reversed.
  await event(21, "launched", "4020", launched("2020"));
  let row = await launch(id);
  expect(row.is_starknet_launchy_pool).toBe(true);
  expect(row.starknet_launchy_routable).toBe(false);
  expect(row.supply).toBeNull();
  await event(20, "created", "4020", { initial_supply: "9" });
  row = await launch(id);
  expect(row.starknet_launchy_routable).toBe(true);
  expect(row.supply).toBe("9");
});

test("launches inserted together in one statement each get their state", async () => {
  const a = await pool("2030", guard);
  const b = await pool("2031", guard);
  await client.query(
    `INSERT INTO starknet_launchy_events (chain_id, block_number, transaction_index,
        event_index, transaction_hash, emitter, factory, factory_class, kind, token,
        token_class, fields)
     SELECT $1, 5, 1, i, 9, 70, 70, 71, kind, token, 72, fields::jsonb
     FROM (VALUES
       (30, 'created', 4030, '{"initial_supply": "11"}'),
       (31, 'launched', 4030, $2),
       (32, 'created', 4031, '{"initial_supply": "12"}'),
       (33, 'launched', 4031, $3)
     ) AS v(i, kind, token, fields)`,
    [chain, JSON.stringify(launched("2030")), JSON.stringify(launched("2031"))],
  );
  expect((await launch(a)).supply).toBe("11");
  expect((await launch(b)).supply).toBe("12");
  expect((await launch(b)).starknet_launchy_routable).toBe(true);
});

test("a bulk statement (set-based path) matches the per-token path", async () => {
  const ids: bigint[] = [];
  for (let i = 0; i < 12; i++) ids.push(await pool(String(2100 + i), guard));
  await client.query(
    `INSERT INTO starknet_launchy_events (chain_id, block_number, transaction_index,
        event_index, transaction_hash, emitter, factory, factory_class, kind, token,
        token_class, fields)
     SELECT $1, 5, 2, 2 * i + k, 9, 70, 70, 71,
            CASE k WHEN 0 THEN 'created' ELSE 'launched' END, 4100 + i, 72,
            CASE k WHEN 0 THEN jsonb_build_object('initial_supply', (100 + i)::text)
                 ELSE $2::jsonb || jsonb_build_object('pool_id', (2100 + i)::text) END
     FROM generate_series(0, 11) i CROSS JOIN generate_series(0, 1) k`,
    [chain, JSON.stringify(launched("0"))],
  );
  const state = () =>
    client.query(
      `SELECT * FROM starknet_launchy_pool_states WHERE token BETWEEN 4100 AND 4111
       ORDER BY pool_key_id`,
    );
  const { rows: bulk } = await state();
  expect(bulk).toHaveLength(12);
  await client.query(
    `DELETE FROM starknet_launchy_pool_states WHERE token BETWEEN 4100 AND 4111`,
  );
  await client.query(
    `SELECT refresh_starknet_launchy_pool_state($1, t) FROM generate_series(4100, 4111) t`,
    [chain],
  );
  const { rows: single } = await state();
  expect(single).toEqual(bulk);
  expect((await launch(ids[11])).supply).toBe("111");
});

test("the refresh function reproduces the trigger-maintained rows", async () => {
  const { rows: before } = await client.query(
    `SELECT * FROM starknet_launchy_pool_states ORDER BY pool_key_id`,
  );
  await client.query(`DELETE FROM starknet_launchy_pool_states`);
  await client.query(
    `SELECT refresh_starknet_launchy_pool_states(array_agg(chain_id), array_agg(token))
     FROM starknet_launchy_events WHERE kind = 'launched'`,
  );
  const { rows: after } = await client.query(
    `SELECT * FROM starknet_launchy_pool_states ORDER BY pool_key_id`,
  );
  expect(after).toEqual(before);
});

test("rolling back the launch block clears the launch and its last_event_id", async () => {
  const {
    rows: [{ pool_key_id }],
  } = await client.query<{ pool_key_id: bigint }>(
    `SELECT pool_key_id FROM pool_keys WHERE chain_id = $1 AND pool_id = 2010`,
    [chain],
  );
  await client.query(
    `DELETE FROM blocks WHERE chain_id = $1 AND block_number = 5`,
    [chain],
  );
  expect((await launch(pool_key_id)).is_starknet_launchy_pool).toBe(false);
  const {
    rows: [row],
  } = await client.query<{ last_event_id: string }>(
    `SELECT last_event_id::text FROM all_pool_states_view WHERE pool_key_id = $1`,
    [pool_key_id],
  );
  // Back to the pool state's own event.
  const {
    rows: [{ own }],
  } = await client.query<{ own: string }>(
    `SELECT compute_event_id(5, 0, 9)::text AS own`,
  );
  expect(row.last_event_id).toBe(own);
  const {
    rows: [{ n }],
  } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM starknet_launchy_pool_states`,
  );
  expect(n).toBe(0);
});
