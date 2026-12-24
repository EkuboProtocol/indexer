import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import vectors from "../fixtures/zero-seed-launch/freeze-853b608/zero-seed-launch.json";
import { createClient } from "../helpers/db.js";

let client: PGlite;

beforeAll(async () => {
  client = await createClient();
}, 120_000);

afterAll(() => client.close());

test("fee_at reproduces the frozen fee vectors and fee curves of the contract", async () => {
  const {
    rates_q64: rate,
    decay_rates_x32: decay,
    final_fee_q64: finalFee,
    tables,
  } = vectors.fee_curve;
  const curves: Record<keyof typeof tables, [string, string, string]> = {
    "default_one_day_50_to_0.3": [rate["50"], finalFee, decay.default_one_day],
    default_one_day_max_to_0: [rate.max, "0", decay.default_one_day],
    min_rate_max_to_0: [rate.max, "0", decay.min],
    "two_ticks_per_second_50_to_0.3": [
      rate["50"],
      finalFee,
      decay.two_ticks_per_second,
    ],
    "two_ticks_per_second_99.9_to_0": [
      rate["99.9"],
      "0",
      decay.two_ticks_per_second,
    ],
  };
  // Initial fee, final fee, decay rate, elapsed seconds and the fee then. The
  // `fee` rows are the 5% -> 0.3% schedule (see the vector file).
  const rows = [
    ...vectors.fee.map((r) => [
      rate["5"],
      finalFee,
      r.decayRateX32,
      r.t_minus_start,
      r.fee_q64,
    ]),
    ...Object.entries(tables).flatMap(([name, table]) =>
      table.map((r) => [
        ...curves[name as keyof typeof tables],
        r.t,
        r.fee_q64,
      ]),
    ),
  ];
  expect(rows).toHaveLength(89);
  const { rows: wrong } = await client.query(
    `SELECT r FROM jsonb_array_elements($1::jsonb) r
     WHERE zero_seed_launch_fee_at(
       1000, (r ->> 2)::numeric, (r ->> 0)::numeric, (r ->> 1)::numeric,
       1000 + (r ->> 3)::numeric
     ) IS DISTINCT FROM (r ->> 4)::numeric`,
    [JSON.stringify(rows)],
  );
  expect(wrong).toEqual([]);
});

test("fee_at at the maximum fee never rises or exceeds it", async () => {
  const max = String(2n ** 64n - 1n);
  const floor = "55340232221128654";
  const { rows } = await client.query(
    `SELECT zero_seed_launch_fee_at(0, $1::numeric, $1::numeric, $2::numeric, 0)::text AS start,
            zero_seed_launch_fee_at(0, $1::numeric, $1::numeric, $2::numeric, 1)::text AS floor,
            zero_seed_launch_fee_at(0, 1, $1::numeric, $1::numeric, 1000000)::text AS flat,
            (SELECT count(*)::int FROM generate_series(1, 3600) t
             WHERE zero_seed_launch_fee_at(0, 68913100933, $1::numeric, 0, t)
                 > zero_seed_launch_fee_at(0, 68913100933, $1::numeric, 0, t - 1)) AS rising`,
    [max, floor],
  );
  expect(rows).toEqual([{ start: max, floor, flat: max, rising: 0 }]);
});
