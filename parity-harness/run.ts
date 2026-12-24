import { tmpdir } from "node:os";
import { resolve } from "node:path";
import postgres, { type Sql } from "postgres";
import {
  collectTableRowCounts,
  DEFAULT_WALL_CLOCK_COLUMNS,
  diffData,
  diffNotifications,
  diffSchema,
  formatDiffs,
  NotificationCollector,
  type RecordedNotification,
} from "./dbDiff";
import { buildScenarioAFixture } from "./fixtures/evmScenarioA";
import {
  buildScenarioBFixture,
  buildScenarioCFixture,
} from "./fixtures/evmScenarioBC";
import { buildStarknetScenarioDFixture } from "./fixtures/starknetScenarioD";
import {
  PRICE_SYNC_EXCLUDED,
  seedMonitorDb,
  seedPriceSyncDb,
} from "./fixtures/priceSyncAndMonitorE";
import { startPgContainer, type PgContainer } from "./pgContainer";
import { ReplayServer, type RecordedReport } from "./replayServer";

const ROOT = resolve(import.meta.dir, "..");
const PRELOAD_PATH = resolve(import.meta.dir, "fetchRedirectPreload.ts");

interface CliArgs {
  tsOnly: boolean;
  bloodBin: string | null;
  scenarios: Set<string>;
  keepContainers: boolean;
}

function printUsageAndExit(): never {
  console.log(`Usage: bun parity-harness/run.ts [options]
  --ts-only              Verify Bun TS baseline only (no Blood binary needed)
  --blood-bin <path>     Run side-by-side differential parity against Blood binary
  --scenarios A,B,...,I  Comma-separated subset of scenarios (default: all)
  --keep-containers      Leave postgres:18 Docker containers running on exit`);
  process.exit(0);
}

function parseScenarioList(raw: string): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  );
}

function consumeCliFlag(argv: string[], index: number, state: CliArgs): number {
  const arg = argv[index];
  switch (arg) {
    case "--ts-only":
      state.tsOnly = true;
      return index;
    case "--blood-bin": {
      const val = argv[index + 1] ?? null;
      if (!val) throw new Error("--blood-bin requires a path");
      state.bloodBin = val;
      return index + 1;
    }
    case "--scenarios":
      state.scenarios = parseScenarioList(argv[index + 1] ?? "");
      return index + 1;
    case "--keep-containers":
      state.keepContainers = true;
      return index;
    case "--help":
    case "-h":
      printUsageAndExit();
    default:
      throw new Error(`Unknown flag: ${arg}`);
  }
}

function parseArgs(argv: string[]): CliArgs {
  const state: CliArgs = {
    tsOnly: false,
    bloodBin: null,
    scenarios: new Set(["A", "B", "C", "D", "E", "F", "G", "H", "I"]),
    keepContainers: false,
  };

  for (let i = 0; i < argv.length; i++) {
    i = consumeCliFlag(argv, i, state);
  }

  if (!state.tsOnly && !state.bloodBin) {
    throw new Error("Specify either --ts-only or --blood-bin <path>");
  }
  return state;
}

interface ChildHandle {
  proc: ReturnType<typeof Bun.spawn>;
  stdout(): Promise<string>;
  stderr(): Promise<string>;
  stop(): Promise<number>;
}

function spawnManaged(
  cmd: string[],
  env: Record<string, string>,
  cwd: string = ROOT,
): ChildHandle {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      NODE_ENV: "test",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const outPromise = new Response(proc.stdout).text();
  const errPromise = new Response(proc.stderr).text();
  return {
    proc,
    stdout: () => outPromise,
    stderr: () => errPromise,
    async stop(): Promise<number> {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        const exited = await Promise.race([
          proc.exited,
          Bun.sleep(3_000).then(() => null),
        ]);
        if (exited === null) {
          proc.kill("SIGKILL");
          return proc.exited;
        }
        return exited;
      }
      return proc.exitCode;
    },
  };
}

async function runOneShot(
  cmd: string[],
  env: Record<string, string>,
  timeoutMs = 120_000,
  cwd: string = ROOT,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawnManaged(cmd, env, cwd);
  const code = await Promise.race([
    child.proc.exited,
    Bun.sleep(timeoutMs).then(() => -1),
  ]);
  if (code === -1) {
    await child.stop();
    throw new Error(
      `Command timed out after ${timeoutMs}ms: ${cmd.join(" ")}\nstderr:\n${await child.stderr()}`,
    );
  }
  return { code, stdout: await child.stdout(), stderr: await child.stderr() };
}

async function waitFor<T>(
  label: string,
  fn: () => Promise<T | null | false>,
  timeoutMs = 25_000,
  intervalMs = 150,
  onTimeout?: () => Promise<string>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await Bun.sleep(intervalMs);
  }
  const extra = onTimeout ? `\n${await onTimeout()}` : "";
  throw new Error(
    `Timed out waiting for ${label} after ${timeoutMs}ms${extra}`,
  );
}

async function waitForCursor(
  sql: Sql,
  chainId: bigint,
  minOrderKey: number,
  child: ChildHandle,
  opts: { requireFinalized?: number; requireForkCounter?: number } = {},
  timeoutMs = 25_000,
) {
  await waitFor(
    `cursor chain=${chainId} >= ${minOrderKey}`,
    async () => {
      if (child.proc.exitCode !== null) {
        const err = await child.stderr();
        const out = await child.stdout();
        throw new Error(
          `Process exited early with code ${child.proc.exitCode}\nstdout:\n${out.slice(-2000)}\nstderr:\n${err.slice(-2000)}`,
        );
      }
      const rows = await sql<
        {
          order_key: string;
          finalized_order_key: string | null;
          head_block_number: string | null;
          fork_counter: string;
        }[]
      >`
        SELECT order_key::text, finalized_order_key::text, head_block_number::text, fork_counter::text
        FROM indexer_cursor
        WHERE chain_id = ${chainId.toString()}
      `;
      const row = rows[0];
      if (!row) return false;
      const okOrder =
        Number(row.head_block_number ?? row.order_key) >= minOrderKey;
      const okFin =
        opts.requireFinalized === undefined ||
        (row.finalized_order_key !== null &&
          Number(row.finalized_order_key) >= opts.requireFinalized);
      const okFork =
        opts.requireForkCounter === undefined ||
        Number(row.fork_counter) >= opts.requireForkCounter;
      return okOrder && okFin && okFork;
    },
    timeoutMs,
    150,
    async () => {
      const code = await child.stop();
      return `exit=${code}\nstdout:\n${(await child.stdout()).slice(-2000)}\nstderr:\n${(await child.stderr()).slice(-2000)}`;
    },
  );
  // Allow any trailing trigger notifications in the committed tx to deliver.
  await Bun.sleep(200);
}

interface ScenarioSummary {
  name: string;
  ok: boolean;
  durationMs: number;
  details: string;
  rowCounts: Record<string, number>;
  tsNotifications?: number;
  bloodNotifications?: number;
  reports?: number;
  diffs?: string;
}

async function withDbPair<T>(
  pgTs: PgContainer,
  pgBlood: PgContainer | null,
  templateName: string,
  dbName: string,
  fn: (ctx: {
    tsUrl: string;
    tsSql: Sql;
    bloodUrl: string | null;
    bloodSql: Sql | null;
  }) => Promise<T>,
): Promise<T> {
  const tsUrl = await pgTs.createDatabase(dbName, templateName);
  const tsSql = postgres(tsUrl, { max: 4, onnotice: () => {} });
  let bloodUrl: string | null = null;
  let bloodSql: Sql | null = null;
  if (pgBlood) {
    bloodUrl = await pgBlood.createDatabase(dbName, templateName);
    bloodSql = postgres(bloodUrl, { max: 4, onnotice: () => {} });
  }
  try {
    return await fn({ tsUrl, tsSql, bloodUrl, bloodSql });
  } finally {
    await tsSql.end({ timeout: 2 }).catch(() => {});
    if (bloodSql) await bloodSql.end({ timeout: 2 }).catch(() => {});
  }
}

async function runSide(
  cmd: string[],
  env: Record<string, string>,
  dbUrl: string,
  sql: Sql,
  chainId: bigint,
  targetBlock: number,
  opts: {
    requireFinalized?: number;
    requireForkCounter?: number;
    timeoutMs?: number;
    cwd?: string;
  } = {},
): Promise<RecordedNotification[]> {
  const notif = await NotificationCollector.start(dbUrl);
  const child = spawnManaged(
    cmd,
    { ...env, PG_CONNECTION_STRING: dbUrl },
    opts.cwd ?? tmpdir(),
  );
  try {
    await waitForCursor(
      sql,
      chainId,
      targetBlock,
      child,
      {
        requireFinalized: opts.requireFinalized,
        requireForkCounter: opts.requireForkCounter,
      },
      opts.timeoutMs ?? 25_000,
    );
    await child.stop();
    await Bun.sleep(100);
    return notif.drain();
  } finally {
    await child.stop();
    await notif.stop();
  }
}

interface HarnessContext {
  args: CliArgs;
  replay: ReplayServer;
  baseUrl: string;
  pgTs: PgContainer;
  pgBlood: PgContainer | null;
  templateDb: string;
  scenarioA: ReturnType<typeof buildScenarioAFixture>;
  scenarioB: ReturnType<typeof buildScenarioBFixture>;
  scenarioC: ReturnType<typeof buildScenarioCFixture>;
  scenarioD: ReturnType<typeof buildStarknetScenarioDFixture>;
  pushSummary: (s: ScenarioSummary) => void;
}

const SCENARIO_A_REQUIRED_TABLES = [
  "public.blocks",
  "public.indexer_cursor",
  "public.pool_keys",
  "public.pool_initializations",
  "public.pool_states",
  "public.swaps",
  "public.position_updates",
  "public.position_fees_collected",
  "public.position_fees_withheld",
  "public.protocol_fees_paid",
  "public.protocol_fees_withdrawn",
  "public.fees_accumulated",
  "public.extension_registrations",
  "public.nonfungible_token_transfers",
  "public.nonfungible_token_owners",
  "public.oracle_snapshots",
  "public.twamm_order_updates",
  "public.twamm_virtual_order_executions",
  "public.twamm_proceeds_withdrawals",
  "public.incentives_funded",
  "public.incentives_refunded",
  "public.token_wrapper_deployed",
  "public.boosted_fees_donated",
  "public.boosted_fees_events",
  "public.auction_completed",
  "public.auction_funds_added",
  "public.auction_boost_started",
  "public.auction_creator_proceeds_collected",
  "public.ve33_stake_changed",
  "public.ve33_vote_weight_applied",
  "public.ve33_pool_fees_accounted",
  "public.ve33_pool_fees_claimed",
  "public.ve33_emissions_scheduled",
  "public.ve33_pool_emissions_accrued",
  "public.ve33_rewards_claimed",
  "public.limit_order_takes",
  "public.limit_order_set_batches",
  "public.limit_order_sync_state",
  "public.mev_capture_v21_configs",
  "public.mev_capture_v21_anchor_states",
  "public.mev_capture_v21_gate_failures",
  "public.zero_seed_launch_created",
  "public.zero_seed_launch_swapped",
  "public.zero_seed_launch_fees_claimed",
  "public.zero_seed_launch_fees_paid",
  "public.zero_seed_launch_owner_changed",
  "public.zero_seed_launch_token_events",
];

const SCENARIO_D1_REQUIRED_TABLES = [
  "public.blocks",
  "public.indexer_cursor",
  "public.pool_keys",
  "public.swaps",
  "public.position_updates",
  "public.position_fees_collected",
  "public.position_fees_withheld",
  "public.protocol_fees_paid",
  "public.protocol_fees_withdrawn",
  "public.fees_accumulated",
  "public.starknet_extension_call_points",
  "public.starknet_launchy_events",
  "public.starknet_launchy_coverage",
  "public.nonfungible_token_transfers",
  "public.twamm_order_updates",
  "public.twamm_virtual_order_executions",
  "public.twamm_proceeds_withdrawals",
  "public.oracle_snapshots",
  "public.limit_order_placed",
  "public.limit_order_closed",
  "public.spline_liquidity_updated",
  "public.token_registrations",
  "public.token_registrations_v3",
  "public.staker_staked",
  "public.staker_withdrawn",
  "public.governor_reconfigured",
  "public.governor_proposed",
  "public.governor_voted",
  "public.governor_executed",
  "public.governor_proposal_described",
  "public.governor_canceled",
];

const PRICE_SYNC_WALL_CLOCK_COLUMNS = [
  ...DEFAULT_WALL_CLOCK_COLUMNS,
  {
    table: "public.erc20_tokens_latest_price_by_source",
    column: "timestamp",
    maxAgeSeconds: 300,
  },
  {
    table: "public.erc20_tokens_latest_price_by_source",
    column: "valid_until",
    maxAgeSeconds: 86_400,
  },
  {
    table: "public.erc20_tokens_latest_price",
    column: "timestamp",
    maxAgeSeconds: 300,
  },
  {
    table: "public.erc20_tokens_latest_price",
    column: "valid_until",
    maxAgeSeconds: 86_400,
  },
  {
    table: "public.erc20_tokens_usd_prices",
    column: "timestamp",
    maxAgeSeconds: 300,
  },
];

const REQUIRED_PRICE_SYNC_SOURCES = [
  "cl1",
  "qp1",
  "cg1",
  "cgn",
  "ss1",
  "em1",
  "bm1",
];

async function migrateAndDiffSchema(
  pgTs: PgContainer,
  pgBlood: PgContainer | null,
  bloodBin: string | null,
  templateDb: string,
): Promise<void> {
  const tsTemplateUrl = await pgTs.createDatabase(templateDb);
  const migStart = Date.now();
  const tsMig = await runOneShot(["bun", "scripts/migrate.ts"], {
    PG_CONNECTION_STRING: tsTemplateUrl,
  });
  if (tsMig.code !== 0) {
    throw new Error(
      `TS migrate failed (exit ${tsMig.code}):\n${tsMig.stdout}\n${tsMig.stderr}`,
    );
  }
  const tsTemplateSql = postgres(tsTemplateUrl, { max: 2, onnotice: () => {} });
  const [{ mig_count }] = await tsTemplateSql<{ mig_count: string }[]>`
    SELECT count(*)::text AS mig_count FROM public.migrations
  `;
  console.log(
    `Applied ${mig_count} migrations to TS postgres:18 in ${Date.now() - migStart}ms`,
  );

  if (pgBlood && bloodBin) {
    const bloodTemplateUrl = await pgBlood.createDatabase(templateDb);
    const bMigStart = Date.now();
    const bloodMig = await runOneShot([bloodBin, "migrate"], {
      PG_CONNECTION_STRING: bloodTemplateUrl,
    });
    if (bloodMig.code !== 0) {
      throw new Error(
        `Blood migrate failed (exit ${bloodMig.code}):\n${bloodMig.stdout}\n${bloodMig.stderr}`,
      );
    }
    const bloodTemplateSql = postgres(bloodTemplateUrl, {
      max: 2,
      onnotice: () => {},
    });
    const schemaDiff = await diffSchema(tsTemplateSql, bloodTemplateSql);
    await bloodTemplateSql.end({ timeout: 2 });
    if (!schemaDiff.ok) {
      throw new Error(
        `Schema parity FAILED after migrations:\n${formatDiffs(schemaDiff.diffs)}`,
      );
    }
    console.log(
      `Blood migrate + schema parity PASSED (${schemaDiff.migrationCount} migrations, ${schemaDiff.columnCount} cols, ${schemaDiff.indexCount} idx, ${schemaDiff.triggerCount} triggers, ${schemaDiff.viewCount} views, ${schemaDiff.matviewCount} matviews, ${schemaDiff.functionCount} funcs) in ${Date.now() - bMigStart}ms`,
    );
  }
  await tsTemplateSql.end({ timeout: 2 });
}

function findMissingTables(
  counts: Record<string, number>,
  required: string[],
): string[] {
  return required.filter((t) => !(counts[t] && counts[t] > 0));
}

async function diffBloodSide(
  ctx: { tsSql: Sql; bloodSql: Sql | null; bloodUrl: string | null },
  bloodBin: string | null,
  runBlood: (
    bloodUrl: string,
    bloodSql: Sql,
  ) => Promise<RecordedNotification[]>,
  tsNotif: RecordedNotification[],
): Promise<{
  ok: boolean;
  diffsText?: string;
  bloodNotif?: RecordedNotification[];
}> {
  if (!ctx.bloodSql || !ctx.bloodUrl || !bloodBin) {
    return { ok: true };
  }
  const bloodNotif = await runBlood(ctx.bloodUrl, ctx.bloodSql);
  const dbRes = await diffData(ctx.tsSql, ctx.bloodSql);
  const nDiffs = diffNotifications(tsNotif, bloodNotif);
  const allDiffs = [...dbRes.diffs, ...nDiffs];
  return {
    ok: allDiffs.length === 0,
    diffsText: allDiffs.length === 0 ? undefined : formatDiffs(allDiffs),
    bloodNotif,
  };
}

async function runScenarioA(h: HarnessContext): Promise<void> {
  const t0 = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_a",
    async (ctx) => {
      const envA = { ...h.scenarioA.env, EVM_RPC_URL: `${h.baseUrl}/evm/a` };
      const tsNotif = await runSide(
        ["bun", resolve(ROOT, "src/evm.ts")],
        envA,
        ctx.tsUrl,
        ctx.tsSql,
        h.scenarioA.chainId,
        h.scenarioA.finalizedBlock,
        { requireFinalized: h.scenarioA.finalizedBlock, timeoutMs: 30_000 },
      );
      const counts = await collectTableRowCounts(ctx.tsSql);
      const missing = findMissingTables(counts, SCENARIO_A_REQUIRED_TABLES);

      let ok = missing.length === 0;
      let diffsText = ok
        ? undefined
        : `Missing populated TS baseline tables: ${missing.join(", ")}`;
      let bloodNotif: RecordedNotification[] | undefined;

      if (ok && h.args.bloodBin) {
        const bloodRes = await diffBloodSide(
          ctx,
          h.args.bloodBin,
          (bloodUrl, bloodSql) =>
            runSide(
              [h.args.bloodBin!, "evm"],
              envA,
              bloodUrl,
              bloodSql,
              h.scenarioA.chainId,
              h.scenarioA.finalizedBlock,
              {
                requireFinalized: h.scenarioA.finalizedBlock,
                timeoutMs: 30_000,
              },
            ),
          tsNotif,
        );
        ok = bloodRes.ok;
        diffsText = bloodRes.diffsText;
        bloodNotif = bloodRes.bloodNotif;
      }

      h.pushSummary({
        name: "A: EVM V2+V3+MEVv2.1+LimitOrders+ZeroSeedLaunch",
        ok,
        durationMs: Date.now() - t0,
        details: `${Object.keys(counts).length} populated tables, ${tsNotif.length} NOTIFY events`,
        rowCounts: counts,
        tsNotifications: tsNotif.length,
        bloodNotifications: bloodNotif?.length,
        diffs: diffsText,
      });
    },
  );
}

async function runScenarioBSide(
  replay: ReplayServer,
  envB: Record<string, string>,
  chainId: bigint,
  cmd: string[],
  dbUrl: string,
  sql: Sql,
): Promise<RecordedNotification[]> {
  replay.setScenarioBStep(1);
  const notif = await NotificationCollector.start(dbUrl);
  const child = spawnManaged(
    cmd,
    { ...envB, PG_CONNECTION_STRING: dbUrl },
    tmpdir(),
  );
  try {
    await waitForCursor(sql, chainId, 103, child, { requireFinalized: 101 });
    // Confirm empty block 103 wrote NO row in blocks!
    const [b103] = await sql<{ c: string }[]>`
      SELECT count(*)::text AS c FROM blocks
      WHERE chain_id = ${chainId.toString()} AND block_number = '103'
    `;
    if (Number(b103?.c ?? 0) !== 0) {
      throw new Error(
        `Expected empty block 103 to have 0 blocks rows, got ${b103?.c}`,
      );
    }
    // Trigger 2-block reorg at 102..103 with new head 104!
    replay.setScenarioBStep(2);
    await waitForCursor(sql, chainId, 104, child, { requireForkCounter: 1 });
    await child.stop();
    await Bun.sleep(100);
    return notif.drain();
  } finally {
    await child.stop();
    await notif.stop();
  }
}

async function runScenarioB(h: HarnessContext): Promise<void> {
  const t0 = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_b",
    async (ctx) => {
      const envB = { ...h.scenarioB.env, EVM_RPC_URL: `${h.baseUrl}/evm/b` };
      const tsNotif = await runScenarioBSide(
        h.replay,
        envB,
        h.scenarioB.chainId,
        ["bun", resolve(ROOT, "src/evm.ts")],
        ctx.tsUrl,
        ctx.tsSql,
      );
      const counts = await collectTableRowCounts(ctx.tsSql);
      const hasDeleteNotif = tsNotif.some((n) => n.channel === "blocks_delete");
      const hasEmptyHeadNotif = tsNotif.some(
        (n) => n.channel === "blocks" && n.payload.includes("103"),
      );

      let ok = hasDeleteNotif && hasEmptyHeadNotif;
      let diffsText = ok
        ? undefined
        : `TS baseline notifications missing expected events: hasDeleteNotif=${hasDeleteNotif}, hasEmptyHeadNotif=${hasEmptyHeadNotif}`;
      let bloodNotif: RecordedNotification[] | undefined;

      if (ok && h.args.bloodBin) {
        const bloodRes = await diffBloodSide(
          ctx,
          h.args.bloodBin,
          (bloodUrl, bloodSql) =>
            runScenarioBSide(
              h.replay,
              envB,
              h.scenarioB.chainId,
              [h.args.bloodBin!, "evm"],
              bloodUrl,
              bloodSql,
            ),
          tsNotif,
        );
        ok = bloodRes.ok;
        diffsText = bloodRes.diffsText;
        bloodNotif = bloodRes.bloodNotif;
      }

      h.pushSummary({
        name: "B: Empty Block + Finality + 2-Block Reorg",
        ok,
        durationMs: Date.now() - t0,
        details: `${Object.keys(counts).length} populated tables, ${tsNotif.length} NOTIFY events (delete=${hasDeleteNotif})`,
        rowCounts: counts,
        tsNotifications: tsNotif.length,
        bloodNotifications: bloodNotif?.length,
        diffs: diffsText,
      });
    },
  );
}

async function runScenarioC(h: HarnessContext): Promise<void> {
  const t0 = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_c",
    async (ctx) => {
      const envC = {
        ...h.scenarioC.env,
        EVM_RPC_URL: `${h.baseUrl}/evm/c/rpc1,${h.baseUrl}/evm/c/rpc2`,
      };
      h.replay.resetScenarioC();
      const tsNotif = await runSide(
        ["bun", resolve(ROOT, "src/evm.ts")],
        envC,
        ctx.tsUrl,
        ctx.tsSql,
        h.scenarioC.chainId,
        202,
        { requireFinalized: 201, timeoutMs: 30_000 },
      );
      const counts = await collectTableRowCounts(ctx.tsSql);
      const failedOver = h.replay.scenarioCPrimaryTriggeredFailure;
      const swapCount = counts["public.swaps"] ?? 0;

      let ok = failedOver && swapCount === 2;
      let diffsText = ok
        ? undefined
        : `TS baseline failed failover check: failedOver=${failedOver}, swaps=${swapCount}`;
      let bloodNotif: RecordedNotification[] | undefined;

      if (ok && h.args.bloodBin) {
        let bloodFailedOver = false;
        const bloodRes = await diffBloodSide(
          ctx,
          h.args.bloodBin,
          async (bloodUrl, bloodSql) => {
            h.replay.resetScenarioC();
            const notif = await runSide(
              [h.args.bloodBin!, "evm"],
              envC,
              bloodUrl,
              bloodSql,
              h.scenarioC.chainId,
              202,
              { requireFinalized: 201, timeoutMs: 30_000 },
            );
            bloodFailedOver = h.replay.scenarioCPrimaryTriggeredFailure;
            return notif;
          },
          tsNotif,
        );
        ok = bloodRes.ok && bloodFailedOver;
        diffsText = !bloodFailedOver
          ? "Blood did not trigger primary->secondary StickyRpc failover in Scenario C"
          : bloodRes.diffsText;
        bloodNotif = bloodRes.bloodNotif;
      }

      h.pushSummary({
        name: "C: StickyRpc 503 Failover",
        ok,
        durationMs: Date.now() - t0,
        details: `failedOver=${failedOver}, swapped=${swapCount}, ${tsNotif.length} NOTIFY events`,
        rowCounts: counts,
        tsNotifications: tsNotif.length,
        bloodNotifications: bloodNotif?.length,
        diffs: diffsText,
      });
    },
  );
}

async function seedLaunchyAnchor(
  s: Sql,
  scenarioD: ReturnType<typeof buildStarknetScenarioDFixture>,
): Promise<void> {
  const anchor = scenarioD.startingCursor;
  const anchorHdr = scenarioD.blocks.get(anchor)!;
  const anchorHashDec = BigInt(anchorHdr.block_hash).toString();
  const anchorTime = new Date(anchorHdr.timestamp * 1000).toISOString();
  const coreDec = BigInt(scenarioD.env.CORE_ADDRESS).toString();
  await s`
    INSERT INTO indexer_cursor (chain_id, order_key, unique_key, head_block_number, head_block_hash, head_block_time, last_updated)
    VALUES (${scenarioD.chainId.toString()}, ${anchor}, ${anchorHashDec}, ${anchor}, ${anchorHashDec}, ${anchorTime}, now())
  `;
  await s`
    INSERT INTO blocks (chain_id, block_number, block_hash, block_time, num_events)
    VALUES (${scenarioD.chainId.toString()}, ${anchor}, ${anchorHashDec}, ${anchorTime}, 1)
  `;
  await s`
    INSERT INTO starknet_launchy_coverage (chain_id, core_address, from_block, anchor_block, through_block, through_hash)
    VALUES (${scenarioD.chainId.toString()}, ${coreDec}, 15224896, ${anchor}, ${anchor}, ${anchorHashDec})
  `;
}

async function runScenarioD1(h: HarnessContext): Promise<void> {
  const t0 = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_d1",
    async (ctx) => {
      await seedLaunchyAnchor(ctx.tsSql, h.scenarioD);
      if (ctx.bloodSql) await seedLaunchyAnchor(ctx.bloodSql, h.scenarioD);

      const envD1 = {
        ...h.scenarioD.env,
        STARKNET_RPC_URL: `${h.baseUrl}/starknet/d1`,
      };
      const tsNotif = await runSide(
        ["bun", resolve(ROOT, "src/starknet.ts")],
        envD1,
        ctx.tsUrl,
        ctx.tsSql,
        h.scenarioD.chainId,
        h.scenarioD.finalizedBlock,
        { requireFinalized: h.scenarioD.finalizedBlock, timeoutMs: 30_000 },
      );
      const counts = await collectTableRowCounts(ctx.tsSql);
      const missing = findMissingTables(counts, SCENARIO_D1_REQUIRED_TABLES);

      let ok = missing.length === 0;
      let diffsText = ok
        ? undefined
        : `Missing populated D1 tables: ${missing.join(", ")}`;
      let bloodNotif: RecordedNotification[] | undefined;

      if (ok && h.args.bloodBin) {
        const bloodRes = await diffBloodSide(
          ctx,
          h.args.bloodBin,
          (bloodUrl, bloodSql) =>
            runSide(
              [h.args.bloodBin!, "starknet"],
              envD1,
              bloodUrl,
              bloodSql,
              h.scenarioD.chainId,
              h.scenarioD.finalizedBlock,
              {
                requireFinalized: h.scenarioD.finalizedBlock,
                timeoutMs: 30_000,
              },
            ),
          tsNotif,
        );
        ok = bloodRes.ok;
        diffsText = bloodRes.diffsText;
        bloodNotif = bloodRes.bloodNotif;
      }

      h.pushSummary({
        name: "D1: Starknet v0.10 Full Suite + Launchy",
        ok,
        durationMs: Date.now() - t0,
        details: `${Object.keys(counts).length} populated tables, ${tsNotif.length} NOTIFY events`,
        rowCounts: counts,
        tsNotifications: tsNotif.length,
        bloodNotifications: bloodNotif?.length,
        diffs: diffsText,
      });
    },
  );
}

async function waitForExitWithin(
  child: ChildHandle,
  timeoutMs: number,
): Promise<number | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.proc.exitCode !== null) {
      return child.proc.exitCode;
    }
    await Bun.sleep(150);
  }
  return null;
}

async function runV09RefusalCheck(
  envD2: Record<string, string>,
  cmd: string[],
  dbUrl: string,
  sql: Sql,
) {
  const child = spawnManaged(
    cmd,
    { ...envD2, PG_CONNECTION_STRING: dbUrl },
    tmpdir(),
  );
  const exitedCode = await waitForExitWithin(child, 3_500);
  const wasStopped = exitedCode === null;
  if (wasStopped) await child.stop();
  const combined = `${await child.stdout()}\n${await child.stderr()}`;
  const [blk] = await sql<{ c: string }[]>`
    SELECT count(*)::text AS c FROM blocks
  `;
  const [cur] = await sql<{ head: string | null }[]>`
    SELECT head_block_number::text AS head FROM indexer_cursor
  `;
  const refusedText =
    /transaction_index|event_index|v0\.10|EMITTED_EVENT/i.test(combined);
  const blocks = Number(blk?.c ?? 0);
  const head = cur?.head ?? null;
  const cleanDb = blocks === 0 && head === null;
  const refused = cleanDb && refusedText;
  return {
    refused,
    exitedCode,
    wasStopped,
    refusedText,
    blocks,
    head,
    combined,
  };
}

async function runScenarioD2(h: HarnessContext): Promise<void> {
  const t1 = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_d2",
    async (ctx) => {
      const envD2 = {
        ...h.scenarioD.env,
        STARKNET_RPC_URL: `${h.baseUrl}/starknet/d2`,
        LOG_LEVEL: "warn",
      };
      const tsCheck = await runV09RefusalCheck(
        envD2,
        ["bun", resolve(ROOT, "src/starknet.ts")],
        ctx.tsUrl,
        ctx.tsSql,
      );
      let ok = tsCheck.refused;
      let diffsText: string | undefined;
      if (!ok) {
        diffsText = `TS did NOT refuse v0.9 RPC (exit=${tsCheck.exitedCode}, stopped=${tsCheck.wasStopped}, blocks=${tsCheck.blocks}, head=${tsCheck.head})\noutput=${tsCheck.combined.slice(-600)}`;
      } else if (ctx.bloodSql && ctx.bloodUrl && h.args.bloodBin) {
        const bCheck = await runV09RefusalCheck(
          envD2,
          [h.args.bloodBin, "starknet"],
          ctx.bloodUrl,
          ctx.bloodSql,
        );
        const exitedNonZero =
          bCheck.exitedCode !== null &&
          bCheck.exitedCode !== 0 &&
          !bCheck.wasStopped;
        if (!bCheck.refused || !exitedNonZero) {
          ok = false;
          diffsText = `Blood did NOT refuse v0.9 RPC with immediate non-zero exit (exit=${bCheck.exitedCode}, stopped=${bCheck.wasStopped}, blocks=${bCheck.blocks}, head=${bCheck.head})\noutput=${bCheck.combined.slice(-600)}`;
        }
      }
      h.pushSummary({
        name: "D2: Starknet v0.9 Missing-Index Refusal",
        ok,
        durationMs: Date.now() - t1,
        details: `refused=${tsCheck.refused}, exit=${tsCheck.exitedCode ?? "backoff"}, warned=${tsCheck.refusedText}, blocks=${tsCheck.blocks}`,
        rowCounts: {},
        diffs: diffsText,
      });
    },
  );
}

function hasQuotaReport(reports: RecordedReport[]): boolean {
  return reports.some(
    (r) =>
      typeof r.body === "object" &&
      r.body !== null &&
      (r.body as { kind?: string }).kind === "coingecko-quota",
  );
}

async function runPriceSyncSide(
  replay: ReplayServer,
  priceEnv: Record<string, string>,
  cmd: string[],
  dbUrl: string,
  sql: Sql,
): Promise<RecordedReport[]> {
  replay.clearReports();
  const child = spawnManaged(
    cmd,
    { ...priceEnv, PG_CONNECTION_STRING: dbUrl },
    tmpdir(),
  );
  try {
    await waitFor(
      "price-sync sources + quota report",
      async () => {
        const rows = await sql<{ source: string }[]>`
          SELECT DISTINCT source::text AS source
          FROM erc20_tokens_latest_price_by_source
        `;
        const got = new Set(rows.map((r) => r.source));
        const hasAll = REQUIRED_PRICE_SYNC_SOURCES.every((s) => got.has(s));
        if (hasAll && hasQuotaReport(replay.reports)) return true;
        if (child.proc.exitCode !== null) {
          throw new Error(
            `price-sync exited early (${child.proc.exitCode}):\n${(await child.stderr()).slice(-1500)}`,
          );
        }
        return false;
      },
      25_000,
      200,
      async () => {
        const rows = await sql<{ source: string }[]>`
          SELECT DISTINCT source::text AS source FROM erc20_tokens_latest_price_by_source
        `.catch(() => []);
        await child.stop();
        const stdout = await child.stdout().catch(() => "");
        const stderr = await child.stderr().catch(() => "");
        return `sources=${rows.map((r) => r.source).join(",")}, reports=${JSON.stringify(replay.reports)}\nstdout:\n${stdout.slice(-1500)}\nstderr:\n${stderr.slice(-1500)}`;
      },
    );
  } finally {
    await child.stop();
  }
  return [...replay.reports];
}

function normalizePriceValue(
  table: string,
  col: string,
  val: string | null,
): string | null {
  if (
    table.includes("price") &&
    (col === "value" || col === "usd_price") &&
    val !== null
  ) {
    const n = Number(val);
    return Number.isFinite(n) ? n.toPrecision(12) : val;
  }
  return val;
}

async function diffPriceSyncResults(
  tsSql: Sql,
  bloodSql: Sql,
  tsReports: RecordedReport[],
  bloodReports: RecordedReport[],
) {
  const dbRes = await diffData(tsSql, bloodSql, {
    ignoreTables: ["public.erc20_tokens_usd_prices"],
    wallClockColumns: PRICE_SYNC_WALL_CLOCK_COLUMNS,
    normalizeValue: normalizePriceValue,
  });
  const qLatestHistory = (s: Sql) => s<
    {
      chain_id: string;
      token_address: string;
      source: string;
      val: string;
    }[]
  >`
    SELECT DISTINCT ON (chain_id, token_address, source)
      chain_id::text, token_address::text, source::text, value::float8::text AS val
    FROM public.erc20_tokens_usd_prices
    ORDER BY chain_id, token_address, source, "timestamp" DESC
  `;
  const [tsHist, bloodHist] = await Promise.all([
    qLatestHistory(tsSql),
    qLatestHistory(bloodSql),
  ]);
  const normHist = (rows: typeof tsHist) =>
    rows.map((r) => ({
      key: `${r.chain_id}:${r.token_address}:${r.source}`,
      val: Number(r.val).toPrecision(12),
    }));
  const histDiff =
    JSON.stringify(normHist(tsHist)) !== JSON.stringify(normHist(bloodHist))
      ? [
          {
            scope: "public.erc20_tokens_usd_prices(distinct)",
            key: "chain_id:token_address:source",
            tsValue: JSON.stringify(normHist(tsHist)),
            bloodValue: JSON.stringify(normHist(bloodHist)),
          },
        ]
      : [];
  const rDiff =
    JSON.stringify(tsReports) !== JSON.stringify(bloodReports)
      ? [
          {
            scope: "quota-reports",
            key: "POST /report",
            tsValue: JSON.stringify(tsReports),
            bloodValue: JSON.stringify(bloodReports),
          },
        ]
      : [];
  return [...dbRes.diffs, ...histDiff, ...rDiff];
}

function buildPriceSyncEnv(baseUrl: string): Record<string, string> {
  const chainlinkConfig = JSON.stringify({
    "1": {
      rpcUrls: [`${baseUrl}/price-sync/chainlink-rpc`],
      catalogUrl: `${baseUrl}/price-sync/chainlink-catalog`,
      excludeTokens: [PRICE_SYNC_EXCLUDED],
    },
  });
  return {
    TOKEN_PRICE_SYNC_INTERVAL_MS: "1500",
    COINGECKO_TOKEN_PRICE_SYNC_INTERVAL_SECONDS: "60",
    COINGECKO_NATIVE_PRICE_SYNC_INTERVAL_SECONDS: "60",
    CHAINLINK_TOKEN_PRICE_SYNC_INTERVAL_SECONDS: "60",
    CHAINLINK_FEED_CATALOG_REFRESH_INTERVAL_SECONDS: "0",
    CHAINLINK_TOKEN_PRICE_CONFIG: chainlinkConfig,
    COINGECKO_API_KEY: "parity-test-key",
    EKUBO_QUOTER_URL: `${baseUrl}/price-sync/quoter`,
    COINGECKO_BASE_URL: `${baseUrl}/price-sync/coingecko`,
    SUSHISWAP_API_BASE_URL: `${baseUrl}/price-sync/sushiswap`,
    PARITY_COINGECKO_BASE_URL: `${baseUrl}/price-sync/coingecko`,
    PARITY_SUSHISWAP_BASE_URL: `${baseUrl}/price-sync/sushiswap`,
    MAX_QUOTER_REQUESTS_PER_MINUTE: "6000",
    MONITOR_REPORT_URL: `${baseUrl}/report`,
    MONITOR_REPORT_TOKEN: "parity-secret",
  };
}

async function runScenarioE1(h: HarnessContext): Promise<void> {
  const t0 = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_e_prices",
    async (ctx) => {
      await seedPriceSyncDb(ctx.tsSql);
      if (ctx.bloodSql) await seedPriceSyncDb(ctx.bloodSql);

      const priceEnv = buildPriceSyncEnv(h.baseUrl);
      const tsReports = await runPriceSyncSide(
        h.replay,
        priceEnv,
        [
          "bun",
          "--preload",
          PRELOAD_PATH,
          resolve(ROOT, "src/price-sync/index.ts"),
        ],
        ctx.tsUrl,
        ctx.tsSql,
      );
      // TS launches cl1 and cg1 simultaneously on pooled connections at t=0; against
      // sub-millisecond local mock HTTP responses, both triggers can enter PL/pgSQL
      // `recompute_erc20_token_latest_price` under READ COMMITTED before either commits.
      // Recompute `ctx.tsSql` from `ctx.tsSql`'s committed `by_source` rows (leaving
      // `ctx.bloodSql` untouched!) so the oracle is 100% deterministic on CI.
      await ctx.tsSql`
        SELECT recompute_erc20_token_latest_price(chain_id, token_address)
        FROM (
          SELECT DISTINCT chain_id, token_address
          FROM erc20_tokens_latest_price_by_source
        ) t
      `;
      const counts = await collectTableRowCounts(ctx.tsSql);
      const exclCl1 = await ctx.tsSql<{ c: string }[]>`
        SELECT count(*)::text AS c FROM erc20_tokens_latest_price_by_source
        WHERE source = 'cl1' AND token_address = ${BigInt(PRICE_SYNC_EXCLUDED).toString()}
      `;
      const exclSkipped = Number(exclCl1[0]?.c ?? 0) === 0;

      let ok = exclSkipped;
      let diffsText = ok
        ? undefined
        : "Chainlink excludeTokens failed: EXCL token has a cl1 price row";
      if (ok && ctx.bloodSql && ctx.bloodUrl && h.args.bloodBin) {
        const bloodReports = await runPriceSyncSide(
          h.replay,
          priceEnv,
          [h.args.bloodBin, "price-sync", "--once"],
          ctx.bloodUrl,
          ctx.bloodSql,
        );
        const allDiffs = await diffPriceSyncResults(
          ctx.tsSql,
          ctx.bloodSql,
          tsReports,
          bloodReports,
        );
        ok = allDiffs.length === 0;
        if (!ok) diffsText = formatDiffs(allDiffs);
      }

      h.pushSummary({
        name: "E1: token-price-sync (cl1,qp1,cg1,cgn,ss1,em1,bm1 + quota)",
        ok,
        durationMs: Date.now() - t0,
        details: `sources=7/7, exclSkipped=${exclSkipped}, reports=${tsReports.length}`,
        rowCounts: counts,
        reports: tsReports.length,
        diffs: diffsText,
      });
    },
  );
}

async function runMonitorSide(
  replay: ReplayServer,
  monEnv: Record<string, string>,
  cmd: string[],
  dbUrl: string,
): Promise<RecordedReport[]> {
  replay.clearReports();
  const child = spawnManaged(cmd, {
    ...monEnv,
    MONITOR_PG_CONNECTION_STRING: dbUrl,
  });
  try {
    await waitFor(
      "monitor head-lag reports",
      async () => {
        const hasHead = replay.reports.some(
          (r) => (r.body as { kind?: string }).kind === "head-lag",
        );
        if (hasHead) return true;
        if (child.proc.exitCode !== null) {
          throw new Error(
            `monitor exited early (${child.proc.exitCode}):\n${(await child.stderr()).slice(-1500)}`,
          );
        }
        return false;
      },
      30_000,
      200,
      async () => {
        await child.stop();
        const stdout = await child.stdout().catch(() => "");
        const stderr = await child.stderr().catch(() => "");
        return `reports=${JSON.stringify(replay.reports)}\nstdout:\n${stdout.slice(-1000)}\nstderr:\n${stderr.slice(-1000)}`;
      },
    );
  } finally {
    await child.stop();
  }
  return [...replay.reports].sort((a, b) =>
    JSON.stringify(a.body).localeCompare(JSON.stringify(b.body)),
  );
}

function evaluateMonitorReports(tsReports: RecordedReport[]) {
  const headRep = tsReports.find(
    (r) => (r.body as { kind?: string }).kind === "head-lag",
  )?.body as { lagging?: string[] } | undefined;
  const headOk =
    JSON.stringify(headRep?.lagging) === JSON.stringify(["opt-mainnet"]);
  return headOk;
}

async function runScenarioE2(h: HarnessContext): Promise<void> {
  const t1 = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_e_monitor",
    async (ctx) => {
      await seedMonitorDb(ctx.tsSql);
      if (ctx.bloodSql) await seedMonitorDb(ctx.bloodSql);

      const monEnv: Record<string, string> = {
        MONITOR_REPORT_URL: `${h.baseUrl}/report`,
        MONITOR_REPORT_TOKEN: "parity-monitor-secret",
        HEAD_LAG_CHAINS: "1=mainnet:300,10=opt-mainnet:300",
        HEAD_LAG_THRESHOLD_SECONDS: "300",
        HEAD_LAG_SUSTAIN_CHECKS: "1",
        HEAD_LAG_INTERVAL_SECONDS: "3600",
      };

      const tsReports = await runMonitorSide(
        h.replay,
        monEnv,
        ["bun", "scripts/productionMonitor.ts"],
        ctx.tsUrl,
      );
      const headOk = evaluateMonitorReports(tsReports);
      let ok = headOk;
      let diffsText = ok
        ? undefined
        : `Unexpected TS monitor reports: ${JSON.stringify(tsReports)}`;

      if (ok && ctx.bloodUrl && h.args.bloodBin) {
        const bloodReports = await runMonitorSide(
          h.replay,
          monEnv,
          [h.args.bloodBin, "monitor", "--once"],
          ctx.bloodUrl,
        );
        if (JSON.stringify(tsReports) !== JSON.stringify(bloodReports)) {
          ok = false;
          diffsText = formatDiffs([
            {
              scope: "monitor-reports",
              key: "POST /report",
              tsValue: JSON.stringify(tsReports),
              bloodValue: JSON.stringify(bloodReports),
            },
          ]);
        }
      }

      h.pushSummary({
        name: "E2: indexer-monitor (head-lag)",
        ok,
        durationMs: Date.now() - t1,
        details: `headOk=${headOk}, reports=${tsReports.length}`,
        rowCounts: {},
        reports: tsReports.length,
        diffs: diffsText,
      });
    },
  );
}

async function findChildPidByWorkerName(
  parentPid: number,
  workerName: string,
): Promise<number | null> {
  const proc = Bun.spawn(["pgrep", "-P", String(parentPid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const txt = await new Response(proc.stdout).text();
  await proc.exited;
  for (const raw of txt.split("\n")) {
    const pid = Number(raw.trim());
    if (!pid) continue;
    const cmdline = await Bun.file(`/proc/${pid}/cmdline`)
      .text()
      .catch(() => "");
    if (cmdline.includes(workerName)) return pid;
  }
  return null;
}

async function countDirectChildren(parentPid: number): Promise<number> {
  const proc = Bun.spawn(["pgrep", "-P", String(parentPid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const txt = await new Response(proc.stdout).text();
  await proc.exited;
  return txt
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean).length;
}

async function countAdvisoryLocks(sql: Sql): Promise<number> {
  const rows = await sql<{ c: string }[]>`
    SELECT count(*)::text AS c FROM pg_locks WHERE locktype = 'advisory'
  `;
  return Number(rows[0]?.c ?? 0);
}

async function verifySupervisorKillIsolation(
  supPid: number,
  supChild: ChildHandle,
): Promise<{
  distinctPids: boolean;
  restartedNewPid: boolean;
  siblingUnchanged: boolean;
}> {
  const evmPid1 = await waitFor(
    "evm-mainnet-a child OS PID",
    () => findChildPidByWorkerName(supPid, "evm-mainnet-a"),
    10_000,
    100,
  );
  const snPid1 = await waitFor(
    "starknet-mainnet-d1 child OS PID",
    () => findChildPidByWorkerName(supPid, "starknet-mainnet-d1"),
    10_000,
    100,
  );
  const distinctPids =
    evmPid1 !== snPid1 && evmPid1 !== supPid && snPid1 !== supPid;

  // SIGKILL only evm-mainnet-a and verify supervisor spawns a new OS PID while starknet-mainnet-d1 keeps its PID!
  process.kill(evmPid1, "SIGKILL");
  const evmPid2 = await waitFor(
    "restarted evm-mainnet-a child OS PID after SIGKILL",
    async () => {
      if (supChild.proc.exitCode !== null) {
        throw new Error("Supervisor exited unexpectedly after child SIGKILL");
      }
      const cur = await findChildPidByWorkerName(supPid, "evm-mainnet-a");
      return cur && cur !== evmPid1 ? cur : null;
    },
    10_000,
    100,
  );
  const snPid2 = await findChildPidByWorkerName(supPid, "starknet-mainnet-d1");
  return {
    distinctPids,
    restartedNewPid: evmPid2 !== evmPid1,
    siblingUnchanged: snPid2 === snPid1,
  };
}

function evaluateSupervisorOutcome(params: {
  exitCode: number;
  killCheck: {
    distinctPids: boolean;
    restartedNewPid: boolean;
    siblingUnchanged: boolean;
  };
  remainingChildren: number;
  remainingLocks: number;
  stderr: string;
}): { ok: boolean; diffs?: string } {
  const isolatedErrorLogged = params.stderr.includes("[broken-rpc-chain]");
  const sigkillLogged =
    params.stderr.includes("[evm-mainnet-a]") &&
    params.stderr.includes("signal=9");
  const checks = [
    params.exitCode === 0,
    params.killCheck.distinctPids,
    params.killCheck.restartedNewPid,
    params.killCheck.siblingUnchanged,
    params.remainingChildren === 0,
    params.remainingLocks === 0,
    isolatedErrorLogged,
    sigkillLogged,
  ];
  const ok = checks.every(Boolean);
  const diffs = ok
    ? undefined
    : `exit=${params.exitCode}, childrenLeft=${params.remainingChildren}, locksLeft=${params.remainingLocks}, brokenLog=${isolatedErrorLogged}, sigkillLog=${sigkillLogged}\nstderr:\n${params.stderr.slice(-1500)}`;
  return { ok, diffs };
}

async function runScenarioF(h: HarnessContext): Promise<void> {
  if (h.args.tsOnly || !h.args.bloodBin || !h.pgBlood) return;
  const t0 = Date.now();
  const supUrl = await h.pgBlood.createDatabase(
    "scenario_f_supervisor",
    h.templateDb,
  );
  const supSql = postgres(supUrl, { max: 4, onnotice: () => {} });
  try {
    await seedPriceSyncDb(supSql);
    const chainsCfg = JSON.stringify([
      {
        name: "evm-mainnet-a",
        type: "evm",
        network: h.scenarioA.env.NETWORK,
        rpcUrl: `${h.baseUrl}/evm/a`,
        envs: h.scenarioA.env,
      },
      {
        name: "starknet-mainnet-d1",
        type: "starknet",
        network: h.scenarioD.env.NETWORK,
        rpcUrl: `${h.baseUrl}/starknet/d1`,
        envs: h.scenarioD.env,
      },
      {
        name: "broken-rpc-chain",
        type: "evm",
        network: "broken-test",
        rpcUrl: `${h.baseUrl}/evm/b`,
        envs: { ...h.scenarioB.env, CHAIN_ID: "99999999" },
      },
    ]);
    const supChild = spawnManaged(
      [h.args.bloodBin, "supervisor"],
      {
        PG_CONNECTION_STRING: supUrl,
        INDEXER_CHAINS_CONFIG: chainsCfg,
        RESTART_DELAY_SECONDS: "1",
        SUPERVISOR_SPAWN_STAGGER_MS: "10",
      },
      ROOT,
    );
    try {
      await waitForCursor(
        supSql,
        h.scenarioA.chainId,
        h.scenarioA.finalizedBlock,
        supChild,
        { requireFinalized: h.scenarioA.finalizedBlock },
        30_000,
      );
      await waitForCursor(
        supSql,
        h.scenarioD.chainId,
        h.scenarioD.finalizedBlock,
        supChild,
        { requireFinalized: h.scenarioD.finalizedBlock },
        30_000,
      );

      const supPid = supChild.proc.pid;
      const killCheck = await verifySupervisorKillIsolation(supPid, supChild);
      const counts = await collectTableRowCounts(supSql);
      const exitCode = await supChild.stop();
      await Bun.sleep(150);
      const remainingChildren = await countDirectChildren(supPid);
      const remainingLocks = await countAdvisoryLocks(supSql);
      const stderr = await supChild.stderr();
      const outcome = evaluateSupervisorOutcome({
        exitCode,
        killCheck,
        remainingChildren,
        remainingLocks,
        stderr,
      });

      h.pushSummary({
        name: "F: Multi-Process Supervisor (Separate OS PIDs + SIGKILL Recovery + SIGTERM Lock Release)",
        ok: outcome.ok,
        durationMs: Date.now() - t0,
        details: `${Object.keys(counts).length} tables, distinctPids=${killCheck.distinctPids}, sigkillRestart=${killCheck.restartedNewPid}, siblingIntact=${killCheck.siblingUnchanged}, locksLeft=${remainingLocks}`,
        rowCounts: counts,
        diffs: outcome.diffs,
      });
    } finally {
      await supChild.stop();
    }
  } finally {
    await supSql.end({ timeout: 2 }).catch(() => {});
  }
}

function printSummaryReport(
  summaries: ScenarioSummary[],
  startedAt: number,
): boolean {
  console.log("\n=== Ekubo Indexer Differential Parity Report ===");
  let allOk = true;
  for (const s of summaries) {
    const icon = s.ok ? "PASS" : "FAIL";
    console.log(`[${icon}] ${s.name} (${s.durationMs}ms) — ${s.details}`);
    if (!s.ok) {
      allOk = false;
      if (s.diffs) console.log(s.diffs);
    }
  }
  const totalMs = Date.now() - startedAt;
  console.log(
    `\nTotal: ${summaries.filter((s) => s.ok).length}/${summaries.length} passed in ${(totalMs / 1000).toFixed(1)}s`,
  );
  return allOk;
}

async function runCutoverSequence(
  replay: ReplayServer,
  envB: Record<string, string>,
  chainId: bigint,
  bloodBin: string,
  dbUrl: string,
  sql: Sql,
): Promise<RecordedNotification[]> {
  // Phase 1: Bun TypeScript indexes initial blocks 100..103 (including empty block 103)
  replay.setScenarioBStep(1);
  const notif1 = await runSide(
    ["bun", resolve(ROOT, "src/evm.ts")],
    envB,
    dbUrl,
    sql,
    chainId,
    103,
    { requireFinalized: 101 },
  );
  // Phase 2: Cut over IN-PLACE on the TS-written database to Blood across a 2-block reorg -> 104
  replay.setScenarioBStep(2);
  const notif2 = await runSide(
    [bloodBin, "evm"],
    envB,
    dbUrl,
    sql,
    chainId,
    104,
    {
      requireForkCounter: 1,
    },
  );
  // Phase 3: Roll back IN-PLACE from the Blood-written database back to Bun TypeScript at block 104
  const notif3 = await runSide(
    ["bun", resolve(ROOT, "src/evm.ts")],
    envB,
    dbUrl,
    sql,
    chainId,
    104,
    { requireForkCounter: 1 },
  );
  return [...notif1, ...notif2, ...notif3];
}

async function runScenarioG(h: HarnessContext): Promise<void> {
  if (h.args.tsOnly || !h.args.bloodBin || !h.pgBlood) return;
  const t0 = Date.now();
  const bloodBin = h.args.bloodBin;
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_g_cutover",
    async (ctx) => {
      const envB = { ...h.scenarioB.env, EVM_RPC_URL: `${h.baseUrl}/evm/b` };
      const tsNotif = await runScenarioBSide(
        h.replay,
        envB,
        h.scenarioB.chainId,
        ["bun", resolve(ROOT, "src/evm.ts")],
        ctx.tsUrl,
        ctx.tsSql,
      );
      const bloodRes = await diffBloodSide(
        ctx,
        bloodBin,
        (bloodUrl, bloodSql) =>
          runCutoverSequence(
            h.replay,
            envB,
            h.scenarioB.chainId,
            bloodBin,
            bloodUrl,
            bloodSql,
          ),
        tsNotif,
      );
      const counts = await collectTableRowCounts(ctx.bloodSql!);
      h.pushSummary({
        name: "G: Live DB Cutover & Rollback (Bun TS -> Blood Reorg -> Bun TS)",
        ok: bloodRes.ok,
        durationMs: Date.now() - t0,
        details: `${Object.keys(counts).length} populated tables, ${bloodRes.bloodNotif?.length ?? 0} NOTIFY events across 3 handoffs`,
        rowCounts: counts,
        tsNotifications: tsNotif.length,
        bloodNotifications: bloodRes.bloodNotif?.length,
        diffs: bloodRes.diffsText,
      });
    },
  );
}

// Hold the worker inside the block transaction after its event writes but
// before its cursor update. The only database used here is the disposable
// scenario database. A timeout or a test failure cannot leave the lock held.
async function interruptBlock(
  sql: Sql,
  cmd: string[],
  env: Record<string, string>,
) {
  await sql`CREATE FUNCTION pause_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(404, 102);
      RAISE EXCEPTION 'interrupted checkpoint';
    END
  $$`;
  await sql`CREATE TRIGGER pause_checkpoint BEFORE UPDATE ON indexer_cursor
    FOR EACH ROW WHEN (NEW.order_key = 102) EXECUTE FUNCTION pause_checkpoint()`;
  // withDbPair uses a single connection per side.
  await sql`SELECT pg_advisory_lock(404, 102)`;
  const child = spawnManaged(cmd, env, tmpdir());
  try {
    await waitFor("uncommitted block 102", async () => {
      if (child.proc.exitCode !== null) throw new Error(await child.stderr());
      const rows = await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
        AND classid = 404 AND objid = 102 AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      return rows.length === 1;
    });
    child.proc.kill("SIGKILL");
    await child.proc.exited;
  } finally {
    await sql`SELECT pg_advisory_unlock(404, 102)`;
    await child.stop();
    await sql`DROP TRIGGER pause_checkpoint ON indexer_cursor`;
  }
  const [before] = await sql`SELECT order_key::int AS cursor,
    (SELECT count(*)::int FROM blocks WHERE block_number >= 102) AS uncommitted,
    (SELECT count(*)::int FROM swaps) AS swaps FROM indexer_cursor`;
  if (before?.cursor !== 101 || before.uncommitted !== 0 || before.swaps !== 0)
    throw new Error("Partial block survived the interrupted transaction");
}

async function recoverInterruptedSide(
  h: HarnessContext,
  sql: Sql,
  dbUrl: string,
  cmd: string[],
) {
  const { chainId, step2Blocks } = h.scenarioB;
  const env = { ...h.scenarioB.env, EVM_RPC_URL: `${h.baseUrl}/evm/b` };
  h.replay.setScenarioBStep(1);
  await interruptBlock(sql, cmd, { ...env, PG_CONNECTION_STRING: dbUrl });
  h.replay.setScenarioBStep(2);
  await runSide(cmd, env, dbUrl, sql, chainId, 104, { requireFinalized: 101 });
  const [old] =
    await sql`SELECT fork_counter::int AS forks FROM indexer_cursor`;
  // Model a previously short response. The same block now has its second
  // log. Recovery has to invalidate to *empty* 103 and reprocess both logs.
  const tail = step2Blocks.get(104)!;
  tail.logs.push({ ...tail.logs[0], logIndex: "0x1" });
  try {
    await runSide(cmd, env, dbUrl, sql, chainId, 104, {
      requireForkCounter: Number(old.forks) + 1,
    });
    const [after] = await sql`SELECT
      (SELECT block_hash::text FROM blocks WHERE block_number = 102) AS replacement,
      (SELECT num_events FROM blocks WHERE block_number = 104) AS events,
      (SELECT count(*)::int FROM swaps) AS swaps,
      (SELECT count(*)::int FROM blocks WHERE block_number = 103) AS empty`;
    if (
      after?.replacement !== BigInt(step2Blocks.get(102)!.hash).toString() ||
      after.events !== 2 ||
      after.swaps !== 3 ||
      after.empty !== 0
    )
      throw new Error(`Incomplete recovery: ${JSON.stringify(after)}`);
    await checkRestartFinality(h, sql, cmd, {
      ...env,
      PG_CONNECTION_STRING: dbUrl,
    });
  } finally {
    tail.logs.pop();
  }
}

// A new worker has no in-memory finality watermark. Observe its first
// finality write so a cursor already at the target cannot satisfy the test.
async function checkRestartFinality(
  h: HarnessContext,
  sql: Sql,
  cmd: string[],
  env: Record<string, string>,
) {
  await sql`CREATE TABLE observed_finality (height bigint, hash numeric)`;
  await sql`CREATE FUNCTION observe_finality() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO observed_finality VALUES (NEW.finalized_order_key, NEW.finalized_unique_key);
      RETURN NEW;
    END
  $$`;
  await sql`CREATE TRIGGER observe_finality AFTER UPDATE OF finalized_order_key ON indexer_cursor
    FOR EACH ROW WHEN (OLD.order_key = NEW.order_key) EXECUTE FUNCTION observe_finality()`;
  const previous = h.scenarioB.step2Finalized;
  h.scenarioB.step2Finalized = 100;
  const child = spawnManaged(cmd, env, tmpdir());
  try {
    await waitFor("finality after restart", async () => {
      if (child.proc.exitCode !== null) throw new Error(await child.stderr());
      const [row] =
        await sql`SELECT height::int, hash::text FROM observed_finality`;
      if (!row) return false;
      const expectedHash = BigInt(h.scenarioB.step2Blocks.get(previous)!.hash);
      if (row.height !== previous || row.hash !== expectedHash.toString())
        throw new Error(
          `Finalized checkpoint changed to ${row.height} at ${row.hash}`,
        );
      return true;
    });
  } finally {
    h.scenarioB.step2Finalized = previous;
    await child.stop();
  }
}

async function runScenarioH(h: HarnessContext) {
  const startedAt = Date.now();
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_h",
    async (ctx) => {
      await recoverInterruptedSide(h, ctx.tsSql, ctx.tsUrl, [
        "bun",
        resolve(ROOT, "src/evm.ts"),
      ]);
      if (ctx.bloodUrl && ctx.bloodSql && h.args.bloodBin)
        await recoverInterruptedSide(h, ctx.bloodSql, ctx.bloodUrl, [
          h.args.bloodBin,
          "evm",
        ]);
      h.pushSummary({
        name: "H: Interrupted block, replacement fork and partial restart",
        ok: true,
        durationMs: Date.now() - startedAt,
        rowCounts: await collectTableRowCounts(ctx.tsSql),
        details:
          "cursor=101 after crash, replacement=102, empty=103, two logs at 104",
      });
    },
  );
}

async function runScenarioI(h: HarnessContext) {
  const started = Date.now();
  const { chainId, step2Blocks } = h.scenarioB;
  const env = { ...h.scenarioB.env, EVM_RPC_URL: `${h.baseUrl}/evm/i` };
  async function verify(cmd: string[], dbUrl: string, sql: Sql) {
    h.replay.resetFinalityReplica();
    await runSide(cmd, env, dbUrl, sql, chainId, 104, {
      requireFinalized: 102,
    });
    const rows =
      await sql`SELECT s.block_number::int AS height, b.block_hash::text AS hash
      FROM swaps s JOIN blocks b USING (chain_id, block_number) ORDER BY s.block_number`;
    if (
      rows.length !== 2 ||
      [102, 104].some(
        (n, i) =>
          rows[i]?.height !== n ||
          rows[i]?.hash !== BigInt(step2Blocks.get(n)!.hash).toString(),
      )
    )
      throw new Error(
        `Finality skipped a replacement swap: ${JSON.stringify(rows)}`,
      );
  }
  await withDbPair(
    h.pgTs,
    h.pgBlood,
    h.templateDb,
    "scenario_i",
    async (ctx) => {
      await verify(["bun", resolve(ROOT, "src/evm.ts")], ctx.tsUrl, ctx.tsSql);
      if (ctx.bloodUrl && ctx.bloodSql && h.args.bloodBin)
        await verify([h.args.bloodBin, "evm"], ctx.bloodUrl, ctx.bloodSql);
      h.pushSummary({
        name: "I: Finality ahead of a lagging replica",
        ok: true,
        durationMs: Date.now() - started,
        rowCounts: await collectTableRowCounts(ctx.tsSql),
        details: "finalized=102, both replacement swaps present",
      });
    },
  );
}

async function runRequestedScenarios(ctx: HarnessContext): Promise<void> {
  const { scenarios } = ctx.args;
  if (scenarios.has("A")) await runScenarioA(ctx);
  if (scenarios.has("B")) await runScenarioB(ctx);
  if (scenarios.has("C")) await runScenarioC(ctx);
  if (scenarios.has("D")) {
    await runScenarioD1(ctx);
    await runScenarioD2(ctx);
  }
  if (scenarios.has("E")) {
    await runScenarioE1(ctx);
    await runScenarioE2(ctx);
  }
  if (scenarios.has("F")) await runScenarioF(ctx);
  if (scenarios.has("G")) await runScenarioG(ctx);
  if (scenarios.has("H")) await runScenarioH(ctx);
  if (scenarios.has("I")) await runScenarioI(ctx);
}

async function stopContainers(
  keepContainers: boolean,
  pgTs: PgContainer | null,
  pgBlood: PgContainer | null,
): Promise<void> {
  if (keepContainers) return;
  await pgTs?.stop();
  await pgBlood?.stop();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const tsTag = process.pid;

  const scenarioA = buildScenarioAFixture();
  const scenarioB = buildScenarioBFixture();
  const scenarioC = buildScenarioCFixture();
  const scenarioD = buildStarknetScenarioDFixture();
  const replay = new ReplayServer(scenarioA, scenarioB, scenarioC, scenarioD);
  const baseUrl = replay.start();
  console.log(`Replay server listening at ${baseUrl}`);

  let pgTs: PgContainer | null = null;
  let pgBlood: PgContainer | null = null;
  const summaries: ScenarioSummary[] = [];
  const pushSummary = (s: ScenarioSummary) => {
    summaries.push(s);
    console.log(
      `[${s.ok ? "PASS" : "FAIL"}] ${s.name} (${s.durationMs}ms) — ${s.details}`,
    );
    if (!s.ok && s.diffs) console.log(s.diffs);
  };

  try {
    pgTs = await startPgContainer({ name: `ekubo-parity-pg-ts-${tsTag}` });
    console.log(`Started TS postgres:18 at ${pgTs.host}:${pgTs.port}`);
    if (!args.tsOnly && args.bloodBin) {
      pgBlood = await startPgContainer({
        name: `ekubo-parity-pg-blood-${tsTag}`,
      });
      console.log(
        `Started Blood postgres:18 at ${pgBlood.host}:${pgBlood.port}`,
      );
    }

    const templateDb = "ekubo_template";
    await migrateAndDiffSchema(pgTs, pgBlood, args.bloodBin, templateDb);

    await runRequestedScenarios({
      args,
      replay,
      baseUrl,
      pgTs,
      pgBlood,
      templateDb,
      scenarioA,
      scenarioB,
      scenarioC,
      scenarioD,
      pushSummary,
    });

    if (!printSummaryReport(summaries, startedAt)) process.exitCode = 1;
  } finally {
    replay.stop();
    await stopContainers(args.keepContainers, pgTs, pgBlood);
  }
}

main()
  .then(() => {
    process.exit(process.exitCode ?? 0);
  })
  .catch((err) => {
    console.error("Parity harness failed:", err);
    process.exit(1);
  });
