import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import postgres, { type Sql } from "postgres";
import {
  collectTableRowCounts,
  diffData,
  diffNotifications,
  diffSchema,
  formatDiffs,
  NotificationCollector,
  type RecordedNotification,
} from "./dbDiff";
import { median, spawnMeasured, type ProcessMetrics } from "./live/benchmark";
import {
  INDEXER_ROOT,
  LIVE_FIXTURES_DIR,
  type LiveEvmFixture,
  type LiveStarknetFixture,
  type SeedPoolKey,
} from "./live/envConfig";
import { LiveReplayServer } from "./live/liveReplayServer";
import { startPgContainer, type PgContainer } from "./pgContainer";

interface CliArgs {
  bloodBin: string;
  chains: Set<string>;
  benchRuns: number;
  keepContainers: boolean;
}

function parseChainSet(raw: string): Set<string> {
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function consumeFlag(argv: string[], idx: number, args: CliArgs): number {
  const flag = argv[idx];
  switch (flag) {
    case "--blood-bin": {
      const val = argv[idx + 1];
      if (!val) throw new Error("--blood-bin requires a path");
      args.bloodBin = val;
      return idx + 1;
    }
    case "--chains": {
      args.chains = parseChainSet(argv[idx + 1] ?? "");
      return idx + 1;
    }
    case "--bench-runs": {
      const val = Number(argv[idx + 1]);
      if (!Number.isSafeInteger(val) || val < 1) {
        throw new Error("--bench-runs must be a positive integer");
      }
      args.benchRuns = val;
      return idx + 1;
    }
    case "--keep-containers":
      args.keepContainers = true;
      return idx;
    default:
      throw new Error(`Unknown flag: ${flag}`);
  }
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    bloodBin: "",
    chains: new Set(["eth", "arb", "starknet"]),
    benchRuns: 3,
    keepContainers: false,
  };
  for (let i = 0; i < argv.length; i++) {
    i = consumeFlag(argv, i, args);
  }
  if (!args.bloodBin) {
    throw new Error("Specify --blood-bin <path>");
  }
  return args;
}

function loadJson<T>(fileName: string): T {
  const path = resolve(LIVE_FIXTURES_DIR, fileName);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

async function runOneShot(
  cmd: string[],
  env: Record<string, string>,
  cwd = INDEXER_ROOT,
): Promise<{ code: number; stdout: string; stderr: string }> {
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
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function checkCursorReached(
  sql: Sql,
  chainId: string,
  targetBlock: number,
): Promise<boolean> {
  const rows = await sql<
    {
      order_key: string;
      finalized_order_key: string | null;
      head_block_number: string | null;
    }[]
  >`
    SELECT order_key::text, finalized_order_key::text, head_block_number::text
    FROM indexer_cursor
    WHERE chain_id = ${chainId}
  `;
  const row = rows[0];
  if (!row) return false;
  const head = Number(row.head_block_number ?? row.order_key);
  const fin =
    row.finalized_order_key !== null ? Number(row.finalized_order_key) : -1;
  return head >= targetBlock && fin >= targetBlock;
}

async function waitForTargetBlock(
  sql: Sql,
  chainId: string,
  targetBlock: number,
  handle: ReturnType<typeof spawnMeasured>,
  timeoutMs: number,
  pollMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (handle.exitedEarly()) {
      const m = await handle.stop();
      throw new Error(
        `Process exited early (code=${m.exitCode})\nstdout:\n${m.stdout.slice(-2000)}\nstderr:\n${m.stderr.slice(-2000)}`,
      );
    }
    if (await checkCursorReached(sql, chainId, targetBlock)) return;
    await Bun.sleep(pollMs);
  }
  const m = await handle.stop();
  throw new Error(
    `Timed out waiting for chain=${chainId} block>=${targetBlock}\nstdout:\n${m.stdout.slice(-2000)}\nstderr:\n${m.stderr.slice(-2000)}`,
  );
}

interface ChainSpec {
  id: string;
  label: string;
  type: "evm" | "starknet";
  chainId: string;
  targetBlock: number;
  eventCount: number;
  blockSpan: number;
  env: Record<string, string>;
  seedPoolKeys: SeedPoolKey[];
}

async function seedPoolKeysIntoDb(
  sql: Sql,
  chainId: string,
  poolKeys: SeedPoolKey[],
): Promise<void> {
  for (const pk of poolKeys) {
    await sql`
      INSERT INTO pool_keys (
        chain_id,
        core_address,
        pool_id,
        token0,
        token1,
        fee,
        tick_spacing,
        pool_extension,
        fee_denominator,
        pool_config,
        pool_config_type,
        stableswap_center_tick,
        stableswap_amplification
      ) VALUES (
        ${chainId},
        ${BigInt(pk.coreAddress).toString()},
        ${BigInt(pk.poolId).toString()},
        ${BigInt(pk.token0).toString()},
        ${BigInt(pk.token1).toString()},
        ${pk.fee},
        ${pk.tickSpacing},
        ${BigInt(pk.poolExtension).toString()},
        ${pk.feeDenominator},
        ${pk.poolConfig ? BigInt(pk.poolConfig).toString() : null},
        ${pk.poolConfigType},
        ${pk.stableswapCenterTick},
        ${pk.stableswapAmplification}
      )
      ON CONFLICT (chain_id, core_address, pool_id) DO NOTHING
    `;
  }
}

function buildEvmSpec(fixture: LiveEvmFixture, rpcUrl: string): ChainSpec {
  const network = fixture.chain === "arb-mainnet" ? "arb-mainnet" : "mainnet";
  const envCopy: Record<string, string> = { ...fixture.env };
  // Window starts mid-chain past ZeroSeedLaunch's deploy block (zero launch
  // logs exist in these windows), so omit the launch catch-up guard pin.
  delete envCopy.ZERO_SEED_LAUNCH_ADDRESS;
  delete envCopy.ZERO_SEED_LAUNCH_RUNTIME_CODEHASH;
  return {
    id: fixture.chain,
    label: fixture.chain,
    type: "evm",
    chainId: fixture.chainId,
    targetBlock: fixture.toBlock,
    eventCount: fixture.stats.totalLogs,
    blockSpan: fixture.stats.blockSpan,
    seedPoolKeys: fixture.seedPoolKeys ?? [],
    env: {
      ...envCopy,
      NETWORK: network,
      EVM_RPC_URL: rpcUrl,
      LIMIT_ORDERS_DEPLOY_BLOCK: String(fixture.fromBlock),
      REORG_WINDOW_SECONDS: "1",
      POLL_INTERVAL_MS: "100",
      MAX_POLL_INTERVAL_MS: "100",
      QUIET_POLLS_BEFORE_BACKOFF: "100",
    },
  };
}

function buildStarknetSpec(
  fixture: LiveStarknetFixture,
  rpcUrl: string,
): ChainSpec {
  return {
    id: fixture.chain,
    label: fixture.chain,
    type: "starknet",
    chainId: fixture.chainId,
    targetBlock: fixture.toBlock,
    eventCount: fixture.stats.totalEvents,
    blockSpan: fixture.stats.blockSpan,
    seedPoolKeys: fixture.seedPoolKeys ?? [],
    env: {
      ...fixture.env,
      NETWORK: "mainnet",
      STARKNET_RPC_URL: rpcUrl,
      REORG_WINDOW_SECONDS: "1",
      POLL_INTERVAL_MS: "100",
      MAX_POLL_INTERVAL_MS: "100",
      QUIET_POLLS_BEFORE_BACKOFF: "100",
    },
  };
}

function commandForRuntime(
  runtime: "ts" | "blood",
  type: "evm" | "starknet",
  bloodBin: string,
): string[] {
  if (runtime === "ts") {
    return ["bun", resolve(INDEXER_ROOT, `src/${type}.ts`)];
  }
  return [bloodBin, type];
}

async function runSingleIndexing(params: {
  cmd: string[];
  env: Record<string, string>;
  dbUrl: string;
  sql: Sql;
  chainId: string;
  targetBlock: number;
  collectNotifs: boolean;
  pollMs: number;
}): Promise<{ metrics: ProcessMetrics; notifs: RecordedNotification[] }> {
  const collector = params.collectNotifs
    ? await NotificationCollector.start(params.dbUrl)
    : null;
  const handle = spawnMeasured(
    params.cmd,
    { ...params.env, PG_CONNECTION_STRING: params.dbUrl },
    tmpdir(),
  );
  try {
    await waitForTargetBlock(
      params.sql,
      params.chainId,
      params.targetBlock,
      handle,
      60_000,
      params.pollMs,
    );
    if (params.collectNotifs) await Bun.sleep(200);
    const metrics = await handle.stop();
    if (params.collectNotifs) await Bun.sleep(100);
    return { metrics, notifs: collector ? collector.drain() : [] };
  } finally {
    await handle.stop();
    if (collector) await collector.stop();
  }
}

async function migrateAndVerifySchema(
  pgTs: PgContainer,
  pgBlood: PgContainer,
  bloodBin: string,
  templateDb: string,
): Promise<void> {
  const tsUrl = await pgTs.createDatabase(templateDb);
  const tsMig = await runOneShot(["bun", "scripts/migrate.ts"], {
    PG_CONNECTION_STRING: tsUrl,
  });
  if (tsMig.code !== 0) {
    throw new Error(`TS migrate failed:\n${tsMig.stdout}\n${tsMig.stderr}`);
  }
  const bloodUrl = await pgBlood.createDatabase(templateDb);
  const bloodMig = await runOneShot([bloodBin, "migrate"], {
    PG_CONNECTION_STRING: bloodUrl,
  });
  if (bloodMig.code !== 0) {
    throw new Error(
      `Blood migrate failed:\n${bloodMig.stdout}\n${bloodMig.stderr}`,
    );
  }
  const tsSql = postgres(tsUrl, { max: 2, onnotice: () => {} });
  const bloodSql = postgres(bloodUrl, { max: 2, onnotice: () => {} });
  try {
    const schema = await diffSchema(tsSql, bloodSql);
    if (!schema.ok) {
      throw new Error(`Schema diff FAILED:\n${formatDiffs(schema.diffs)}`);
    }
    console.log(
      `Schema parity PASSED (${schema.migrationCount} migrations, ${schema.columnCount} cols, ${schema.indexCount} idx, ${schema.triggerCount} triggers, ${schema.viewCount} views, ${schema.matviewCount} matviews, ${schema.functionCount} funcs)`,
    );
  } finally {
    await tsSql.end({ timeout: 2 }).catch(() => {});
    await bloodSql.end({ timeout: 2 }).catch(() => {});
  }
}

interface ChainReport {
  spec: ChainSpec;
  parityOk: boolean;
  tsCounts: Record<string, number>;
  bloodCounts: Record<string, number>;
  tsNotifs: number;
  bloodNotifs: number;
  diffText: string;
  tsBench: ProcessMetrics[];
  bloodBench: ProcessMetrics[];
  tsPaginated: number;
  bloodPaginated: number;
  missingEthCalls: string[];
}

function summarizeBench(runs: ProcessMetrics[]) {
  return {
    wallMs: median(runs.map((r) => r.wallMs)),
    userCpuMs: median(runs.map((r) => r.userCpuMs)),
    sysCpuMs: median(runs.map((r) => r.sysCpuMs)),
    totalCpuMs: median(runs.map((r) => r.totalCpuMs)),
    peakRssMb: median(runs.map((r) => r.peakRssMb)),
  };
}

function formatMs(val: number): string {
  return `${val.toFixed(1)}ms`;
}

function formatRatio(num: number, den: number): string {
  if (den <= 0) return "n/a";
  return `${(num / den).toFixed(2)}x`;
}

function printRowCounts(
  tsCounts: Record<string, number>,
  bloodCounts: Record<string, number>,
): void {
  const tables = [
    ...new Set([...Object.keys(tsCounts), ...Object.keys(bloodCounts)]),
  ].sort();
  console.log("  Table Row Counts (TS vs Blood):");
  for (const t of tables) {
    const a = tsCounts[t] ?? 0;
    const b = bloodCounts[t] ?? 0;
    const mark = a === b ? "OK" : "DIFF";
    console.log(`    ${mark.padEnd(4)} ${t.padEnd(45)} ts=${a} blood=${b}`);
  }
}

function printChainReport(r: ChainReport): void {
  const status = r.parityOk ? "PASS" : "FAIL";
  console.log(
    `\n=== [${status}] ${r.spec.label} (chain=${r.spec.chainId}, ${r.spec.blockSpan} blocks, ${r.spec.eventCount} events) ===`,
  );
  if (r.spec.type === "starknet") {
    console.log(
      `  Starknet paginated responses: ts=${r.tsPaginated}, blood=${r.bloodPaginated}`,
    );
  }
  console.log(`  NOTIFY events: ts=${r.tsNotifs}, blood=${r.bloodNotifs}`);
  printRowCounts(r.tsCounts, r.bloodCounts);
  if (r.missingEthCalls.length > 0) {
    console.log(`  Missing eth_calls: ${r.missingEthCalls.join(", ")}`);
  }
  if (!r.parityOk) {
    console.log(`  DIFFS:\n${r.diffText}`);
  }
  const ts = summarizeBench(r.tsBench);
  const bl = summarizeBench(r.bloodBench);
  console.log(`  Benchmark Median (${r.tsBench.length} runs each):`);
  console.log(
    `    Wall-clock: TS ${formatMs(ts.wallMs)} vs Blood ${formatMs(bl.wallMs)} (${formatRatio(ts.wallMs, bl.wallMs)} speedup)`,
  );
  console.log(
    `    CPU total:  TS ${formatMs(ts.totalCpuMs)} (u=${formatMs(ts.userCpuMs)}, s=${formatMs(ts.sysCpuMs)}) vs Blood ${formatMs(bl.totalCpuMs)} (u=${formatMs(bl.userCpuMs)}, s=${formatMs(bl.sysCpuMs)}) (${formatRatio(ts.totalCpuMs, bl.totalCpuMs)} lower)`,
  );
  console.log(
    `    Peak RSS:   TS ${ts.peakRssMb.toFixed(1)} MB vs Blood ${bl.peakRssMb.toFixed(1)} MB (${formatRatio(ts.peakRssMb, bl.peakRssMb)} lower)`,
  );
}

async function runBenchmarkPair(params: {
  pgTs: PgContainer;
  pgBlood: PgContainer;
  templateDb: string;
  spec: ChainSpec;
  bloodBin: string;
  runs: number;
}): Promise<{ tsBench: ProcessMetrics[]; bloodBench: ProcessMetrics[] }> {
  const tsBench: ProcessMetrics[] = [];
  const bloodBench: ProcessMetrics[] = [];
  for (let i = 0; i < params.runs; i++) {
    const dbName = `bench_${params.spec.id.replace(/[^a-z0-9]/g, "_")}_${i}`;
    const order: ("ts" | "blood")[] =
      i % 2 === 0 ? ["ts", "blood"] : ["blood", "ts"];
    for (const runtime of order) {
      const container = runtime === "ts" ? params.pgTs : params.pgBlood;
      const dbUrl = await container.createDatabase(dbName, params.templateDb);
      const sql = postgres(dbUrl, { max: 2, onnotice: () => {} });
      try {
        await seedPoolKeysIntoDb(
          sql,
          params.spec.chainId,
          params.spec.seedPoolKeys,
        );
        const res = await runSingleIndexing({
          cmd: commandForRuntime(runtime, params.spec.type, params.bloodBin),
          env: params.spec.env,
          dbUrl,
          sql,
          chainId: params.spec.chainId,
          targetBlock: params.spec.targetBlock,
          collectNotifs: false,
          pollMs: 15,
        });
        if (runtime === "ts") tsBench.push(res.metrics);
        else bloodBench.push(res.metrics);
      } finally {
        await sql.end({ timeout: 2 }).catch(() => {});
      }
    }
  }
  return { tsBench, bloodBench };
}

async function runChainParityAndBench(params: {
  pgTs: PgContainer;
  pgBlood: PgContainer;
  templateDb: string;
  replay: LiveReplayServer;
  spec: ChainSpec;
  bloodBin: string;
  benchRuns: number;
}): Promise<ChainReport> {
  const dbName = `parity_${params.spec.id.replace(/[^a-z0-9]/g, "_")}`;
  const tsUrl = await params.pgTs.createDatabase(dbName, params.templateDb);
  const bloodUrl = await params.pgBlood.createDatabase(
    dbName,
    params.templateDb,
  );
  const tsSql = postgres(tsUrl, { max: 4, onnotice: () => {} });
  const bloodSql = postgres(bloodUrl, { max: 4, onnotice: () => {} });

  try {
    await seedPoolKeysIntoDb(
      tsSql,
      params.spec.chainId,
      params.spec.seedPoolKeys,
    );
    await seedPoolKeysIntoDb(
      bloodSql,
      params.spec.chainId,
      params.spec.seedPoolKeys,
    );
    params.replay.resetStats();
    const tsRun = await runSingleIndexing({
      cmd: commandForRuntime("ts", params.spec.type, params.bloodBin),
      env: params.spec.env,
      dbUrl: tsUrl,
      sql: tsSql,
      chainId: params.spec.chainId,
      targetBlock: params.spec.targetBlock,
      collectNotifs: true,
      pollMs: 100,
    });
    const tsPaginated = params.replay.starknetPageStats.paginatedResponses;

    params.replay.resetStats();
    const bloodRun = await runSingleIndexing({
      cmd: commandForRuntime("blood", params.spec.type, params.bloodBin),
      env: params.spec.env,
      dbUrl: bloodUrl,
      sql: bloodSql,
      chainId: params.spec.chainId,
      targetBlock: params.spec.targetBlock,
      collectNotifs: true,
      pollMs: 100,
    });
    const bloodPaginated = params.replay.starknetPageStats.paginatedResponses;
    const missingEthCalls = [...params.replay.missingEthCalls];

    const [tsCounts, bloodCounts, dataDiff] = await Promise.all([
      collectTableRowCounts(tsSql),
      collectTableRowCounts(bloodSql),
      diffData(tsSql, bloodSql),
    ]);
    const notifDiffs = diffNotifications(tsRun.notifs, bloodRun.notifs);
    const allDiffs = [...dataDiff.diffs, ...notifDiffs];
    const parityOk = allDiffs.length === 0 && missingEthCalls.length === 0;

    const bench = await runBenchmarkPair({
      pgTs: params.pgTs,
      pgBlood: params.pgBlood,
      templateDb: params.templateDb,
      spec: params.spec,
      bloodBin: params.bloodBin,
      runs: params.benchRuns,
    });

    return {
      spec: params.spec,
      parityOk,
      tsCounts,
      bloodCounts,
      tsNotifs: tsRun.notifs.length,
      bloodNotifs: bloodRun.notifs.length,
      diffText: formatDiffs(allDiffs, 40),
      tsBench: bench.tsBench,
      bloodBench: bench.bloodBench,
      tsPaginated,
      bloodPaginated,
      missingEthCalls,
    };
  } finally {
    await tsSql.end({ timeout: 2 }).catch(() => {});
    await bloodSql.end({ timeout: 2 }).catch(() => {});
  }
}

function buildSelectedSpecs(
  args: CliArgs,
  replay: LiveReplayServer,
  baseUrl: string,
): ChainSpec[] {
  const specs: ChainSpec[] = [];
  if (args.chains.has("eth")) {
    const f = loadJson<LiveEvmFixture>("eth-mainnet.json");
    replay.registerEvm("/live/eth", f);
    specs.push(buildEvmSpec(f, `${baseUrl}/live/eth`));
  }
  if (args.chains.has("arb")) {
    const f = loadJson<LiveEvmFixture>("arb-mainnet.json");
    replay.registerEvm("/live/arb", f);
    specs.push(buildEvmSpec(f, `${baseUrl}/live/arb`));
  }
  if (args.chains.has("starknet")) {
    const f = loadJson<LiveStarknetFixture>("starknet-mainnet.json");
    replay.registerStarknet("/live/starknet", f);
    specs.push(buildStarknetSpec(f, `${baseUrl}/live/starknet`));
  }
  return specs;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const replay = new LiveReplayServer();
  const baseUrl = replay.start();
  const specs = buildSelectedSpecs(args, replay, baseUrl);
  const stamp = Date.now();
  const pgTs = await startPgContainer({
    name: `ekubo-parity-pg-live-ts-${stamp}`,
  });
  const pgBlood = await startPgContainer({
    name: `ekubo-parity-pg-live-blood-${stamp}`,
  });
  const templateDb = "live_parity_template";

  try {
    await migrateAndVerifySchema(pgTs, pgBlood, args.bloodBin, templateDb);
    const reports: ChainReport[] = [];
    for (const spec of specs) {
      const report = await runChainParityAndBench({
        pgTs,
        pgBlood,
        templateDb,
        replay,
        spec,
        bloodBin: args.bloodBin,
        benchRuns: args.benchRuns,
      });
      printChainReport(report);
      reports.push(report);
    }

    const failed = reports.filter((r) => !r.parityOk);
    if (failed.length > 0) {
      console.error(
        `\nLIVE CHAIN PARITY FAILED on: ${failed.map((r) => r.spec.label).join(", ")}`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `\nALL ${reports.length} LIVE MAINNET CHAINS PASSED PARITY WITH 0 DIFFS!`,
      );
    }
  } finally {
    replay.stop();
    if (!args.keepContainers) {
      await Promise.all([pgTs.stop(), pgBlood.stop()]);
    }
  }
}

await main();
