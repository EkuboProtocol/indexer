/** Reference worker for the in-network head-lag monitor (docs/INDEXER-MONITOR.md). */
import { readCursors } from "./headLagRead";
import { evaluate, parseChains, type HeadLagState } from "./headLagRules";
import {
  delayUntilNext,
  headLagReport,
  type HeadLagReport,
} from "./productionMonitorRules";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positive(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`${name} must be a positive number, got ${raw}`);
  return value;
}

const pgConnectionString = required("MONITOR_PG_CONNECTION_STRING");
const reportUrl = required("MONITOR_REPORT_URL");
const reportToken = required("MONITOR_REPORT_TOKEN");
const headConfig = {
  chains: parseChains(required("HEAD_LAG_CHAINS")),
  defaultThresholdSeconds: positive("HEAD_LAG_THRESHOLD_SECONDS", 300),
  sustainChecks: positive("HEAD_LAG_SUSTAIN_CHECKS", 2),
  realertMs: Infinity,
};
const headIntervalMs = positive("HEAD_LAG_INTERVAL_SECONDS", 60) * 1_000;

function log(line: Record<string, unknown>) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...line }));
}

async function send(report: HeadLagReport): Promise<void> {
  try {
    const response = await fetch(reportUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reportToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(report),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    log({ kind: "delivery", report: report.kind, status: response.status });
  } catch (error) {
    // The receiver's freshness check turns stale if this keeps failing.
    log({
      kind: "delivery",
      report: report.kind,
      error: error instanceof Error ? error.name : "error",
    });
  }
}

let headState: HeadLagState = {};

async function checkHead(): Promise<void> {
  let report: HeadLagReport;
  try {
    const rows = await readCursors(pgConnectionString);
    const evaluated = evaluate(rows, headConfig, headState, new Date());
    headState = evaluated.next;
    report = headLagReport(evaluated.results, headConfig.sustainChecks);
    log({ kind: "head-lag", results: evaluated.results });
  } catch {
    report = { kind: "head-lag", ok: false, error: "read_failed" };
    log(report);
  }
  await send(report);
}

async function every(intervalMs: number, task: () => Promise<void>) {
  for (;;) {
    const startedAt = Date.now();
    await task();
    await Bun.sleep(delayUntilNext(startedAt, Date.now(), intervalMs));
  }
}

log({
  kind: "start",
  headChains: [...headConfig.chains.values()].map((chain) => chain.name),
});
await every(headIntervalMs, checkHead);
