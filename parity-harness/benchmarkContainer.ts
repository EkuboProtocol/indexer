/**
 * 1-vCPU / 512 MB Container Benchmark (`docker run --cpus=1.0 --memory=512m`)
 *
 * Runs the production `FROM scratch` PGO image (`ekubo-indexer:pgo`) supervising
 * ALL 15 production chains (`starknet-mainnet` + 14 EVM mainnet chains) AND
 * `token-price-sync` concurrently inside a single 1-vCPU / 512 MB container
 * against PostgreSQL 18, measuring:
 * - Active multi-chain indexing throughput (blocks/sec across 15 chains)
 * - Active CPU %, RSS MB (`memory.current` & `memory.peak`), and image size
 * - Idle CPU % after catching up to head (must be < 0.2%)
 * - Linux CFS throttling (`cpu.stat` `nr_throttled` / `throttled_usec`)
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import {
  numberToHex,
  encodeAbiParameters,
  keccak256,
  toBytes,
  type Hex,
} from "viem";
import { startPgContainer } from "./pgContainer";
import {
  buildChainlinkMulticallResponse,
  FIXED_CG_UPDATED_AT,
  PRICE_SYNC_USDC,
  PRICE_SYNC_WBTC,
  PRICE_SYNC_WETH,
  seedPriceSyncDb,
} from "./fixtures/priceSyncAndMonitorE";

const ROOT = resolve(import.meta.dir, "..");
const IMAGE = process.argv[2] ?? "ekubo-indexer:pgo";
const BLOCKS_PER_CHAIN = 40; // 15 chains * 40 blocks = 600 blocks indexed concurrently

interface ChainBenchSpec {
  name: string;
  type: "evm" | "starknet";
  network: string;
  chainId: bigint;
  startCursor: number;
  coreAddress: string;
}

function parseDotenv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function load15ProductionChains(): ChainBenchSpec[] {
  const baseEvm = parseDotenv(resolve(ROOT, ".env.evm"));
  const evmList: { name: string; network: string }[] = [
    { name: "eth-mainnet", network: "mainnet" },
    { name: "base-mainnet", network: "base-mainnet" },
    { name: "rhc-mainnet", network: "rhc-mainnet" },
    { name: "arb-mainnet", network: "arb-mainnet" },
    { name: "opt-mainnet", network: "opt-mainnet" },
    { name: "bsc-mainnet", network: "bsc-mainnet" },
    { name: "gnosis-mainnet", network: "gnosis-mainnet" },
    { name: "unichain-mainnet", network: "unichain-mainnet" },
    { name: "polygon-mainnet", network: "polygon-mainnet" },
    { name: "monad-mainnet", network: "monad" },
    { name: "worldchain-mainnet", network: "worldchain-mainnet" },
    { name: "megaeth-mainnet", network: "megaeth" },
    { name: "ink-mainnet", network: "ink-mainnet" },
    { name: "elysium-mainnet", network: "elysium-mainnet" },
  ];

  const out: ChainBenchSpec[] = [];
  const snEnv = parseDotenv(resolve(ROOT, ".env.starknet.mainnet"));
  out.push({
    name: "starknet-mainnet",
    type: "starknet",
    network: "mainnet",
    chainId: BigInt(snEnv.CHAIN_ID),
    startCursor: Number(snEnv.STARTING_CURSOR_BLOCK_NUMBER),
    coreAddress: snEnv.CORE_ADDRESS,
  });

  for (const item of evmList) {
    const netEnv = {
      ...baseEvm,
      ...parseDotenv(resolve(ROOT, `.env.evm.${item.network}`)),
    };
    out.push({
      name: item.name,
      type: "evm",
      network: item.network,
      chainId: BigInt(netEnv.CHAIN_ID),
      startCursor: Number(netEnv.STARTING_CURSOR_BLOCK_NUMBER),
      coreAddress: netEnv.CORE_V3_ADDRESS ?? netEnv.CORE_ADDRESS,
    });
  }
  return out;
}

const TOPIC_POOL_INIT_V3 = keccak256(
  toBytes("PoolInitialized(bytes32,(address,address,bytes32),int32,uint96)"),
);

function buildEvmPoolInitLog(coreAddress: string, blockNum: number) {
  const poolId = numberToHex(BigInt(blockNum), { size: 32 });
  const cfg = numberToHex(60n, { size: 32 }); // tick_spacing=60 concentrated
  const data = encodeAbiParameters(
    [
      { type: "bytes32" },
      {
        type: "tuple",
        components: [
          { type: "address" },
          { type: "address" },
          { type: "bytes32" },
        ],
      },
      { type: "int32" },
      { type: "uint96" },
    ],
    [
      poolId,
      [
        "0x0000000000000000000000000000000000000100",
        "0x0000000000000000000000000000000000000200",
        cfg,
      ],
      0,
      1n << 48n,
    ],
  );
  return {
    address: coreAddress,
    topics: [TOPIC_POOL_INIT_V3],
    data,
    blockNumber: numberToHex(blockNum),
    blockHash: numberToHex(BigInt(blockNum) + 0x1000000n, { size: 32 }),
    blockTimestamp: numberToHex(1_760_000_000 + blockNum),
    transactionHash: numberToHex(BigInt(blockNum) + 0x9000000n, { size: 32 }),
    transactionIndex: "0x0",
    logIndex: "0x0",
    removed: false,
  };
}

function parseCpuStat(cpuPart: string): Record<string, number> {
  const map: Record<string, number> = {};
  for (const line of cpuPart.split("\n")) {
    const [k, v] = line.trim().split(/\s+/);
    if (k && v) map[k] = Number(v);
  }
  return map;
}

function parseCgroupBytes(raw: string): number {
  return Number(raw) || 0;
}

async function readCgroupStats(containerName: string): Promise<{
  usageUsec: number;
  nrThrottled: number;
  throttledUsec: number;
  rssBytes: number;
  peakBytes: number;
}> {
  const proc = Bun.spawn(
    [
      "docker",
      "exec",
      containerName,
      "/bin/sh",
      "-c",
      "cat /sys/fs/cgroup/cpu.stat; echo '---'; cat /sys/fs/cgroup/memory.current; echo '---'; cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo 0",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const txt = await new Response(proc.stdout).text();
  await proc.exited;
  const [cpuPart = "", curPart = "0", peakPart = "0"] = txt
    .split("---")
    .map((s) => s.trim());
  const map = parseCpuStat(cpuPart);
  return {
    usageUsec: map.usage_usec ?? 0,
    nrThrottled: map.nr_throttled ?? 0,
    throttledUsec: map.throttled_usec ?? 0,
    rssBytes: parseCgroupBytes(curPart),
    peakBytes: parseCgroupBytes(peakPart),
  };
}

interface BenchRpcMsg {
  id: number;
  method: string;
  params?: unknown[];
}

function parseStarknetBenchBlockNum(bid: unknown, headNum: number): number {
  if (bid === "latest" || bid === "l1_accepted") return headNum;
  return Number((bid as { block_number?: number })?.block_number ?? headNum);
}

function buildStarknetBenchEvents(
  spec: ChainBenchSpec,
  filter: {
    from_block?: { block_number?: number };
    to_block?: { block_number?: number };
  },
  headNum: number,
) {
  const lo = Math.max(
    spec.startCursor + 1,
    filter.from_block?.block_number ?? spec.startCursor + 1,
  );
  const hi = Math.min(headNum, filter.to_block?.block_number ?? headNum);
  const events = [];
  for (let b = lo; b <= hi; b++) {
    events.push({
      from_address: spec.coreAddress,
      keys: [
        "0x291697c8230383d5c3cc8dc39443356a7da6b0735605fb0ee0f7bfbb7b824a",
      ],
      data: ["0x1", "0x2", "0x64"],
      block_number: b,
      block_hash: `0x${(BigInt(b) + 0x1000000n).toString(16)}`,
      transaction_hash: `0x${(BigInt(b) + 0x9000000n).toString(16)}`,
      transaction_index: 0,
      event_index: 0,
    });
  }
  return events;
}

function handleStarknetBenchRpc(
  spec: ChainBenchSpec,
  payload: unknown,
  headNum: number,
): Response {
  const msg = payload as BenchRpcMsg;
  if (msg.method === "starknet_chainId") {
    return Response.json({
      jsonrpc: "2.0",
      id: msg.id,
      result: `0x${spec.chainId.toString(16)}`,
    });
  }
  if (msg.method === "starknet_getBlockWithTxHashes") {
    const n = parseStarknetBenchBlockNum(msg.params?.[0], headNum);
    return Response.json({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        block_number: n,
        block_hash: `0x${(BigInt(n) + 0x1000000n).toString(16)}`,
        parent_hash: `0x${(BigInt(n - 1) + 0x1000000n).toString(16)}`,
        timestamp: 1_760_000_000 + n,
        l2_gas_price: { price_in_fri: "0x3b9aca00" },
      },
    });
  }
  if (msg.method === "starknet_getEvents") {
    const f = (msg.params?.[0] ?? {}) as {
      from_block?: { block_number?: number };
      to_block?: { block_number?: number };
    };
    return Response.json({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        events: buildStarknetBenchEvents(spec, f, headNum),
        continuation_token: null,
      },
    });
  }
  return Response.json({ jsonrpc: "2.0", id: msg.id, result: "0x1" });
}

function parseEvmBenchBlockNum(tag: unknown, headNum: number): number {
  if (tag === "latest" || tag === "finalized") return headNum;
  if (typeof tag === "string" && tag.startsWith("0x")) {
    return Number(BigInt(tag));
  }
  return headNum;
}

function normalizeBenchAddressList(address?: string | string[]): string[] {
  if (!address) return [];
  return Array.isArray(address) ? address : [address];
}

function buildEvmBenchLogs(
  spec: ChainBenchSpec,
  filter: {
    fromBlock?: string;
    toBlock?: string;
    address?: string | string[];
  },
  headNum: number,
) {
  const wanted = new Set(
    normalizeBenchAddressList(filter.address).map((a) => a.toLowerCase()),
  );
  if (wanted.size > 0 && !wanted.has(spec.coreAddress.toLowerCase())) {
    return [];
  }
  const lo = Math.max(
    spec.startCursor + 1,
    filter.fromBlock ? Number(BigInt(filter.fromBlock)) : spec.startCursor + 1,
  );
  const hi = Math.min(
    headNum,
    filter.toBlock ? Number(BigInt(filter.toBlock)) : headNum,
  );
  const logs = [];
  for (let b = lo; b <= hi; b++) {
    logs.push(buildEvmPoolInitLog(spec.coreAddress, b));
  }
  return logs;
}

function handleEvmBenchEthCallResult(msg: BenchRpcMsg): string {
  const call = (msg.params?.[0] ?? {}) as { data?: Hex };
  if (call.data && call.data.toLowerCase().startsWith("0x82ad56cb")) {
    return buildChainlinkMulticallResponse(call.data);
  }
  return "0x" + "00".repeat(64);
}

function handleOneEvmBenchRpc(
  spec: ChainBenchSpec,
  headNum: number,
  msg: BenchRpcMsg,
) {
  switch (msg.method) {
    case "eth_chainId":
      return { jsonrpc: "2.0", id: msg.id, result: numberToHex(spec.chainId) };
    case "eth_getBlockByNumber": {
      const n = parseEvmBenchBlockNum(msg.params?.[0], headNum);
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          number: numberToHex(n),
          hash: numberToHex(BigInt(n) + 0x1000000n, { size: 32 }),
          parentHash: numberToHex(BigInt(n - 1) + 0x1000000n, { size: 32 }),
          timestamp: numberToHex(1_760_000_000 + n),
          baseFeePerGas: "0x3b9aca00",
        },
      };
    }
    case "eth_getLogs": {
      const f = (msg.params?.[0] ?? {}) as {
        fromBlock?: string;
        toBlock?: string;
        address?: string | string[];
      };
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: buildEvmBenchLogs(spec, f, headNum),
      };
    }
    case "eth_getCode":
      return { jsonrpc: "2.0", id: msg.id, result: "0x6000" };
    case "eth_call":
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: handleEvmBenchEthCallResult(msg),
      };
    default:
      return { jsonrpc: "2.0", id: msg.id, result: "0x" + "00".repeat(64) };
  }
}

function handleEvmBenchRpc(
  spec: ChainBenchSpec,
  payload: unknown,
  headNum: number,
): Response {
  if (Array.isArray(payload)) {
    return Response.json(
      payload.map((msg) =>
        handleOneEvmBenchRpc(spec, headNum, msg as BenchRpcMsg),
      ),
    );
  }
  return Response.json(
    handleOneEvmBenchRpc(spec, headNum, payload as BenchRpcMsg),
  );
}

const PRICE_SYNC_STATIC_ROUTES: Record<string, () => unknown> = {
  "/price-sync/chainlink-catalog": () => [],
  "/price-sync/coingecko/simple/price": () => ({
    ethereum: { usd: 2050.0 },
    binancecoin: { usd: 600.0 },
    xdai: { usd: 1.0 },
    "polygon-ecosystem-token": { usd: 0.5 },
    monad: { usd: 1.2 },
    hyperliquid: { usd: 20.0 },
  }),
  "/price-sync/coingecko/key": () => ({
    plan: "Analyst",
    monthly_call_credit: 500_000,
    current_total_monthly_calls: 50_000,
    current_remaining_monthly_calls: 450_000,
  }),
  "/report": () => ({ ok: true }),
};

const PRICE_SYNC_PREFIX_ROUTES: [string, () => unknown][] = [
  [
    "/price-sync/quoter/",
    () => ({
      total_calculated: (-10_000_000_000n).toString(),
      price_impact: 0.001,
    }),
  ],
  [
    "/price-sync/coingecko/simple/token_price/",
    () => ({
      [PRICE_SYNC_USDC.toLowerCase()]: {
        usd: 1.0,
        last_updated_at: FIXED_CG_UPDATED_AT,
      },
      [PRICE_SYNC_WETH.toLowerCase()]: {
        usd: 2050.0,
        last_updated_at: FIXED_CG_UPDATED_AT,
      },
      [PRICE_SYNC_WBTC.toLowerCase()]: {
        usd: 95000.0,
        last_updated_at: FIXED_CG_UPDATED_AT,
      },
    }),
  ],
  [
    "/price-sync/sushiswap/",
    () => ({
      "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": 2050.0,
      [PRICE_SYNC_USDC.toLowerCase()]: 1.0,
    }),
  ],
];

async function handlePriceSyncBenchRoute(
  path: string,
  req: Request,
): Promise<Response | null> {
  const exact = PRICE_SYNC_STATIC_ROUTES[path];
  if (exact) return Response.json(exact());

  if (path === "/price-sync/chainlink-rpc" && req.method === "POST") {
    const msg = (await req.json()) as {
      id: number;
      method: string;
      params?: { data?: Hex }[];
    };
    const data = msg.method === "eth_call" ? msg.params?.[0]?.data : undefined;
    return Response.json({
      jsonrpc: "2.0",
      id: msg.id,
      result: data ? buildChainlinkMulticallResponse(data) : "0x1",
    });
  }
  const matched = PRICE_SYNC_PREFIX_ROUTES.find(([prefix]) =>
    path.startsWith(prefix),
  );
  return matched ? Response.json(matched[1]()) : null;
}

async function main() {
  const chains = load15ProductionChains();
  const byName = new Map(chains.map((c) => [c.name, c]));

  // Start high-speed local replay server for all 15 chains + price-sync
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;

      if (path.startsWith("/rpc/")) {
        const spec = byName.get(path.slice("/rpc/".length));
        if (!spec) return new Response("not found", { status: 404 });
        const headNum = spec.startCursor + BLOCKS_PER_CHAIN;
        const payload = await req.json();
        return spec.type === "starknet"
          ? handleStarknetBenchRpc(spec, payload, headNum)
          : handleEvmBenchRpc(spec, payload, headNum);
      }

      return (
        (await handlePriceSyncBenchRoute(path, req)) ??
        new Response("not found", { status: 404 })
      );
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const pg = await startPgContainer({ name: `ekubo-bench-pg-${process.pid}` });
  const containerName = `ekubo-bench-indexer-${process.pid}`;

  try {
    const dbUrl = await pg.createDatabase("ekubo_bench");
    // Run migrations using the scratch container itself!
    const mig = Bun.spawn(
      [
        "docker",
        "run",
        "--rm",
        "--network=host",
        "-e",
        "NODE_ENV=development",
        "-e",
        `PG_CONNECTION_STRING=${dbUrl}`,
        IMAGE,
        "ekubo-indexer",
        "migrate",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const migCode = await mig.exited;
    if (migCode !== 0) {
      throw new Error(
        `Container migrate failed (${migCode}): ${await new Response(mig.stderr).text()}`,
      );
    }

    const sql = postgres(dbUrl, { max: 4, onnotice: () => {} });
    await seedPriceSyncDb(sql);

    const chainsConfig = JSON.stringify(
      chains.map((c) => ({
        name: c.name,
        type: c.type,
        network: c.network,
        rpcUrl: `${baseUrl}/rpc/${c.name}`,
        envs: {
          LIMIT_ORDERS_DEPLOY_BLOCK: String(c.startCursor + 1),
        },
      })),
    );

    const imgInspect = Bun.spawn(
      ["docker", "image", "inspect", IMAGE, "--format", "{{.Size}}"],
      {
        stdout: "pipe",
      },
    );
    const imgSizeBytes = Number(
      (await new Response(imgInspect.stdout).text()).trim(),
    );
    await imgInspect.exited;

    console.log(
      `Starting 1-vCPU / 512MB container (${IMAGE}, ${(imgSizeBytes / (1024 * 1024)).toFixed(1)} MB) supervising 15 isolated chain OS processes...`,
    );
    const tStart = performance.now();
    const runProc = Bun.spawn(
      [
        "docker",
        "run",
        "-d",
        "--name",
        containerName,
        "--network=host",
        "--cpus=1.0",
        "--memory=512m",
        "-e",
        "NODE_ENV=development",
        "-e",
        "CHILD_BLOOD_THREADS=2",
        "-e",
        "CHILD_MALLOC_ARENA_MAX=1",
        "-e",
        "SUPERVISOR_SPAWN_STAGGER_MS=20",
        "-e",
        `PG_CONNECTION_STRING=${dbUrl}`,
        "-e",
        `INDEXER_CHAINS_CONFIG=${chainsConfig}`,
        "-e",
        "POLL_INTERVAL_MS=2000",
        "-e",
        "QUIET_POLLS_BEFORE_BACKOFF=1",
        "-e",
        "MAX_POLL_INTERVAL_MS=30000",
        IMAGE,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if ((await runProc.exited) !== 0) {
      throw new Error(
        `docker run failed: ${await new Response(runProc.stderr).text()}`,
      );
    }

    // Wait for all 15 chain child OS processes to index all BLOCKS_PER_CHAIN blocks
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const cursors = await sql<
        { chain_id: string; head_block_number: string | null }[]
      >`
        SELECT chain_id::text, head_block_number::text FROM indexer_cursor
      `;
      const byCid = new Map(
        cursors.map((r) => [r.chain_id, Number(r.head_block_number ?? 0)]),
      );
      const allCaughtUp =
        cursors.length === 15 &&
        chains.every(
          (c) =>
            (byCid.get(c.chainId.toString()) ?? 0) >=
            c.startCursor + BLOCKS_PER_CHAIN,
        );
      if (allCaughtUp) break;
      await Bun.sleep(100);
    }

    const activeElapsedSec = (performance.now() - tStart) / 1000;
    const topProc = Bun.spawn(
      ["docker", "top", containerName, "-eo", "pid,comm"],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const topTxt = await new Response(topProc.stdout).text();
    await topProc.exited;
    const osProcessCount = topTxt
      .split("\n")
      .slice(1)
      .filter((line) => line.trim().length > 0).length;
    const [{ total_blocks }] = await sql<{ total_blocks: string }[]>`
      SELECT count(*)::text AS total_blocks FROM blocks
    `;
    const [{ total_cursors }] = await sql<{ total_cursors: string }[]>`
      SELECT count(*)::text AS total_cursors FROM indexer_cursor
    `;
    const afterCatchup = await readCgroupStats(containerName);
    const activeCpuPct =
      (afterCatchup.usageUsec / 1e6 / activeElapsedSec) * 100;

    // Settle for 4s (past initial 2s/4s backoff polls), then measure idle CPU & CFS throttling over a 5.0s quiet window!
    await Bun.sleep(4_000);
    const idle0 = await readCgroupStats(containerName);
    const tIdle0 = performance.now();
    await Bun.sleep(5_000);
    const idle1 = await readCgroupStats(containerName);
    const idleWindowSec = (performance.now() - tIdle0) / 1000;
    const idleCpuPct =
      ((idle1.usageUsec - idle0.usageUsec) / 1e6 / idleWindowSec) * 100;
    const idleThrottledDelta = idle1.nrThrottled - idle0.nrThrottled;

    const rssMb = idle1.rssBytes / (1024 * 1024);
    const peakMb =
      Math.max(idle1.peakBytes, afterCatchup.peakBytes, idle1.rssBytes) /
      (1024 * 1024);
    const blocksPerSec = Number(total_blocks) / activeElapsedSec;

    console.log("\n=== 1-vCPU / 512MB Scratch PGO Container Benchmark ===");
    console.log(
      `Image size:              ${(imgSizeBytes / (1024 * 1024)).toFixed(2)} MB`,
    );
    console.log(
      `OS processes (sup + 15): ${osProcessCount} (${total_cursors}/15 chains caught up)`,
    );
    console.log(
      `Blocks indexed:          ${total_blocks} blocks in ${activeElapsedSec.toFixed(2)}s (${blocksPerSec.toFixed(1)} blocks/sec)`,
    );
    console.log(
      `Active catch-up CPU:     ${activeCpuPct.toFixed(2)}% of 1.0 vCPU`,
    );
    console.log(
      `Steady-state idle CPU:   ${idleCpuPct.toFixed(3)}% of 1.0 vCPU`,
    );
    console.log(
      `Memory (current / peak): ${rssMb.toFixed(2)} MB / ${peakMb.toFixed(2)} MB (limit 512 MB)`,
    );
    console.log(
      `CFS nr_throttled (total / idle): ${idle1.nrThrottled} / ${idleThrottledDelta} (throttled_usec=${idle1.throttledUsec})`,
    );

    await sql.end({ timeout: 2 });

    if (
      Number(total_cursors) !== 15 ||
      Number(total_blocks) < 15 * BLOCKS_PER_CHAIN
    ) {
      const logsProc = Bun.spawn(["docker", "logs", containerName], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = await new Response(logsProc.stdout).text();
      const err = await new Response(logsProc.stderr).text();
      await logsProc.exited;
      throw new Error(
        `Expected 15 chains and >=${15 * BLOCKS_PER_CHAIN} blocks, got ${total_cursors} chains, ${total_blocks} blocks\nstdout:\n${out.slice(-2000)}\nstderr:\n${err.slice(-2000)}`,
      );
    }
    if (osProcessCount !== 16) {
      throw new Error(
        `Expected 16 OS processes (1 supervisor + 15 chain workers), got ${osProcessCount}:\n${topTxt}`,
      );
    }
    if (peakMb >= 256) {
      throw new Error(
        `Expected 16-process memory < 256 MB (50% of 512 MB), got peak ${peakMb.toFixed(2)} MB`,
      );
    }
  } finally {
    await Bun.spawn(["docker", "rm", "-f", containerName], {
      stdout: "ignore",
      stderr: "ignore",
    }).exited;
    await server.stop(true);
    await pg.stop();
  }
}

void main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
