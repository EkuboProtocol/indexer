import postgres, { type Sql } from "postgres";

export interface DiffEntry {
  scope: string;
  key: string;
  tsValue: string | null | undefined;
  bloodValue: string | null | undefined;
}

export interface SchemaDiffResult {
  ok: boolean;
  diffs: DiffEntry[];
  migrationCount: number;
  columnCount: number;
  indexCount: number;
  triggerCount: number;
  viewCount: number;
  matviewCount: number;
  functionCount: number;
}

export interface TableDiffResult {
  ok: boolean;
  diffs: DiffEntry[];
  tablesChecked: string[];
  viewsChecked: string[];
  rowCounts: Record<string, number>;
}

export interface RecordedNotification {
  channel: string;
  payload: string;
}

export interface WallClockRule {
  /** Schema-qualified table name, e.g. `public.indexer_cursor` */
  table: string;
  /** Column name holding a wall-clock NOW() timestamp */
  column: string;
  /** Max allowed age in seconds from comparison time (default 60) */
  maxAgeSeconds?: number;
}

export interface DiffDataOptions {
  schemas?: string[];
  extraViews?: string[];
  ignoreTables?: string[];
  wallClockColumns?: WallClockRule[];
  /** Custom per-table/column normalizer returning canonical string */
  normalizeValue?: (
    table: string,
    column: string,
    value: string | null,
  ) => string | null;
}

export const DEFAULT_WALL_CLOCK_COLUMNS: WallClockRule[] = [
  { table: "public.migrations", column: "created_at", maxAgeSeconds: 300 },
  { table: "public.indexer_cursor", column: "last_updated", maxAgeSeconds: 60 },
];

export const DEFAULT_DIFF_VIEWS = [
  "public.all_pool_states_view",
  "public.nonfungible_token_positions_view",
  "public.nonfungible_token_orders_view",
  "public.erc20_tokens_latest_price",
];

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function compareStringLists(
  scope: string,
  tsRows: Record<string, unknown>[],
  bloodRows: Record<string, unknown>[],
  keyFn: (row: Record<string, unknown>) => string,
): DiffEntry[] {
  const diffs: DiffEntry[] = [];
  const tsMap = new Map<string, string>();
  const bloodMap = new Map<string, string>();

  for (const r of tsRows) tsMap.set(keyFn(r), JSON.stringify(r));
  for (const r of bloodRows) bloodMap.set(keyFn(r), JSON.stringify(r));

  const allKeys = [...new Set([...tsMap.keys(), ...bloodMap.keys()])].sort();
  for (const k of allKeys) {
    const a = tsMap.get(k);
    const b = bloodMap.get(k);
    if (a !== b) {
      diffs.push({ scope, key: k, tsValue: a, bloodValue: b });
    }
  }
  return diffs;
}

export async function diffSchema(
  tsSql: Sql,
  bloodSql: Sql,
  schemas: string[] = ["public", "incentives"],
): Promise<SchemaDiffResult> {
  const diffs: DiffEntry[] = [];

  const qMigrations = (sql: Sql) =>
    sql<Record<string, unknown>[]>`
      SELECT migration_id::text, name
      FROM public.migrations
      ORDER BY migration_id
    `;

  const qColumns = (sql: Sql) =>
    sql<Record<string, unknown>[]>`
      SELECT
        table_schema,
        table_name,
        column_name,
        ordinal_position::text,
        data_type,
        udt_name,
        is_nullable,
        column_default
      FROM information_schema.columns
      WHERE table_schema = ANY(${schemas}::text[])
      ORDER BY table_schema, table_name, ordinal_position
    `;

  const qIndexes = (sql: Sql) =>
    sql<Record<string, unknown>[]>`
      SELECT schemaname, tablename, indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = ANY(${schemas}::text[])
      ORDER BY schemaname, tablename, indexname
    `;

  const qTriggers = (sql: Sql) =>
    sql<Record<string, unknown>[]>`
      SELECT
        n.nspname AS schema_name,
        c.relname AS table_name,
        t.tgname AS trigger_name,
        pg_get_triggerdef(t.oid, true) AS trigger_def
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal
        AND n.nspname = ANY(${schemas}::text[])
      ORDER BY n.nspname, c.relname, t.tgname
    `;

  const qViews = (sql: Sql) =>
    sql<Record<string, unknown>[]>`
      SELECT schemaname, viewname, definition
      FROM pg_views
      WHERE schemaname = ANY(${schemas}::text[])
      ORDER BY schemaname, viewname
    `;

  const qMatviews = (sql: Sql) =>
    sql<Record<string, unknown>[]>`
      SELECT schemaname, matviewname, definition
      FROM pg_matviews
      WHERE schemaname = ANY(${schemas}::text[])
      ORDER BY schemaname, matviewname
    `;

  const qFunctions = (sql: Sql) =>
    sql<Record<string, unknown>[]>`
      SELECT
        n.nspname AS schema_name,
        p.proname AS func_name,
        pg_get_function_identity_arguments(p.oid) AS args,
        pg_get_function_result(p.oid) AS result_type,
        p.prokind::text AS kind
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY(${schemas}::text[])
      ORDER BY n.nspname, p.proname, args
    `;

  const [
    [tsMig, bloodMig],
    [tsCol, bloodCol],
    [tsIdx, bloodIdx],
    [tsTrg, bloodTrg],
    [tsView, bloodView],
    [tsMv, bloodMv],
    [tsFn, bloodFn],
  ] = await Promise.all([
    Promise.all([qMigrations(tsSql), qMigrations(bloodSql)]),
    Promise.all([qColumns(tsSql), qColumns(bloodSql)]),
    Promise.all([qIndexes(tsSql), qIndexes(bloodSql)]),
    Promise.all([qTriggers(tsSql), qTriggers(bloodSql)]),
    Promise.all([qViews(tsSql), qViews(bloodSql)]),
    Promise.all([qMatviews(tsSql), qMatviews(bloodSql)]),
    Promise.all([qFunctions(tsSql), qFunctions(bloodSql)]),
  ]);

  diffs.push(
    ...compareStringLists("migrations", tsMig, bloodMig, (r) =>
      String(r.migration_id),
    ),
    ...compareStringLists(
      "columns",
      tsCol,
      bloodCol,
      (r) =>
        `${String(r.table_schema)}.${String(r.table_name)}.${String(r.column_name)}`,
    ),
    ...compareStringLists(
      "indexes",
      tsIdx,
      bloodIdx,
      (r) =>
        `${String(r.schemaname)}.${String(r.tablename)}.${String(r.indexname)}`,
    ),
    ...compareStringLists(
      "triggers",
      tsTrg,
      bloodTrg,
      (r) =>
        `${String(r.schema_name)}.${String(r.table_name)}.${String(r.trigger_name)}`,
    ),
    ...compareStringLists(
      "views",
      tsView,
      bloodView,
      (r) => `${String(r.schemaname)}.${String(r.viewname)}`,
    ),
    ...compareStringLists(
      "matviews",
      tsMv,
      bloodMv,
      (r) => `${String(r.schemaname)}.${String(r.matviewname)}`,
    ),
    ...compareStringLists(
      "functions",
      tsFn,
      bloodFn,
      (r) =>
        `${String(r.schema_name)}.${String(r.func_name)}(${String(r.args)})`,
    ),
  );

  return {
    ok: diffs.length === 0,
    diffs,
    migrationCount: tsMig.length,
    columnCount: tsCol.length,
    indexCount: tsIdx.length,
    triggerCount: tsTrg.length,
    viewCount: tsView.length,
    matviewCount: tsMv.length,
    functionCount: tsFn.length,
  };
}

async function listBaseTables(sql: Sql, schemas: string[]): Promise<string[]> {
  const rows = await sql<{ full_name: string }[]>`
    SELECT schemaname || '.' || tablename AS full_name
    FROM pg_tables
    WHERE schemaname = ANY(${schemas}::text[])
    ORDER BY schemaname, tablename
  `;
  return rows.map((r) => r.full_name);
}

async function relationColumnsAndPk(
  sql: Sql,
  qualifiedName: string,
): Promise<{ columns: string[]; pkColumns: string[] }> {
  const [schema, table] = qualifiedName.split(".");
  const colRows = await sql<{ attname: string }[]>`
    SELECT a.attname
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema}
      AND c.relname = ${table}
      AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY a.attnum
  `;
  const pkRows = await sql<{ attname: string }[]>`
    SELECT a.attname
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
    WHERE n.nspname = ${schema}
      AND c.relname = ${table}
      AND i.indisprimary
    ORDER BY k.ord
  `;
  return {
    columns: colRows.map((r) => r.attname),
    pkColumns: pkRows.map((r) => r.attname),
  };
}

async function relationExists(
  sql: Sql,
  qualifiedName: string,
): Promise<boolean> {
  const [schema, table] = qualifiedName.split(".");
  const rows = await sql<{ exists: boolean }[]>`
    SELECT EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema}
        AND c.relname = ${table}
        AND c.relkind IN ('r', 'p', 'v', 'm')
    ) AS exists
  `;
  return Boolean(rows[0]?.exists);
}

async function fetchCanonicalRows(
  sql: Sql,
  qualifiedName: string,
  columns: string[],
  orderByColumns: string[],
): Promise<Record<string, string | null>[]> {
  const [schema, table] = qualifiedName.split(".");
  if (columns.length === 0) return [];
  const selectExprs = columns.map(
    (col) => `${quoteIdent(col)}::text AS ${quoteIdent(col)}`,
  );
  const orderExprs = (orderByColumns.length > 0 ? orderByColumns : columns).map(
    (col) => `${quoteIdent(col)} ASC NULLS LAST`,
  );
  const query = `SELECT ${selectExprs.join(", ")} FROM ${quoteIdent(schema)}.${quoteIdent(table)} ORDER BY ${orderExprs.join(", ")}`;
  return sql.unsafe<Record<string, string | null>[]>(query);
}

function isRecentTimestamp(
  value: string | null,
  maxAgeSeconds: number,
  nowMs: number,
): boolean {
  if (value === null) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const diffSec = Math.abs(nowMs - parsed) / 1000;
  return diffSec <= maxAgeSeconds;
}

interface DiffRelationContext {
  tsSql: Sql;
  bloodSql: Sql;
  wallClockMap: Map<string, WallClockRule>;
  nowMs: number;
  normalizeValue?: DiffDataOptions["normalizeValue"];
  rowCounts: Record<string, number>;
  diffs: DiffEntry[];
}

function buildWallClockMap(rules: WallClockRule[]): Map<string, WallClockRule> {
  const wallClockMap = new Map<string, WallClockRule>();
  for (const rule of rules) {
    wallClockMap.set(`${rule.table}.${rule.column}`, rule);
  }
  return wallClockMap;
}

interface CellDiffParams {
  relation: string;
  col: string;
  rowKey: string;
  rawA: string | null | undefined;
  rawB: string | null | undefined;
  rule: WallClockRule | undefined;
  nowMs: number;
  normalizeValue?: DiffDataOptions["normalizeValue"];
}

function diffWallClockCell(
  params: CellDiffParams,
  rule: WallClockRule,
): DiffEntry | null {
  const maxAge = rule.maxAgeSeconds ?? 60;
  const aOk = isRecentTimestamp(params.rawA ?? null, maxAge, params.nowMs);
  const bOk = isRecentTimestamp(params.rawB ?? null, maxAge, params.nowMs);
  if (aOk && bOk) return null;
  return {
    scope: `${params.relation}.${params.col}`,
    key: params.rowKey,
    tsValue: `${params.rawA} (recent=${aOk})`,
    bloodValue: `${params.rawB} (recent=${bOk})`,
  };
}

function normalizeCell(
  relation: string,
  col: string,
  raw: string | null | undefined,
  normalizeValue?: DiffDataOptions["normalizeValue"],
): string | null {
  const val = raw ?? null;
  return normalizeValue ? normalizeValue(relation, col, val) : val;
}

function diffCellValue(params: CellDiffParams): DiffEntry | null {
  if (params.rule) return diffWallClockCell(params, params.rule);
  const av = normalizeCell(
    params.relation,
    params.col,
    params.rawA,
    params.normalizeValue,
  );
  const bv = normalizeCell(
    params.relation,
    params.col,
    params.rawB,
    params.normalizeValue,
  );
  if (av === bv) return null;
  return {
    scope: `${params.relation}.${params.col}`,
    key: params.rowKey,
    tsValue: av,
    bloodValue: bv,
  };
}

function diffRowSet(
  ctx: DiffRelationContext,
  relation: string,
  columns: string[],
  pkColumns: string[],
  tsRows: Record<string, string | null>[],
  bloodRows: Record<string, string | null>[],
): void {
  ctx.rowCounts[relation] = tsRows.length;
  if (tsRows.length !== bloodRows.length) {
    ctx.diffs.push({
      scope: `${relation}:row_count`,
      key: relation,
      tsValue: String(tsRows.length),
      bloodValue: String(bloodRows.length),
    });
    return;
  }

  for (let i = 0; i < tsRows.length; i++) {
    const a = tsRows[i];
    const b = bloodRows[i];
    const rowKey =
      pkColumns.length > 0
        ? pkColumns.map((c) => `${c}=${a[c]}`).join(",")
        : `row[${i}]`;

    for (const col of columns) {
      const diff = diffCellValue({
        relation,
        col,
        rowKey,
        rawA: a[col],
        rawB: b[col],
        rule: ctx.wallClockMap.get(`${relation}.${col}`),
        nowMs: ctx.nowMs,
        normalizeValue: ctx.normalizeValue,
      });
      if (diff) ctx.diffs.push(diff);
    }
  }
}

async function diffTableRelation(
  ctx: DiffRelationContext,
  table: string,
  tsHas: boolean,
  bloodHas: boolean,
): Promise<void> {
  if (!tsHas || !bloodHas) {
    ctx.diffs.push({
      scope: "tables",
      key: table,
      tsValue: tsHas ? "present" : "missing",
      bloodValue: bloodHas ? "present" : "missing",
    });
    return;
  }
  const { columns, pkColumns } = await relationColumnsAndPk(ctx.tsSql, table);
  const [tsRows, bloodRows] = await Promise.all([
    fetchCanonicalRows(ctx.tsSql, table, columns, pkColumns),
    fetchCanonicalRows(ctx.bloodSql, table, columns, pkColumns),
  ]);
  diffRowSet(ctx, table, columns, pkColumns, tsRows, bloodRows);
}

async function diffViewRelation(
  ctx: DiffRelationContext,
  view: string,
): Promise<boolean> {
  const [tsHas, bloodHas] = await Promise.all([
    relationExists(ctx.tsSql, view),
    relationExists(ctx.bloodSql, view),
  ]);
  if (!tsHas && !bloodHas) return false;
  if (tsHas !== bloodHas) {
    ctx.diffs.push({
      scope: "views",
      key: view,
      tsValue: tsHas ? "present" : "missing",
      bloodValue: bloodHas ? "present" : "missing",
    });
    return true;
  }
  const { columns } = await relationColumnsAndPk(ctx.tsSql, view);
  const [tsRows, bloodRows] = await Promise.all([
    fetchCanonicalRows(ctx.tsSql, view, columns, columns),
    fetchCanonicalRows(ctx.bloodSql, view, columns, columns),
  ]);
  diffRowSet(ctx, view, columns, [], tsRows, bloodRows);
  return true;
}

export async function diffData(
  tsSql: Sql,
  bloodSql: Sql,
  options: DiffDataOptions = {},
): Promise<TableDiffResult> {
  const schemas = options.schemas ?? ["public", "incentives"];
  const ignore = new Set(options.ignoreTables ?? []);
  const ctx: DiffRelationContext = {
    tsSql,
    bloodSql,
    wallClockMap: buildWallClockMap(
      options.wallClockColumns ?? DEFAULT_WALL_CLOCK_COLUMNS,
    ),
    nowMs: Date.now(),
    normalizeValue: options.normalizeValue,
    rowCounts: {},
    diffs: [],
  };

  const [tsTables, bloodTables] = await Promise.all([
    listBaseTables(tsSql, schemas),
    listBaseTables(bloodSql, schemas),
  ]);
  const allTables = [...new Set([...tsTables, ...bloodTables])]
    .filter((t) => !ignore.has(t))
    .sort();
  const tsSet = new Set(tsTables);
  const bloodSet = new Set(bloodTables);

  for (const table of allTables) {
    await diffTableRelation(ctx, table, tsSet.has(table), bloodSet.has(table));
  }

  const viewsChecked: string[] = [];
  for (const view of options.extraViews ?? DEFAULT_DIFF_VIEWS) {
    if (await diffViewRelation(ctx, view)) {
      viewsChecked.push(view);
    }
  }

  return {
    ok: ctx.diffs.length === 0,
    diffs: ctx.diffs,
    tablesChecked: allTables,
    viewsChecked,
    rowCounts: ctx.rowCounts,
  };
}

export async function collectTableRowCounts(
  sql: Sql,
  schemas: string[] = ["public", "incentives"],
): Promise<Record<string, number>> {
  const tables = await listBaseTables(sql, schemas);
  const counts: Record<string, number> = {};
  for (const fullName of tables) {
    const [schema, table] = fullName.split(".");
    const rows = await sql.unsafe<{ c: string }[]>(
      `SELECT count(*)::text AS c FROM ${quoteIdent(schema)}.${quoteIdent(table)}`,
    );
    const count = Number(rows[0]?.c ?? 0);
    if (count > 0) {
      counts[fullName] = count;
    }
  }
  return counts;
}

export class NotificationCollector {
  readonly events: RecordedNotification[] = [];
  private readonly sql: Sql;
  private readonly unsubscribes: (() => Promise<void>)[] = [];

  private constructor(sql: Sql) {
    this.sql = sql;
  }

  static async start(
    connectionString: string,
    channels: string[] = ["blocks", "blocks_insert", "blocks_delete"],
  ): Promise<NotificationCollector> {
    const sql = postgres(connectionString, {
      max: 1,
      onnotice: () => {},
    });
    const collector = new NotificationCollector(sql);
    for (const channel of channels) {
      const sub = await sql.listen(channel, (payload) => {
        collector.events.push({ channel, payload });
      });
      collector.unsubscribes.push(sub.unlisten);
    }
    return collector;
  }

  drain(): RecordedNotification[] {
    const out = [...this.events];
    this.events.length = 0;
    return out;
  }

  async stop(): Promise<void> {
    await this.sql.end({ timeout: 0 }).catch(() => {});
  }
}

export function diffNotifications(
  tsEvents: RecordedNotification[],
  bloodEvents: RecordedNotification[],
): DiffEntry[] {
  const diffs: DiffEntry[] = [];
  const maxLen = Math.max(tsEvents.length, bloodEvents.length);
  for (let i = 0; i < maxLen; i++) {
    const a = tsEvents[i];
    const b = bloodEvents[i];
    if (!a || !b || a.channel !== b.channel || a.payload !== b.payload) {
      diffs.push({
        scope: "notifications",
        key: `index[${i}]`,
        tsValue: a ? `${a.channel}:${a.payload}` : undefined,
        bloodValue: b ? `${b.channel}:${b.payload}` : undefined,
      });
    }
  }
  return diffs;
}

export function formatDiffs(diffs: DiffEntry[], limit = 25): string {
  const shown = diffs.slice(0, limit);
  const lines = shown.map(
    (d) =>
      `  - [${d.scope}] ${d.key}\n      ts:    ${d.tsValue}\n      blood: ${d.bloodValue}`,
  );
  if (diffs.length > limit) {
    lines.push(`  ... and ${diffs.length - limit} more diff(s)`);
  }
  return lines.join("\n");
}
