/**
 * The public endpoint probe the Worker's cron runs every minute
 * (docs/INDEXER-MONITOR.md). It replaces the workstation's
 * `monitorPublicEndpoints.ts` and asks the same two things of each chain,
 * from Cloudflare's edge rather than from one desktop:
 *
 * - `api`: the public API's latest indexed block, `GET /blocks/<chainId>/latest`.
 * - `quoter`: that chain's quoter service, `GET /<chainId>/health`.
 *
 * Streaks and verdicts are `status.ts`'s; this file only turns responses into
 * outcomes. Kept free of Cloudflare types so it can be tested with Bun.
 */
import type { EndpointChain, ProbeResult, Service, Sweep } from "./status";

export const API_ORIGIN = "https://prod-api.ekubo.org";
export const QUOTER_ORIGIN = "https://prod-api-quoter.ekubo.org";
export const PROBE_TIMEOUT_MS = 10_000;

export const SERVICES: readonly Service[] = ["api", "quoter"];

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export function endpointUrl(service: Service, chainId: string): string {
  return service === "api"
    ? `${API_ORIGIN}/blocks/${chainId}/latest`
    : `${QUOTER_ORIGIN}/${chainId}/health`;
}

function readJson(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The reported block time in seconds: the API's `timestamp` is an ISO date, the
 * quoter's `latest_block_timestamp` is unix seconds. Null when the body does not
 * carry a usable one. Same rule as `scripts/publicEndpointRules.ts`.
 */
export function blockTimeOf(service: Service, body: string): number | null {
  const json = readJson(body);
  if (service === "api") {
    const at =
      typeof json?.timestamp === "string" ? Date.parse(json.timestamp) : NaN;
    return Number.isFinite(at) && typeof json?.number === "number"
      ? at / 1000
      : null;
  }
  const seconds = json?.latest_block_timestamp;
  return typeof seconds === "number" && seconds > 0 ? seconds : null;
}

/** Cloudflare's own gateway errors do not prove what the origin answered. */
export const isEdgeError = (status: number) => status >= 520 && status <= 527;

export function classify(
  service: Service,
  status: number,
  body: string,
): ProbeResult {
  if (isEdgeError(status)) return { outcome: "unavailable" };
  if (status !== 200) return { outcome: "down", status };
  const blockTime = blockTimeOf(service, body);
  return blockTime === null
    ? { outcome: "down", status }
    : { outcome: "ok", blockTime };
}

export async function probe(
  service: Service,
  chainId: string,
  fetcher: Fetcher,
): Promise<ProbeResult> {
  try {
    const response = await fetcher(endpointUrl(service, chainId), {
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return classify(service, response.status, await response.text());
  } catch {
    // A timeout or network error is not evidence either way, as in the
    // wallet monitor. Sustained silence shows up on `/monitor` instead.
    return { outcome: "unavailable" };
  }
}

export async function sweep(
  chains: readonly EndpointChain[],
  fetcher: Fetcher,
  at: number,
): Promise<Sweep> {
  const entries = await Promise.all(
    chains.map(async ({ chainId }) => {
      const [api, quoter] = await Promise.all(
        SERVICES.map((service) => probe(service, chainId, fetcher)),
      );
      return [chainId, { api, quoter }] as const;
    }),
  );
  return { at, chains: Object.fromEntries(entries) };
}
