import { afterEach, expect, test } from "bun:test";
import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { PriceSyncError } from "./errors";
import { makeCoinGeckoQuotaGate } from "./fetchers/coingeckoQuota";
import {
  assessCredits,
  LOW_PCT,
  makeQuotaReporter,
  type Fetcher,
} from "./quotaReport";
import { coingeckoCreditsCheck } from "./worker";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const URL_ = "https://monitor.test/report";
const TOKEN = "report-token";
const API_KEY = "cg-api-key";
const LIMIT = 100_000;
const mid = Date.UTC(2026, 11, 15);
const QUOTA_REFUSAL =
  '{"status":{"error_code":10006,"error_message":"You\'ve exceeded the Rate Limit"}}';

type Sent = { url: string; init: RequestInit; body: Record<string, unknown> };

function recorder(status = 202): { sent: Sent[]; fetcher: Fetcher } {
  const sent: Sent[] = [];
  const fetcher: Fetcher = (url, init) => {
    sent.push({
      url,
      init,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
    });
    return Promise.resolve(new Response("accepted", { status }));
  };
  return { sent, fetcher };
}

const run = <A, E>(effect: Effect.Effect<A, E>, atMs = mid) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.adjust(Duration.millis(atMs));
      return yield* effect;
    }).pipe(Effect.provide(TestClock.layer())),
  );

test("a healthy mid-month reading is ok", () => {
  expect(
    assessCredits({ limit: LIMIT, used: 40_000, remaining: 60_000 }, true, mid),
  ).toEqual({ exhausted: false, low: false, pace: false });
});

test("low is under the workstation monitor's threshold of remaining credits", () => {
  const remaining = (LIMIT * (LOW_PCT - 0.1)) / 100;
  const at = Date.UTC(2026, 11, 30);
  expect(
    assessCredits(
      { limit: LIMIT, used: LIMIT - remaining, remaining },
      true,
      at,
    ).low,
  ).toBe(true);
  expect(
    assessCredits(
      { limit: LIMIT, used: LIMIT - 7_000, remaining: 7_000 },
      true,
      at,
    ).low,
  ).toBe(false);
});

test("exhausted follows the gate and a reading with nothing left", () => {
  const reading = { limit: LIMIT, used: 1_000, remaining: 99_000 };
  expect(assessCredits(reading, false, mid).exhausted).toBe(true);
  expect(
    assessCredits({ limit: LIMIT, used: LIMIT, remaining: 0 }, true, mid)
      .exhausted,
  ).toBe(true);
});

test("pace projects the month's spend and stays quiet for its first two days", () => {
  // 14 of 31 days gone: half the limit projects ~111%, 40% projects ~89%.
  expect(
    assessCredits({ limit: LIMIT, used: 50_000, remaining: 50_000 }, true, mid)
      .pace,
  ).toBe(true);
  expect(
    assessCredits({ limit: LIMIT, used: 40_000, remaining: 60_000 }, true, mid)
      .pace,
  ).toBe(false);
  // A restart burst on the 1st projects far over, but is in the grace period.
  expect(
    assessCredits(
      { limit: LIMIT, used: 10_000, remaining: 90_000 },
      true,
      Date.UTC(2026, 11, 2),
    ).pace,
  ).toBe(false);
  expect(assessCredits({}, true, mid)).toEqual({
    exhausted: false,
    low: false,
    pace: false,
  });
});

test("posts only the verdict, with the bearer token, and never the API key", async () => {
  const { sent, fetcher } = recorder();
  const reporter = makeQuotaReporter({ url: URL_, token: TOKEN, fetcher });
  await run(
    reporter.credits({ limit: LIMIT, used: 40_000, remaining: 60_000 }, true),
  );
  expect(sent).toHaveLength(1);
  expect(sent[0].url).toBe(URL_);
  expect(sent[0].init.method).toBe("POST");
  expect(sent[0].init.redirect).toBe("error");
  expect((sent[0].init.headers as Record<string, string>).authorization).toBe(
    `Bearer ${TOKEN}`,
  );
  expect(sent[0].body).toEqual({
    kind: "coingecko-quota",
    ok: true,
    exhausted: false,
    low: false,
    pace: false,
  });
  expect(JSON.stringify(sent[0].body)).not.toContain(TOKEN);
});

test("a trip keeps the last reading's low and pace", async () => {
  const { sent, fetcher } = recorder();
  const reporter = makeQuotaReporter({ url: URL_, token: TOKEN, fetcher });
  await run(
    reporter.credits({ limit: LIMIT, used: 96_000, remaining: 4_000 }, true),
  );
  await run(reporter.exhausted);
  expect(sent.map((s) => s.body)).toEqual([
    {
      kind: "coingecko-quota",
      ok: false,
      exhausted: false,
      low: true,
      pace: true,
    },
    {
      kind: "coingecko-quota",
      ok: false,
      exhausted: true,
      low: true,
      pace: true,
    },
  ]);
});

test("does nothing without a receiver, and never fails on delivery", async () => {
  const silent = makeQuotaReporter({ url: undefined, token: TOKEN });
  await run(silent.exhausted);

  const failing = makeQuotaReporter({
    url: URL_,
    token: TOKEN,
    fetcher: () => Promise.reject(new Error("network down")),
  });
  await run(failing.exhausted);
  const refused = makeQuotaReporter({
    url: URL_,
    token: TOKEN,
    fetcher: recorder(401).fetcher,
  });
  await run(refused.credits({}, true));
});

test("the gate reports each trip once", async () => {
  const { sent, fetcher } = recorder();
  const reporter = makeQuotaReporter({ url: URL_, token: TOKEN, fetcher });
  const gate = makeCoinGeckoQuotaGate(60_000, reporter.exhausted);
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(QUOTA_REFUSAL, {
        status: 429,
        statusText: "Too Many Requests",
      }),
    )) as unknown as typeof fetch;
  const credits = coingeckoCreditsCheck(API_KEY, gate, reporter);
  const request = Effect.fail(
    new PriceSyncError({
      source: "cgk",
      operation: "test",
      cause: new Error(`429 Too Many Requests: ${QUOTA_REFUSAL}`),
    }),
  );
  await run(
    Effect.gen(function* () {
      yield* gate.guard(request, undefined);
      yield* gate.guard(request, undefined);
    }),
  );
  expect(sent.map((s) => s.body.exhausted)).toEqual([true]);
  // `/key` refused with 10006 is itself a report of exhaustion.
  await run(credits);
  expect(sent.map((s) => s.body.exhausted)).toEqual([true, true]);
});

test("a credit check reports its reading, and any other failure reports nothing", async () => {
  const { sent, fetcher } = recorder();
  const reporter = makeQuotaReporter({ url: URL_, token: TOKEN, fetcher });
  const gate = makeCoinGeckoQuotaGate();
  const requested: string[] = [];
  let status = 200;
  globalThis.fetch = ((input: string | URL) => {
    requested.push(String(input));
    return Promise.resolve(
      status === 200
        ? new Response(
            JSON.stringify({
              plan: "Analyst",
              monthly_call_credit: LIMIT,
              current_total_monthly_calls: 40_000,
              current_remaining_monthly_calls: 60_000,
            }),
          )
        : new Response("bad gateway", { status }),
    );
  }) as unknown as typeof fetch;

  await run(coingeckoCreditsCheck(API_KEY, gate, reporter));
  status = 502;
  await run(coingeckoCreditsCheck(API_KEY, gate, reporter));

  expect(requested).toHaveLength(2);
  expect(sent.map((s) => s.body.ok)).toEqual([true]);
  expect(JSON.stringify(sent.map((s) => s.body))).not.toContain(API_KEY);
});
