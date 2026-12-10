import { Clock, Effect, Ref } from "effect";

/**
 * Pushes `token-price-sync`'s CoinGecko quota verdict to the off-host monitor
 * (`infra/indexer-monitor`, docs/INDEXER-MONITOR.md), replacing the
 * workstation's `doctl apps logs` scrape (`scripts/monitorCoinGeckoQuota.ts`).
 *
 * Only three booleans leave the app. Counts, the plan, the API key and
 * upstream bodies stay in the worker's own logs.
 *
 *   exhausted  The quota gate is paused after a 10006 refusal, or the latest
 *              reading has no credits left.
 *   low        The latest reading has under `LOW_PCT` of the month's credits
 *              left (`credits_low`).
 *   pace       The latest reading, extrapolated at the month's average rate
 *              so far, spends over `PACE_ALERT_FRACTION` of the limit by the
 *              next reset; quiet for the first `PACE_GRACE_MS` of the month
 *              (`credits_pace`).
 *
 * A report goes out after every hourly credit check and as soon as the gate
 * trips. A credit check that CoinGecko refuses with 10006 is itself a report
 * of exhaustion, as the workstation monitor read it. Any other failed check
 * sends nothing, so the receiver's 150-minute freshness check catches a check
 * that keeps failing.
 */

/** Below an on-pace month's end (~7% left), so it does not fire every month. */
export const LOW_PCT = 5;
export const PACE_GRACE_MS = 48 * 3_600_000;
export const PACE_ALERT_FRACTION = 0.95;
const REPORT_TIMEOUT_MS = 15_000;

export function projectMonthEnd(used: number, atIso: string) {
  const at = new Date(atIso);
  const monthStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1);
  const nextReset = Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
  const elapsedMs = at.getTime() - monthStart;
  return {
    elapsedMs,
    perDay: elapsedMs > 0 ? (used * 86_400_000) / elapsedMs : Infinity,
    projected:
      elapsedMs > 0 ? (used * (nextReset - monthStart)) / elapsedMs : Infinity,
    nextReset: new Date(nextReset).toISOString(),
  };
}

export interface CreditReading {
  readonly limit?: number;
  readonly used?: number;
  readonly remaining?: number;
}

export interface QuotaVerdict {
  readonly exhausted: boolean;
  readonly low: boolean;
  readonly pace: boolean;
}

export interface QuotaReportBody extends QuotaVerdict {
  readonly kind: "coingecko-quota";
  readonly ok: boolean;
}

const known = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

function onPace({ limit, used }: CreditReading, atMs: number): boolean {
  if (!known(limit) || !known(used) || limit <= 0) return false;
  const { elapsedMs, projected } = projectMonthEnd(
    used,
    new Date(atMs).toISOString(),
  );
  return elapsedMs >= PACE_GRACE_MS && projected > PACE_ALERT_FRACTION * limit;
}

export function assessCredits(
  reading: CreditReading,
  gateOpen: boolean,
  atMs: number,
): QuotaVerdict {
  const { limit, remaining } = reading;
  const pct =
    known(limit) && limit > 0 && known(remaining)
      ? (remaining / limit) * 100
      : undefined;
  return {
    exhausted: !gateOpen || (known(remaining) && remaining <= 0),
    low: pct !== undefined && pct < LOW_PCT,
    pace: onPace(reading, atMs),
  };
}

export function reportBody(verdict: QuotaVerdict): QuotaReportBody {
  const { exhausted, low, pace } = verdict;
  return {
    kind: "coingecko-quota",
    ok: !(exhausted || low || pace),
    exhausted,
    low,
    pace,
  };
}

export interface QuotaReporter {
  /** After a successful credit check. */
  readonly credits: (
    reading: CreditReading,
    gateOpen: boolean,
  ) => Effect.Effect<void>;
  /** The gate tripped, or `/key` itself was refused with 10006. */
  readonly exhausted: Effect.Effect<void>;
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface QuotaReporterOptions {
  readonly url: string | undefined;
  readonly token: string | undefined;
  readonly fetcher?: Fetcher;
}

/**
 * Delivery never fails the caller: a lost report shows up as staleness on
 * the receiver. Only the HTTP status or the error's name is logged.
 */
function post(
  url: string,
  token: string,
  fetcher: Fetcher,
  body: QuotaReportBody,
): Effect.Effect<void> {
  return Effect.tryPromise({
    try: async () => {
      const response = await fetcher(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.status;
    },
    catch: (error) => (error instanceof Error ? error.name : "error"),
  }).pipe(
    Effect.flatMap((status) =>
      status === 202
        ? Effect.logInfo(
            `COINGECKO_QUOTA_REPORT ok=${body.ok} status=${status}`,
          )
        : Effect.logWarning(`COINGECKO_QUOTA_REPORT_FAILED status=${status}`),
    ),
    Effect.catch((name) =>
      Effect.logWarning(`COINGECKO_QUOTA_REPORT_FAILED error=${name}`),
    ),
  );
}

export function makeQuotaReporter({
  url,
  token,
  fetcher = (url, init) => fetch(url, init),
}: QuotaReporterOptions): QuotaReporter {
  if (!url || !token) {
    const skip = Effect.void;
    return { credits: () => skip, exhausted: skip };
  }
  // A trip carries the last reading's low and pace, so it does not clear them.
  const last = Ref.makeUnsafe<QuotaVerdict>({
    exhausted: false,
    low: false,
    pace: false,
  });
  const send = (verdict: QuotaVerdict) =>
    Ref.set(last, verdict).pipe(
      Effect.andThen(post(url, token, fetcher, reportBody(verdict))),
    );

  return {
    credits: (reading, gateOpen) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* send(assessCredits(reading, gateOpen, now));
      }),
    exhausted: Ref.get(last).pipe(
      Effect.flatMap((previous) => send({ ...previous, exhausted: true })),
    ),
  };
}
