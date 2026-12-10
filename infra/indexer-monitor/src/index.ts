/**
 * Off-host receiver and Health Check target for the indexer monitor
 * (docs/INDEXER-MONITOR.md). Pure rules are in `status.ts`.
 *
 * Routes:
 * - `POST /report`: bearer-authenticated report from the production monitor
 *   or `token-price-sync`. Bodies are at most 16 KiB and are validated;
 *   nothing in them is echoed.
 * - `GET /observations`, `GET /monitor`: fixed-prefix text answers for the two
 *   Health Checks.
 * - `GET /summary`: read-only JSON of the same state, for health reviews.
 *
 * Cron (production only): every minute, probe each chain's public API and
 * quoter (`endpoints.ts`) and apply the sweep.
 *
 * State lives in one SQLite Durable Object so concurrent reports are applied
 * in order. A failed state read answers `503` on both routes: unknown state is
 * never reported as healthy.
 */
import { DurableObject } from "cloudflare:workers";
import { CANARY_EXPECTED, EXPECTED } from "./chains";
import { sweep } from "./endpoints";
import {
  apply,
  applySweep,
  emptyState,
  monitor,
  observations,
  parseReport,
  sameDigest,
  summary,
  type Answer,
  type Report,
  type State,
  type Sweep,
} from "./status";

const STATE_KEY = "state";
const MAX_BODY_BYTES = 16 * 1024;

interface Env {
  STATE: DurableObjectNamespace<MonitorState>;
  REPORT_TOKEN: string;
  CANARY?: string;
}

export class MonitorState extends DurableObject<Env> {
  async read(): Promise<State> {
    return (await this.ctx.storage.get<State>(STATE_KEY)) ?? emptyState();
  }

  async record(report: Report): Promise<void> {
    await this.update((state) => apply(state, report));
  }

  async recordSweep(result: Sweep): Promise<void> {
    await this.update((state) => applySweep(state, result));
  }

  private async update(change: (state: State) => State): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const state = (await txn.get<State>(STATE_KEY)) ?? emptyState();
      const next = change(state);
      if (next !== state) await txn.put(STATE_KEY, next);
    });
  }
}

function reply({ status, body }: Answer | { status: number; body: string }) {
  return new Response(`${body}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
}

async function authorized(request: Request, env: Env): Promise<boolean> {
  const header = request.headers.get("authorization") ?? "";
  if (!env.REPORT_TOKEN || !header.startsWith("Bearer ")) return false;
  const [given, expected] = await Promise.all([
    digest(header.slice(7)),
    digest(env.REPORT_TOKEN),
  ]);
  return sameDigest(given, expected);
}

async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) return undefined;
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

async function receive(request: Request, env: Env, state: MonitorStub) {
  if (!(await authorized(request, env)))
    return reply({ status: 401, body: "unauthorized" });
  const report = parseReport(await readJson(request), Date.now());
  if (!report) return reply({ status: 400, body: "invalid report" });
  await state.record(report);
  return reply({ status: 202, body: "accepted" });
}

type MonitorStub = DurableObjectStub<MonitorState>;

const expectedFor = (env: Env) => (env.CANARY ? CANARY_EXPECTED : EXPECTED);

async function status(path: string, env: Env, state: MonitorStub) {
  const expected = expectedFor(env);
  let current: State;
  try {
    current = await state.read();
  } catch {
    return reply({ status: 503, body: "indexer-monitor-state-unavailable" });
  }
  if (path === "/summary")
    return new Response(
      `${JSON.stringify(summary(current, expected, Date.now()), null, 2)}\n`,
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      },
    );
  return reply(
    path === "/observations"
      ? observations(current, expected)
      : monitor(current, expected, Date.now()),
  );
}

const STATUS_PATHS = new Set(["/observations", "/monitor", "/summary"]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const state = env.STATE.getByName("indexer");
    if (url.search) return reply({ status: 404, body: "not found" });
    if (request.method === "POST" && url.pathname === "/report")
      return receive(request, env, state);
    if (request.method === "GET" && STATUS_PATHS.has(url.pathname))
      return status(url.pathname, env, state);
    return reply({ status: 404, body: "not found" });
  },

  async scheduled(event, env) {
    const { endpointChains } = expectedFor(env);
    if (endpointChains.length === 0) return;
    // `scheduledTime` orders sweeps even if one invocation overruns the next.
    const result = await sweep(
      endpointChains,
      (url, init) => fetch(url, init),
      event.scheduledTime,
    );
    await env.STATE.getByName("indexer").recordSweep(result);
    console.log(JSON.stringify({ kind: "sweep", ...result }));
  },
} satisfies ExportedHandler<Env>;
