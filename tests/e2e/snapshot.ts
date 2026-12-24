/**
 * What a run left in the database, as rows added to and removed from a freshly
 * migrated one, for comparing with the recorded result in `expected/`.
 */
import type { Sql } from "postgres";

export type Row = Record<string, string | null>;
export type Snapshot = Record<string, { added: Row[]; removed?: Row[] }>;

/** Columns set to the time of the write, as `table.column`. */
const WRITE_TIMES = new Set([
  "public.indexer_cursor.last_updated",
  "public.migrations.created_at",
]);

const VIEWS = [
  "public.all_pool_states_view",
  "public.nonfungible_token_positions_view",
  "public.nonfungible_token_orders_view",
];

async function relations(sql: Sql): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`
    SELECT schemaname || '.' || tablename AS name FROM pg_tables
    WHERE schemaname IN ('public', 'incentives') ORDER BY 1`;
  return [...rows.map((r) => r.name), ...VIEWS];
}

/** Every value as PostgreSQL prints it, so numerics keep full precision. */
async function rowsOf(sql: Sql, relation: string): Promise<Row[]> {
  const columns = await sql<{ name: string }[]>`
    SELECT attname AS name FROM pg_attribute
    WHERE attrelid = ${relation}::regclass AND attnum > 0 AND NOT attisdropped
    ORDER BY attnum`;
  const select = columns.map(({ name }) =>
    WRITE_TIMES.has(`${relation}.${name}`)
      ? `CASE WHEN "${name}" > now() - interval '10 minutes' THEN 'now' ELSE "${name}"::text END AS "${name}"`
      : `"${name}"::text`,
  );
  return sql.unsafe<Row[]>(
    `SELECT ${select.join(", ")} FROM ${relation} ORDER BY ${columns.map((_, i) => i + 1).join(", ")}`,
  );
}

/** The rows of `a` that `b` lacks, counting duplicates. */
function minus(a: Row[], b: Row[]): Row[] {
  const left = new Map<string, number>();
  for (const row of b) {
    const key = JSON.stringify(row);
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  return a.filter((row) => {
    const key = JSON.stringify(row);
    const count = left.get(key) ?? 0;
    if (count > 0) left.set(key, count - 1);
    return count === 0;
  });
}

export type Baseline = Map<string, Row[]>;

export async function baselineOf(sql: Sql): Promise<Baseline> {
  const baseline: Baseline = new Map();
  for (const relation of await relations(sql))
    baseline.set(relation, await rowsOf(sql, relation));
  return baseline;
}

export async function snapshotOf(
  sql: Sql,
  baseline: Baseline,
): Promise<Snapshot> {
  const snapshot: Snapshot = {};
  for (const [relation, before] of baseline) {
    const after = await rowsOf(sql, relation);
    const added = minus(after, before);
    const removed = minus(before, after);
    if (added.length || removed.length)
      snapshot[relation] = { added, ...(removed.length ? { removed } : {}) };
  }
  return snapshot;
}

/** Every path at which two JSON values differ. */
export function differences(
  expected: unknown,
  actual: unknown,
  path = "",
): string[] {
  if (Object.is(expected, actual)) return [];
  const nested = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null;
  if (!nested(expected) || !nested(actual))
    return [
      `${path}\n    expected ${JSON.stringify(expected)}\n    actual   ${JSON.stringify(actual)}`,
    ];
  return [
    ...new Set([...Object.keys(expected), ...Object.keys(actual)]),
  ].flatMap((key) => differences(expected[key], actual[key], `${path}/${key}`));
}
