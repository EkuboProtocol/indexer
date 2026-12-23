import { describe, expect, it } from "bun:test";
import { CANARY_EXPECTED, EXPECTED } from "../infra/indexer-monitor/src/chains";
import {
  blockTimeOf,
  classify,
  sweep,
} from "../infra/indexer-monitor/src/endpoints";
import {
  ENDPOINT_MAX_AGE_MS,
  GAP_MAX_AGE_MS,
  HEAD_MAX_AGE_MS,
  QUOTA_MAX_AGE_MS,
  apply,
  applySweep,
  emptyState,
  monitor,
  observations,
  parseReport,
  sameDigest,
  summary,
  type Expected,
  type ProbeResult,
  type State,
  type Sweep,
} from "../infra/indexer-monitor/src/status";
import { reportBody } from "../src/price-sync/quotaReport";
import { parseGapChains, type Result } from "../scripts/eventGapAudit";
import { blockTimeOf as workstationBlockTimeOf } from "../scripts/publicEndpointRules";
import { evaluate, parseChains, type CursorRow } from "../scripts/headLagRules";
import {
  delayUntilNext,
  gapReport,
  headLagReport,
} from "../scripts/productionMonitorRules";

const expected: Expected = {
  headChains: ["eth", "base"],
  gapChains: ["mainnet", "starknet/mainnet"],
  endpointChains: [],
};
const minute = 60_000;
const t0 = Date.UTC(2026, 10, 19, 12);

function feed(reports: [number, unknown][], start: State = emptyState()) {
  return reports.reduce((state, [at, body]) => {
    const report = parseReport(body, at);
    if (!report) throw new Error(`rejected ${JSON.stringify(body)}`);
    return apply(state, report);
  }, start);
}

const headOk = (lagging: string[] = []) => ({
  kind: "head-lag",
  ok: true,
  chains: ["eth", "base"],
  lagging,
});
const headFailed = { kind: "head-lag", ok: false, error: "read_failed" };
const gaps = (outcome: string, other = "ok") => ({
  kind: "event-gaps",
  chains: [
    { chain: "mainnet", outcome },
    { chain: "starknet/mainnet", outcome: other },
  ],
});

describe("receiver", () => {
  it("is healthy on current, clean telemetry", () => {
    const state = feed([
      [t0, headOk()],
      [t0, gaps("ok")],
    ]);
    expect(observations(state, expected)).toEqual({
      status: 200,
      body: "indexer-no-observed-fault",
    });
    expect(monitor(state, expected, t0 + minute)).toEqual({
      status: 200,
      body: "indexer-monitor-current",
    });
  });

  it("opens one lag episode that only a definitive check clears", () => {
    let state = feed([
      [t0, headOk(["base"])],
      [t0, gaps("ok")],
    ]);
    expect(observations(state, expected).body).toBe(
      "indexer-observed-fault head-lag=base",
    );
    // A failed read neither opens nor clears it.
    state = feed([[t0 + minute, headFailed]], state);
    expect(observations(state, expected).status).toBe(503);
    expect(monitor(state, expected, t0 + 2 * minute).status).toBe(200);
    state = feed([[t0 + 2 * minute, headOk()]], state);
    expect(observations(state, expected).status).toBe(200);
  });

  it("tells a failing database read from silence", () => {
    let state = feed([
      [t0, headOk()],
      [t0, gaps("ok")],
    ]);
    state = feed([[t0 + 4 * minute, headFailed]], state);
    const later = t0 + HEAD_MAX_AGE_MS + minute;
    expect(monitor(state, expected, later).body).toBe(
      "indexer-monitor-unavailable head-lag=read-failing",
    );
    expect(
      monitor(state, expected, t0 + 4 * minute + HEAD_MAX_AGE_MS).body,
    ).toBe("indexer-monitor-unavailable head-lag=no-report");
    // Killed before ever reporting.
    expect(monitor(emptyState(), expected, t0).body).toContain(
      "head-lag=no-report",
    );
  });

  it("reports an event gap until the chain is audited clean", () => {
    let state = feed([
      [t0, headOk()],
      [t0, gaps("gap")],
    ]);
    expect(observations(state, expected).body).toBe(
      "indexer-observed-fault event-gap=mainnet",
    );
    state = feed([[t0 + 30 * minute, gaps("check_failed")]], state);
    expect(observations(state, expected).status).toBe(503);
    state = feed([[t0 + 60 * minute, gaps("ok")]], state);
    expect(observations(state, expected).status).toBe(200);
  });

  it("flags repeated gap-check failures and missing chains as telemetry, not gaps", () => {
    let state = feed([[t0, gaps("ok")]]);
    state = feed(
      [
        [t0 + 30 * minute, gaps("check_failed")],
        [t0 + 60 * minute, gaps("check_failed")],
      ],
      state,
    );
    const now = t0 + GAP_MAX_AGE_MS + minute;
    state = feed([[now, headOk()]], state);
    expect(observations(state, expected).status).toBe(200);
    expect(monitor(state, expected, now).body).toBe(
      "indexer-monitor-unavailable event-gap=check-failing:mainnet",
    );
    const partial = feed([
      [t0, headOk()],
      [
        t0,
        { kind: "event-gaps", chains: [{ chain: "mainnet", outcome: "ok" }] },
      ],
    ]);
    expect(monitor(partial, expected, t0).body).toBe(
      "indexer-monitor-unavailable event-gap=no-report:starknet/mainnet",
    );
  });

  it("keeps each chain's verdict when chains are reported one at a time", () => {
    const one = (chain: string, outcome: string) => ({
      kind: "event-gaps",
      chains: [{ chain, outcome }],
    });
    let state = feed([
      [t0, headOk()],
      [t0, one("mainnet", "ok")],
      [t0 + minute, one("starknet/mainnet", "ok")],
    ]);
    expect(monitor(state, expected, t0 + 2 * minute).status).toBe(200);
    // A slow, failing cycle: each failure arrives as it happens, so the
    // receiver says the check is failing rather than that it went silent.
    const now = t0 + GAP_MAX_AGE_MS + 2 * minute;
    state = feed(
      [
        [t0 + 20 * minute, one("mainnet", "check_failed")],
        [t0 + 40 * minute, one("starknet/mainnet", "check_failed")],
        [now, headOk()],
      ],
      state,
    );
    expect(monitor(state, expected, now).body).toBe(
      "indexer-monitor-unavailable event-gap=check-failing:mainnet,starknet/mainnet",
    );
    expect(observations(state, expected).status).toBe(200);
  });

  it("flags a head-lag report that leaves out an expected chain", () => {
    const state = feed([
      [t0, { kind: "head-lag", ok: true, chains: ["eth"], lagging: [] }],
      [t0, gaps("ok")],
    ]);
    expect(monitor(state, expected, t0).body).toBe(
      "indexer-monitor-unavailable head-lag=unconfigured:base",
    );
  });

  it("refuses malformed reports", () => {
    for (const body of [
      null,
      "x",
      { kind: "head-lag", ok: true, chains: ["eth"], lagging: ["base"] },
      { kind: "head-lag", ok: true, chains: ["ETH OR 1=1"], lagging: [] },
      { kind: "head-lag", ok: false, error: "anything" },
      { kind: "event-gaps", chains: [{ chain: "mainnet", outcome: "fine" }] },
      {
        kind: "event-gaps",
        chains: Array.from({ length: 65 }, () => ({
          chain: "a",
          outcome: "ok",
        })),
      },
      { kind: "other" },
    ])
      expect(parseReport(body, t0)).toBeNull();
  });

  it("expects all 15 production chains, as the app spec configures them", async () => {
    type Spec = {
      workers: {
        name: string;
        envs?: { key: string; value?: string }[];
      }[];
    };
    const spec = Bun.YAML.parse(
      await Bun.file(`${import.meta.dir}/../.do/app.yaml`).text(),
    ) as Spec;
    const monitorWorker = spec.workers.find(
      (w) => w.name === "indexer-monitor",
    );
    const headLagChains = monitorWorker?.envs?.find(
      (e) => e.key === "HEAD_LAG_CHAINS",
    )?.value;
    const configured = [...parseChains(headLagChains ?? "").values()];
    expect(configured.map((c) => c.name).sort()).toEqual(
      [...EXPECTED.headChains].sort(),
    );
    expect(configured.every((c) => c.thresholdSeconds === undefined)).toBe(
      true,
    );
    expect(spec.workers.map((w) => w.name)).toEqual([
      "indexer",
      "indexer-monitor",
      "token-price-sync",
    ]);
    const chainsConfigRaw = spec.workers
      .find((w) => w.name === "indexer")
      ?.envs?.find((e) => e.key === "INDEXER_CHAINS_CONFIG")?.value;
    const configuredChains = JSON.parse(chainsConfigRaw ?? "[]") as {
      name: string;
    }[];
    const indexers = configuredChains.filter((c) =>
      c.name.endsWith("-mainnet"),
    );
    expect(indexers).toHaveLength(15);
    expect(EXPECTED.headChains).toHaveLength(15);
    expect(new Set(EXPECTED.gapChains).size).toBe(15);
    expect(EXPECTED.gapChains).toContain("starknet/mainnet");
  });

  it("compares digests in full", () => {
    expect(sameDigest(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(
      true,
    );
    expect(sameDigest(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(
      false,
    );
    expect(sameDigest(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });
});

describe("production monitor reports", () => {
  const config = {
    chains: parseChains("1=eth,8453=base"),
    defaultThresholdSeconds: 300,
    sustainChecks: 2,
    realertMs: Infinity,
  };
  const rows = (baseLag: number): CursorRow[] => [
    {
      chainId: "1",
      headBlockNumber: "1",
      lagSeconds: 12,
      updatedSecondsAgo: 1,
    },
    {
      chainId: "8453",
      headBlockNumber: "1",
      lagSeconds: baseLag,
      updatedSecondsAgo: 1,
    },
  ];

  it("reports lag only after two consecutive observations over 300 s", () => {
    let state = {};
    const reports = [400, 400, 400, 20].map((lag, i) => {
      const result = evaluate(
        rows(lag),
        config,
        state,
        new Date(t0 + i * minute),
      );
      state = result.next;
      return headLagReport(result.results, config.sustainChecks);
    });
    expect(reports.map((r) => (r.ok ? r.lagging : null))).toEqual([
      [],
      ["base"],
      ["base"],
      [],
    ]);
    // The receiver accepts what the monitor sends.
    expect(parseReport(reports[1], t0)).not.toBeNull();
  });

  it("counts a configured chain with no cursor row as lagging", () => {
    let state = {};
    let report;
    for (let i = 0; i < 2; i++) {
      const result = evaluate(
        rows(1).slice(0, 1),
        config,
        state,
        new Date(t0 + i * minute),
      );
      state = result.next;
      report = headLagReport(result.results, 2);
    }
    expect(report).toEqual({
      kind: "head-lag",
      ok: true,
      chains: ["eth", "base"],
      lagging: ["base"],
    });
  });

  it("maps audit results to verdicts without leaking detail", () => {
    const summary = {
      kind: "summary" as const,
      chainId: "1",
      from: 1,
      to: 2,
      missing: 0,
      hash: 0,
      missingEvents: 0,
    };
    const results: Result[] = [
      { network: "mainnet", ok: true, summary },
      {
        network: "base-mainnet",
        ok: false,
        gap: true,
        summary: { ...summary, missing: 1 },
        findings: [{ block: 2 }],
      },
      {
        network: "starknet/mainnet",
        ok: false,
        gap: false,
        error: "https://key@rpc timeout",
      },
    ];
    const report = gapReport(results);
    expect(report).toEqual({
      kind: "event-gaps",
      chains: [
        { chain: "mainnet", outcome: "ok" },
        { chain: "base-mainnet", outcome: "gap" },
        { chain: "starknet/mainnet", outcome: "check_failed" },
      ],
    });
    expect(JSON.stringify(report)).not.toContain("key");
    expect(parseReport(report, t0)).not.toBeNull();
  });

  it("parses the gap chain list as the workstation monitor did", () => {
    expect(
      parseGapChains("mainnet=https://a,starknet/mainnet=https://b|5000"),
    ).toEqual([
      {
        label: "mainnet",
        network: "mainnet",
        networkType: "evm",
        rpcUrl: "https://a",
        maxRange: undefined,
      },
      {
        label: "starknet/mainnet",
        network: "mainnet",
        networkType: "starknet",
        rpcUrl: "https://b",
        maxRange: "5000",
      },
    ]);
    expect(() => parseGapChains("https://secret")).toThrow(
      "entry 1 must be network=rpcUrl",
    );
  });

  it("starts cycles on a fixed cadence without overlap", () => {
    expect(delayUntilNext(0, 10_000, 60_000)).toBe(50_000);
    expect(delayUntilNext(0, 70_000, 60_000)).toBe(0);
  });
});

describe("public endpoint sweeps", () => {
  const withEndpoints: Expected = {
    ...expected,
    endpointChains: [
      { chainId: "1", name: "eth" },
      { chainId: "8453", name: "base" },
    ],
  };
  const ok = (blockTime = 1_000): ProbeResult => ({ outcome: "ok", blockTime });
  const down: ProbeResult = { outcome: "down", status: 503 };
  const unavailable: ProbeResult = { outcome: "unavailable" };
  type Pair = { api?: ProbeResult; quoter?: ProbeResult };
  const sweepAt = (at: number, chains: Record<string, Pair> = {}): Sweep => ({
    at,
    chains: {
      "1": { api: ok(), quoter: ok(), ...chains["1"] },
      "8453": { api: ok(), quoter: ok(), ...chains["8453"] },
    },
  });
  // Current head-lag and gap telemetry, so `/monitor` speaks only to endpoints.
  const base = (at: number) =>
    feed([
      [at, headOk()],
      [at, gaps("ok")],
    ]);
  const run = (sweeps: Sweep[], start: State) =>
    sweeps.reduce((state, sweep) => applySweep(state, sweep), start);

  it("is healthy on clean sweeps", () => {
    const state = run([sweepAt(t0)], base(t0));
    expect(observations(state, withEndpoints).status).toBe(200);
    expect(monitor(state, withEndpoints, t0 + minute)).toEqual({
      status: 200,
      body: "indexer-monitor-current",
    });
  });

  it("raises api-down and quoter-down only on two consecutive definitive failures", () => {
    let state = run(
      [sweepAt(t0, { "1": { api: down }, "8453": { quoter: down } })],
      base(t0),
    );
    expect(observations(state, withEndpoints).status).toBe(200);
    // An edge error between failures neither resets nor extends the streak.
    state = run(
      [
        sweepAt(t0 + minute, {
          "1": { api: unavailable },
          "8453": { quoter: unavailable },
        }),
        sweepAt(t0 + 2 * minute, {
          "1": { api: down },
          "8453": { quoter: down },
        }),
      ],
      state,
    );
    expect(observations(state, withEndpoints).body).toBe(
      "indexer-observed-fault api-down=eth quoter-down=base",
    );
    // A run of edge errors cannot clear it either.
    state = run(
      [sweepAt(t0 + 3 * minute, { "1": { api: unavailable } })],
      state,
    );
    expect(observations(state, withEndpoints).body).toBe(
      "indexer-observed-fault api-down=eth",
    );
    state = run([sweepAt(t0 + 4 * minute)], state);
    expect(observations(state, withEndpoints).status).toBe(200);
  });

  it("raises quoter-behind when the quoter trails the API by over 300 s twice", () => {
    const behind = (lag: number): Pair => ({
      api: ok(10_000),
      quoter: ok(10_000 - lag),
    });
    let state = run(
      [
        sweepAt(t0, { "8453": behind(301) }),
        // Without both readings the streak is kept as it was.
        sweepAt(t0 + minute, { "8453": { api: ok(), quoter: unavailable } }),
      ],
      base(t0),
    );
    expect(observations(state, withEndpoints).status).toBe(200);
    state = run([sweepAt(t0 + 2 * minute, { "8453": behind(400) })], state);
    expect(observations(state, withEndpoints).body).toBe(
      "indexer-observed-fault quoter-behind=base",
    );
    state = run([sweepAt(t0 + 3 * minute, { "8453": behind(300) })], state);
    expect(observations(state, withEndpoints).status).toBe(200);
  });

  it("drops a sweep older than the last one applied", () => {
    const later = run([sweepAt(t0 + minute)], base(t0));
    const replayed = applySweep(later, sweepAt(t0, { "1": { api: down } }));
    expect(replayed).toBe(later);
  });

  it("is not unhealthy before the first sweep, then flags a stopped cron", () => {
    expect(monitor(base(t0), withEndpoints, t0 + minute).status).toBe(200);
    const state = run([sweepAt(t0)], base(t0));
    const later = t0 + ENDPOINT_MAX_AGE_MS;
    const current = feed([[later, headOk()]], state);
    expect(monitor(current, withEndpoints, later).body).toBe(
      "indexer-monitor-unavailable public-endpoints=no-report",
    );
  });

  it("flags an endpoint that only answers with edge errors for five minutes", () => {
    let state = run([sweepAt(t0)], base(t0));
    for (let i = 1; i <= 5; i++)
      state = run(
        [sweepAt(t0 + i * minute, { "1": { quoter: unavailable } })],
        feed([[t0 + i * minute, headOk()]], state),
      );
    const now = t0 + 5 * minute;
    expect(monitor(state, withEndpoints, now).body).toBe(
      "indexer-monitor-unavailable public-endpoints=unavailable:quoter/eth",
    );
    expect(observations(state, withEndpoints).status).toBe(200);
  });

  it("gives an endpoint never answered definitively five minutes from the first sweep", () => {
    const first = sweepAt(t0, { "8453": { api: unavailable } });
    let state = run([first], base(t0));
    expect(monitor(state, withEndpoints, t0 + minute).status).toBe(200);
    for (let i = 1; i <= 5; i++)
      state = run(
        [sweepAt(t0 + i * minute, { "8453": { api: unavailable } })],
        feed([[t0 + i * minute, headOk()]], state),
      );
    expect(monitor(state, withEndpoints, t0 + 5 * minute).body).toBe(
      "indexer-monitor-unavailable public-endpoints=unavailable:api/base",
    );
  });

  it("reads state stored before the endpoint probe existed", () => {
    const old = { head: { chains: {} }, gaps: {} } as State;
    expect(observations(old, withEndpoints).status).toBe(200);
    expect(applySweep(old, sweepAt(t0)).endpoints?.firstSweepAt).toBe(t0);
  });
});

describe("public endpoint probe", () => {
  const apiBody = JSON.stringify({
    number: 26602549,
    timestamp: "2026-12-10T21:39:47.000Z",
  });
  const quoterBody = JSON.stringify({
    block_number: 19305496,
    latest_block_timestamp: 1796938798,
  });

  it("classifies responses as the workstation monitor did, but treats 52x as unknown", () => {
    expect(classify("api", 200, apiBody)).toEqual({
      outcome: "ok",
      blockTime: Date.parse("2026-12-10T21:39:47.000Z") / 1000,
    });
    expect(classify("quoter", 200, quoterBody)).toEqual({
      outcome: "ok",
      blockTime: 1796938798,
    });
    expect(classify("api", 200, quoterBody)).toEqual({
      outcome: "down",
      status: 200,
    });
    expect(classify("quoter", 503, "")).toEqual({
      outcome: "down",
      status: 503,
    });
    expect(classify("api", 301, "")).toEqual({ outcome: "down", status: 301 });
    for (const status of [520, 522, 524, 527])
      expect(classify("api", status, "")).toEqual({ outcome: "unavailable" });
    for (const body of [apiBody, quoterBody, "{}", "x"])
      for (const service of ["api", "quoter"] as const)
        expect(blockTimeOf(service, body)).toBe(
          workstationBlockTimeOf(service, body),
        );
  });

  it("requests both endpoints of every chain without following redirects", async () => {
    const requests: { url: string; redirect?: string }[] = [];
    const fetcher = (url: string, init: RequestInit) => {
      requests.push({ url, redirect: init.redirect });
      if (url.includes("/8453/")) return Promise.reject(new Error("timeout"));
      return Promise.resolve(
        new Response(url.includes("/blocks/") ? apiBody : quoterBody),
      );
    };
    const result = await sweep(
      [
        { chainId: "1", name: "eth" },
        { chainId: "8453", name: "base" },
      ],
      fetcher,
      t0,
    );
    expect(requests.map((r) => r.url).sort()).toEqual([
      "https://prod-api-quoter.ekubo.org/1/health",
      "https://prod-api-quoter.ekubo.org/8453/health",
      "https://prod-api.ekubo.org/blocks/1/latest",
      "https://prod-api.ekubo.org/blocks/8453/latest",
    ]);
    expect(requests.every((r) => r.redirect === "manual")).toBe(true);
    expect(result.chains["1"].api.outcome).toBe("ok");
    expect(result.chains["8453"]).toEqual({
      api: { outcome: "unavailable" },
      quoter: { outcome: "unavailable" },
    });
  });

  it("probes the 15 production chains the head-lag monitor watches", async () => {
    const spec = Bun.YAML.parse(
      await Bun.file(`${import.meta.dir}/../.do/app.yaml`).text(),
    ) as {
      workers: { name: string; envs?: { key: string; value?: string }[] }[];
    };
    const headLagChains = spec.workers
      .find((w) => w.name === "indexer-monitor")
      ?.envs?.find((e) => e.key === "HEAD_LAG_CHAINS")?.value;
    const ids = [...parseChains(headLagChains ?? "").keys()].sort();
    expect(EXPECTED.endpointChains.map((c) => c.chainId).sort()).toEqual(ids);
    expect(new Set(EXPECTED.endpointChains.map((c) => c.name)).size).toBe(15);
    expect(CANARY_EXPECTED.endpointChains).toEqual([]);
  });
});

describe("CoinGecko quota reports", () => {
  const quota = (
    flags: Partial<Record<"exhausted" | "low" | "pace", boolean>>,
  ) => {
    const verdict = { exhausted: false, low: false, pace: false, ...flags };
    return reportBody(verdict);
  };
  const healthy = () =>
    feed([
      [t0, headOk()],
      [t0, gaps("ok")],
    ]);

  it("accepts what token-price-sync sends and surfaces each fault", () => {
    let state = feed([[t0, quota({})]], healthy());
    expect(observations(state, expected).status).toBe(200);
    state = feed(
      [[t0 + minute, quota({ exhausted: true, pace: true })]],
      state,
    );
    expect(observations(state, expected).body).toBe(
      "indexer-observed-fault coingecko-quota=exhausted,pace",
    );
    state = feed([[t0 + 2 * minute, quota({ low: true })]], state);
    expect(observations(state, expected).body).toBe(
      "indexer-observed-fault coingecko-quota=low",
    );
    state = feed([[t0 + 3 * minute, quota({})]], state);
    expect(observations(state, expected).status).toBe(200);
  });

  it("waits for the first report, then flags 150 minutes of silence", () => {
    const now = t0 + QUOTA_MAX_AGE_MS + minute;
    // Head-lag and gap telemetry current at `now`, so only the quota speaks.
    const current = (state: State) =>
      feed(
        [
          [now, headOk()],
          [now, gaps("ok")],
        ],
        state,
      );
    expect(monitor(current(healthy()), expected, now).status).toBe(200);
    const reported = current(feed([[t0, quota({})]], healthy()));
    expect(monitor(reported, expected, now).body).toBe(
      "indexer-monitor-unavailable coingecko-quota=no-report",
    );
    const recent = current(
      feed([[now - QUOTA_MAX_AGE_MS + minute, quota({})]], healthy()),
    );
    expect(monitor(recent, expected, now).status).toBe(200);
    // A fault stays observed while the reports are missing.
    const silentFault = current(
      feed([[t0, quota({ exhausted: true })]], healthy()),
    );
    expect(observations(silentFault, expected).status).toBe(503);
  });

  it("refuses quota reports that are inconsistent or carry anything but booleans", () => {
    for (const body of [
      {
        kind: "coingecko-quota",
        ok: true,
        exhausted: true,
        low: false,
        pace: false,
      },
      {
        kind: "coingecko-quota",
        ok: false,
        exhausted: false,
        low: false,
        pace: false,
      },
      {
        kind: "coingecko-quota",
        ok: true,
        exhausted: 0,
        low: false,
        pace: false,
      },
      { kind: "coingecko-quota", ok: true, exhausted: false, low: false },
    ])
      expect(parseReport(body, t0)).toBeNull();
  });

  it("summarizes state without anything a sender could smuggle in", () => {
    const body = { ...quota({ low: true }), key: "secret-value" };
    const state = feed([[t0, body]], healthy());
    const view = summary(
      state,
      { ...expected, endpointChains: EXPECTED.endpointChains },
      t0,
    );
    expect(view.coingeckoQuota).toEqual({
      at: new Date(t0).toISOString(),
      ok: false,
      exhausted: false,
      low: true,
      pace: false,
    });
    expect(view.publicEndpoints.chains).toHaveLength(15);
    expect(view.observations.status).toBe(503);
    expect(JSON.stringify(view)).not.toContain("secret-value");
  });

  it("is sent by token-price-sync with the same receiver and token as the monitor", async () => {
    const spec = Bun.YAML.parse(
      await Bun.file(`${import.meta.dir}/../.do/app.yaml`).text(),
    ) as {
      workers: { name: string; envs?: { key: string; value?: string }[] }[];
    };
    const envOf = (worker: string) =>
      Object.fromEntries(
        (spec.workers.find((w) => w.name === worker)?.envs ?? [])
          .filter((e) => e.key.startsWith("MONITOR_REPORT_"))
          .map((e) => [e.key, e.value]),
      );
    expect(envOf("token-price-sync")).toEqual(envOf("indexer-monitor"));
    expect(envOf("token-price-sync")).toEqual({
      MONITOR_REPORT_URL: "https://indexer-monitor.ekubo.org/report",
      MONITOR_REPORT_TOKEN: "${MONITOR_REPORT_TOKEN}",
    });
  });
});
