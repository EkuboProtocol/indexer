/**
 * State and answers of the off-host indexer monitor (docs/INDEXER-MONITOR.md),
 * kept free of Cloudflare types so they can be tested with Bun.
 *
 * The production monitor (`scripts/productionMonitor.ts`) runs inside the
 * indexer's App Platform app and posts two kinds of report here: head lag every
 * minute and an event-gap audit about every 30 minutes. `token-price-sync`
 * posts a CoinGecko quota verdict after each hourly credit check and when its
 * quota gate trips. The Worker's own cron probes the public API and quoter of
 * every chain each minute (`endpoints.ts`). Two Cloudflare Health Checks read
 * the answers, and the zone's notification policy emails the owner on each
 * status change. That gives one email when an episode starts and one when it
 * ends, with nothing running on the workstation or in Paperclip.
 *
 * - `/observations` fails only on a positive observation: a chain whose head
 *   was over its threshold on two consecutive checks, a finalized
 *   event-bearing block missing or stored under another hash, a public
 *   endpoint that answered wrongly on two consecutive sweeps, a quoter over
 *   five minutes behind the API on two consecutive sweeps, or CoinGecko credits
 *   exhausted, low or on pace to run out. A failed or missing check never opens
 *   or clears it; only a later definitive check of the same thing does.
 * - `/monitor` fails when telemetry is missing: no definitive head-lag reading
 *   in the last five minutes (killed worker, failing database read, lost
 *   network), a chain with no definitive gap audit in the allowed age, no
 *   endpoint sweep or no definitive answer from an endpoint in five minutes,
 *   or no quota report in 150 minutes. Its body says which, so a read failure
 *   can be told apart from silence.
 */

export const HEAD_MAX_AGE_MS = 5 * 60_000;
export const GAP_MAX_AGE_MS = 75 * 60_000;
export const ENDPOINT_MAX_AGE_MS = 5 * 60_000;
/** Two missed hourly credit checks, as the workstation monitor allowed. */
export const QUOTA_MAX_AGE_MS = 150 * 60_000;
/** Consecutive definitive sweeps that make a finding, as `publicEndpointRules.ts`. */
export const ENDPOINT_SUSTAIN_CHECKS = 2;
export const QUOTER_LAG_SECONDS = 300;
/** Reports dated further ahead than this are refused as a clock fault. */
export const MAX_FUTURE_MS = 60_000;

export type HeadLagReport =
  | {
      kind: "head-lag";
      at: number;
      ok: true;
      chains: string[];
      lagging: string[];
    }
  | { kind: "head-lag"; at: number; ok: false; error: "read_failed" };

export type GapOutcome = "ok" | "gap" | "check_failed";

export type GapReport = {
  kind: "event-gaps";
  at: number;
  chains: { chain: string; outcome: GapOutcome }[];
};

/**
 * `token-price-sync`'s verdict on its CoinGecko credits. Booleans only: no key,
 * count or upstream body leaves the app.
 */
export type QuotaReport = {
  kind: "coingecko-quota";
  at: number;
  ok: boolean;
  exhausted: boolean;
  low: boolean;
  pace: boolean;
};

export type Report = HeadLagReport | GapReport | QuotaReport;

type ChainObservation = { at: number; fault: boolean };

export type Service = "api" | "quoter";
export type EndpointChain = { chainId: string; name: string };

/**
 * One request's outcome. `unavailable` (a Cloudflare 520-527, a network error
 * or a timeout) does not prove what the origin answered, so it neither opens
 * nor clears a finding.
 */
export type ProbeResult =
  | { outcome: "ok"; blockTime: number }
  | { outcome: "down"; status: number | null }
  | { outcome: "unavailable" };

export type Sweep = {
  at: number;
  chains: Record<string, Record<Service, ProbeResult>>;
};

/** `at` is the last definitive answer; `failures` counts wrong ones in a row. */
type EndpointStreak = { at: number; failures: number };
type LagStreak = { at: number; breaches: number; lagSeconds: number };

export type EndpointChainState = {
  api?: EndpointStreak;
  quoter?: EndpointStreak;
  behind?: LagStreak;
};

export type State = {
  head: {
    reportAt?: number;
    readFailedAt?: number;
    chains: Record<string, ChainObservation>;
  };
  gaps: Record<string, ChainObservation & { failedAt?: number }>;
  /** Absent in state stored before the endpoint probe existed. */
  endpoints?: {
    firstSweepAt: number;
    sweepAt: number;
    chains: Record<string, EndpointChainState>;
  };
  /** Absent until `token-price-sync` first reports. */
  quota?: Omit<QuotaReport, "kind">;
};

export type Expected = {
  headChains: string[];
  gapChains: string[];
  endpointChains: EndpointChain[];
};

export const emptyState = (): State => ({ head: { chains: {} }, gaps: {} });

const NAME = /^[a-z0-9][a-z0-9/._-]{0,63}$/;
const MAX_CHAINS = 64;

function names(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_CHAINS) return undefined;
  return value.every((name) => typeof name === "string" && NAME.test(name))
    ? (value as string[])
    : undefined;
}

function headReport(body: Record<string, unknown>, at: number): Report | null {
  if (body.ok === false)
    return body.error === "read_failed"
      ? { kind: "head-lag", at, ok: false, error: "read_failed" }
      : null;
  const chains = names(body.chains);
  const lagging = names(body.lagging);
  if (body.ok !== true || !chains || !lagging) return null;
  if (!lagging.every((name) => chains.includes(name))) return null;
  return { kind: "head-lag", at, ok: true, chains, lagging };
}

const OUTCOMES = new Set<unknown>(["ok", "gap", "check_failed"]);

function gapReport(body: Record<string, unknown>, at: number): Report | null {
  const { chains } = body;
  if (!Array.isArray(chains) || chains.length > MAX_CHAINS) return null;
  const parsed: GapReport["chains"] = [];
  for (const entry of chains as unknown[]) {
    const { chain, outcome } = (entry ?? {}) as Record<string, unknown>;
    if (typeof chain !== "string" || !NAME.test(chain)) return null;
    if (!OUTCOMES.has(outcome)) return null;
    parsed.push({ chain, outcome: outcome as GapOutcome });
  }
  return { kind: "event-gaps", at, chains: parsed };
}

const QUOTA_FLAGS = ["exhausted", "low", "pace"] as const;

function quotaReport(body: Record<string, unknown>, at: number): Report | null {
  const { ok, exhausted, low, pace } = body;
  if (
    typeof ok !== "boolean" ||
    typeof exhausted !== "boolean" ||
    typeof low !== "boolean" ||
    typeof pace !== "boolean"
  )
    return null;
  // `ok` must agree with the flags, so a sender bug cannot hide a fault.
  if (ok !== !(exhausted || low || pace)) return null;
  return { kind: "coingecko-quota", at, ok, exhausted, low, pace };
}

/**
 * Validates a posted report. The time is the receiver's, not the sender's:
 * staleness must not depend on the monitor host's clock.
 */
export function parseReport(value: unknown, now: number): Report | null {
  if (typeof value !== "object" || value === null) return null;
  const body = value as Record<string, unknown>;
  if (body.kind === "head-lag") return headReport(body, now);
  if (body.kind === "event-gaps") return gapReport(body, now);
  if (body.kind === "coingecko-quota") return quotaReport(body, now);
  return null;
}

function applyHead(state: State, report: HeadLagReport): State {
  if (!report.ok)
    return { ...state, head: { ...state.head, readFailedAt: report.at } };
  const chains: Record<string, ChainObservation> = {};
  for (const name of report.chains)
    chains[name] = { at: report.at, fault: report.lagging.includes(name) };
  return { ...state, head: { reportAt: report.at, chains } };
}

function applyGaps(state: State, report: GapReport): State {
  const gaps = { ...state.gaps };
  for (const { chain, outcome } of report.chains) {
    const previous = gaps[chain];
    gaps[chain] =
      outcome === "check_failed"
        ? {
            at: previous?.at ?? 0,
            fault: previous?.fault ?? false,
            failedAt: report.at,
          }
        : { at: report.at, fault: outcome === "gap" };
  }
  return { ...state, gaps };
}

export function apply(state: State, report: Report): State {
  if (report.kind === "head-lag") return applyHead(state, report);
  if (report.kind === "event-gaps") return applyGaps(state, report);
  const { kind: _kind, ...quota } = report;
  return { ...state, quota };
}

function advance(
  previous: EndpointStreak | undefined,
  result: ProbeResult | undefined,
  at: number,
): EndpointStreak | undefined {
  if (!result || result.outcome === "unavailable") return previous;
  return result.outcome === "ok"
    ? { at, failures: 0 }
    : { at, failures: (previous?.failures ?? 0) + 1 };
}

/**
 * Both answers come from the same database, so a quoter whose block is well
 * behind the API's stopped following it. Without both readings there is
 * nothing to compare and the streak stays as it was.
 */
function advanceLag(
  previous: LagStreak | undefined,
  results: Partial<Record<Service, ProbeResult>>,
  at: number,
): LagStreak | undefined {
  const { api, quoter } = results;
  if (api?.outcome !== "ok" || quoter?.outcome !== "ok") return previous;
  const lagSeconds = api.blockTime - quoter.blockTime;
  const breaches =
    lagSeconds > QUOTER_LAG_SECONDS ? (previous?.breaches ?? 0) + 1 : 0;
  return { at, breaches, lagSeconds };
}

/**
 * Applies one cron sweep. A sweep that arrives after a later one (a slow
 * invocation overlapping the next) is dropped, so streaks only move forward.
 */
export function applySweep(state: State, sweep: Sweep): State {
  const previous = state.endpoints;
  if (previous && previous.sweepAt >= sweep.at) return state;
  const chains = { ...previous?.chains };
  for (const [chainId, results] of Object.entries(sweep.chains)) {
    const before = chains[chainId] ?? {};
    chains[chainId] = {
      api: advance(before.api, results.api, sweep.at),
      quoter: advance(before.quoter, results.quoter, sweep.at),
      behind: advanceLag(before.behind, results, sweep.at),
    };
  }
  return {
    ...state,
    endpoints: {
      firstSweepAt: previous?.firstSweepAt ?? sweep.at,
      sweepAt: sweep.at,
      chains,
    },
  };
}

export type Answer = { status: 200 | 503; body: string };

const part = (label: string, names: string[]) =>
  names.length ? `${label}=${names.join(",")}` : "";

function endpointFaults(state: State, expected: Expected): string[] {
  const chains = state.endpoints?.chains ?? {};
  const named = (fault: (chain: EndpointChainState) => boolean) =>
    expected.endpointChains
      .filter(({ chainId }) => chains[chainId] && fault(chains[chainId]))
      .map(({ name }) => name);
  const sustained = (count = 0) => count >= ENDPOINT_SUSTAIN_CHECKS;
  return [
    part(
      "api-down",
      named((c) => sustained(c.api?.failures)),
    ),
    part(
      "quoter-down",
      named((c) => sustained(c.quoter?.failures)),
    ),
    part(
      "quoter-behind",
      named((c) => sustained(c.behind?.breaches)),
    ),
  ];
}

function quotaFaults(state: State): string {
  const { quota } = state;
  return quota
    ? part(
        "coingecko-quota",
        QUOTA_FLAGS.filter((flag) => quota[flag]),
      )
    : "";
}

export function observations(state: State, expected: Expected): Answer {
  const parts = [
    part(
      "head-lag",
      expected.headChains.filter((name) => state.head.chains[name]?.fault),
    ),
    part(
      "event-gap",
      expected.gapChains.filter((name) => state.gaps[name]?.fault),
    ),
    ...endpointFaults(state, expected),
    quotaFaults(state),
  ].filter(Boolean);
  return parts.length
    ? { status: 503, body: `indexer-observed-fault ${parts.join(" ")}` }
    : { status: 200, body: "indexer-no-observed-fault" };
}

const fresh = (at: number | undefined, now: number, maxAge: number) =>
  at !== undefined && at > 0 && now - at < maxAge;

function headProblem(state: State, expected: Expected, now: number) {
  const { head } = state;
  if (fresh(head.reportAt, now, HEAD_MAX_AGE_MS)) {
    const missing = expected.headChains.filter((name) => !head.chains[name]);
    return missing.length ? `head-lag=unconfigured:${missing.join(",")}` : "";
  }
  return (head.readFailedAt ?? 0) > (head.reportAt ?? 0) &&
    fresh(head.readFailedAt, now, HEAD_MAX_AGE_MS)
    ? "head-lag=read-failing"
    : "head-lag=no-report";
}

function gapProblem(state: State, expected: Expected, now: number) {
  const stale = expected.gapChains.filter(
    (name) => !fresh(state.gaps[name]?.at, now, GAP_MAX_AGE_MS),
  );
  if (stale.length === 0) return "";
  const failing = stale.filter((name) => {
    const failedAt = state.gaps[name]?.failedAt;
    return fresh(failedAt, now, GAP_MAX_AGE_MS);
  });
  const silent = stale.filter((name) => !failing.includes(name));
  return [
    failing.length ? `event-gap=check-failing:${failing.join(",")}` : "",
    silent.length ? `event-gap=no-report:${silent.join(",")}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Armed by the first sweep, so a fresh deployment is not unhealthy before its
 * cron has run once. After that a sweep missing for five minutes means the
 * cron stopped, and an endpoint without a definitive answer for five minutes
 * (every request a Cloudflare 52x, a timeout or a network error) cannot be
 * vouched for either way.
 */
function endpointProblem(state: State, expected: Expected, now: number) {
  const { endpoints } = state;
  if (!endpoints || expected.endpointChains.length === 0) return "";
  if (!fresh(endpoints.sweepAt, now, ENDPOINT_MAX_AGE_MS))
    return "public-endpoints=no-report";
  const silent = expected.endpointChains.flatMap(({ chainId, name }) =>
    (["api", "quoter"] as const)
      .filter((service) => {
        const at = endpoints.chains[chainId]?.[service]?.at;
        return !fresh(at ?? endpoints.firstSweepAt, now, ENDPOINT_MAX_AGE_MS);
      })
      .map((service) => `${service}/${name}`),
  );
  return silent.length
    ? `public-endpoints=unavailable:${silent.join(",")}`
    : "";
}

/**
 * Armed by the first report, so deploying the receiver before
 * `token-price-sync` starts reporting does not raise a false alarm.
 */
function quotaProblem(state: State, now: number) {
  return state.quota && !fresh(state.quota.at, now, QUOTA_MAX_AGE_MS)
    ? "coingecko-quota=no-report"
    : "";
}

export function monitor(state: State, expected: Expected, now: number): Answer {
  const problems = [
    headProblem(state, expected, now),
    gapProblem(state, expected, now),
    endpointProblem(state, expected, now),
    quotaProblem(state, now),
  ].filter(Boolean);
  return problems.length
    ? { status: 503, body: `indexer-monitor-unavailable ${problems.join(" ")}` }
    : { status: 200, body: "indexer-monitor-current" };
}

const iso = (at: number | undefined) =>
  at !== undefined && at > 0 ? new Date(at).toISOString() : null;

function endpointSummary(state: State, expected: Expected) {
  const chains = state.endpoints?.chains ?? {};
  const service = (streak?: EndpointStreak) =>
    streak ? { at: iso(streak.at), failures: streak.failures } : null;
  return {
    sweepAt: iso(state.endpoints?.sweepAt),
    chains: expected.endpointChains.map(({ chainId, name }) => ({
      chainId,
      name,
      api: service(chains[chainId]?.api),
      quoter: service(chains[chainId]?.quoter),
      quoterLag: chains[chainId]?.behind
        ? {
            at: iso(chains[chainId].behind.at),
            seconds: chains[chainId].behind.lagSeconds,
            breaches: chains[chainId].behind.breaches,
          }
        : null,
    })),
  };
}

/**
 * Read-only JSON view for health reviews. It holds what the two text routes
 * are computed from: chain names, verdicts, counters and receiver times, never
 * anything a sender could put in a report beyond those.
 */
export function summary(state: State, expected: Expected, now: number) {
  const { quota } = state;
  return {
    now: iso(now),
    observations: observations(state, expected),
    monitor: monitor(state, expected, now),
    headLag: {
      reportAt: iso(state.head.reportAt),
      readFailedAt: iso(state.head.readFailedAt),
      chains: expected.headChains.map((name) => ({
        name,
        at: iso(state.head.chains[name]?.at),
        lagging: state.head.chains[name]?.fault ?? null,
      })),
    },
    eventGaps: expected.gapChains.map((name) => ({
      name,
      at: iso(state.gaps[name]?.at),
      gap: state.gaps[name]?.fault ?? null,
      failedAt: iso(state.gaps[name]?.failedAt),
    })),
    publicEndpoints: endpointSummary(state, expected),
    coingeckoQuota: quota
      ? {
          at: iso(quota.at),
          ok: quota.ok,
          exhausted: quota.exhausted,
          low: quota.low,
          pace: quota.pace,
        }
      : null,
  };
}

/** Constant-time comparison of two equal-length digests. */
export function sameDigest(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
