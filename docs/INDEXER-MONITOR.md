# Indexer monitor inside the production network

Authoritative head-lag checks run in the `indexer-monitor` App
Platform worker, inside the indexer's VPC, and reach the owner by Cloudflare
email. Neither the workstation nor Paperclip is on the path, so losing either
no longer produces missed readings or false incidents. The same receiver also
probes every chain's public API and quoter from Cloudflare's edge each minute,
and takes `token-price-sync`'s CoinGecko quota verdict directly, replacing the
workstation's `public-endpoint-monitor.timer` and
`coingecko-quota-monitor.timer`. All of it shares the two Health Checks below;
no Health Check was added. The workstation-era scripts (`monitorHeadLag.ts`,
`monitorPublicEndpoints.ts`, `monitorCoinGeckoQuota.ts`)
still work for manual runs and share the same rules.

## Parts

| Part                                                                                       | Where                                          | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ekubo-indexer monitor` (TypeScript reference in `scripts/productionMonitor.ts`)           | `indexer-monitor` worker in the production VPC | Every 60 s, read `indexer_cursor` with the read-only monitor role and post a head-lag report. Two consecutive readings more than 300 s behind the database clock trigger an alert. A configured chain without a cursor counts as over threshold.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `indexer-monitor` Worker (`infra/indexer-monitor`), `indexer-monitor.ekubo.org`            | Cloudflare                                     | Accepts bearer-authenticated `POST /report`, applies it to one Durable Object, and answers the two Health Check routes below and a read-only `GET /summary` (JSON of the same state: chain names, verdicts, counters and receiver times). Times are the receiver's, so the worker's clock cannot make telemetry look fresh.                                                                                                                                                                                                                                                                                                                           |
| `indexer-monitor` Worker cron (`* * * * *`, `src/endpoints.ts`)                            | Cloudflare                                     | Requests `https://prod-api.ekubo.org/blocks/<chainId>/latest` and `https://prod-api-quoter.ekubo.org/<chainId>/health` for the 15 chains in `src/chains.ts` (10 s timeout, redirects not followed) and applies the sweep, ordered by its scheduled time. A response other than `200` with a block time is a failure. A Cloudflare `520`-`527`, timeout or network error proves nothing about the origin, as in `wallet-monitor`: it neither counts nor clears. Faults need two consecutive definitive failures; a quoter is behind when its block is over 300 s older than the API's for the same chain on two consecutive sweeps with both readings. |
| `token-price-sync` (`src/price-sync/quotaReport.ts`)                                       | App Platform worker                            | After each hourly `/key` credit check, and as soon as the quota gate trips, posts `{kind: "coingecko-quota", ok, exhausted, low, pace}` to the receiver. `exhausted`: the gate is paused after a 10006 refusal, or no credits remain; `low`: under 5% of the month's credits left; `pace`: the month's average rate projects over 95% of the limit by the reset, after the first 48 h. A `/key` check refused with 10006 reports exhaustion; any other failed check reports nothing.                                                                                                                                                                  |
| Health Checks `indexer-observed-fault` and `indexer-monitor-unavailable`, zone `ekubo.org` | Cloudflare                                     | HTTPS `GET`, expected code `200`, every 60 s from `ENAM` and `NEAS`, 5 s timeout, 2 retries, 2 consecutive failures to turn unhealthy, 1 success to recover.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Existing notification policy `Send email to moody`                                         | Cloudflare                                     | Emails the owner on each Health Check status change, so each episode produces one "unhealthy" and one "healthy" email.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Only chain names, lag verdicts, read status and the quota booleans leave the VPC.
Database errors stay in the worker logs with credentials redacted.

## What each alert means

| Route           | Unhealthy body                                       | Meaning                                                                                                                                                                          |
| --------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/observations` | `indexer-observed-fault head-lag=<chains>`           | Sustained lag. Only a successful reading clears it.                                                                                                                              |
| `/observations` | `... api-down=<chains> quoter-down=<chains>`         | The public API or a chain's quoter answered wrongly on two consecutive sweeps. Cleared by the next good answer.                                                                  |
| `/observations` | `... quoter-behind=<chains>`                         | A quoter's block was over 300 s behind the API's on two consecutive sweeps: it stopped following the database.                                                                   |
| `/observations` | `... coingecko-quota=<exhausted,low,pace>`           | The latest quota report's faults. Cleared by the next report without them.                                                                                                       |
| `/monitor`      | `indexer-monitor-unavailable head-lag=read-failing`  | The worker runs but its database read fails. Not evidence of lag.                                                                                                                |
| `/monitor`      | `... head-lag=no-report`                             | No head-lag report for 5 minutes: the worker is stopped, killed, crash-looping or cannot reach Cloudflare.                                                                       |
| `/monitor`      | `... head-lag=unconfigured:<chains>`                 | A report left out an expected chain (configuration drift).                                                                                                                       |
| `/monitor`      | `... public-endpoints=no-report`                     | No sweep for 5 minutes: the cron stopped. Armed by the first sweep.                                                                                                              |
| `/monitor`      | `... public-endpoints=unavailable:<service>/<chain>` | No definitive answer from these endpoints for 5 minutes (only Cloudflare `52x`, timeouts or network errors). Not evidence of an origin fault, but nothing vouches for it either. |
| `/monitor`      | `... coingecko-quota=no-report`                      | No quota report for 150 minutes (two missed hourly checks): `token-price-sync` is down or its `/key` check keeps failing. Armed by the first report.                             |
| either          | `indexer-monitor-state-unavailable`                  | The receiver cannot read its own state. Unknown is never reported as healthy.                                                                                                    |

The receiver expects the 15 production chains in
`infra/indexer-monitor/src/chains.ts`; `tests/indexerMonitor.test.ts` checks
that list against `HEAD_LAG_CHAINS` in `.do/app.yaml`.

Detection, estimated from the settings above and not including email delivery
time: sustained lag about 4 minutes after the head crosses 300 s (two monitor
checks plus two failed probes); a public endpoint or quoter fault about 3
minutes after it starts (two sweeps plus two failed probes); a stopped worker
about 7 minutes after its last report, and a quota fault within an hour (at once on a trip).

Use `curl -fsS https://indexer-monitor.ekubo.org/summary` for a daily health
review: it lists every chain's last head-lag verdict, each public
endpoint's last definitive answer and failure count, each quoter's lag, and the
last quota report.

## Configuration

`indexer-monitor` in `.do/app.yaml` reads two deploy secrets
(`.github/workflows/deploy.yaml`), all required by the fail-closed `envsubst`:

- `MONITOR_PG_CONNECTION_STRING`: private-network connection string of the
  existing read-only monitor role. The indexer write credential is scoped to other components.
- `MONITOR_REPORT_TOKEN`: random token, also set as the Worker secret
  `REPORT_TOKEN`.

The monitor only needs `SELECT` on `indexer_cursor`. Its read-only role is shared with other consumers.

`token-price-sync` reads `MONITOR_REPORT_URL` and `MONITOR_REPORT_TOKEN`, the
same values as `indexer-monitor`. Without them (local runs) it logs a warning
and reports nothing.

Optional: `HEAD_LAG_THRESHOLD_SECONDS` (300), `HEAD_LAG_SUSTAIN_CHECKS` (2),
`HEAD_LAG_INTERVAL_SECONDS` (60).

## Deploying the receiver

`infra/indexer-monitor` is a standalone package with its own lockfile; the
indexer's App Platform workflow does not build or deploy it. From that
directory:

```sh
npm ci
npx tsc -p .
XDG_CONFIG_HOME=$HOME/.config npx cf deploy --dry-run --profile ekubo_inc
XDG_CONFIG_HOME=$HOME/.config npx cf deploy --profile ekubo_inc   # under the production gate
```

`--mode canary` deploys `indexer-monitor-canary.ekubo.org` with its own state
and token. It expects a single chain named `canary` for head-lag alert
drills with synthetic reports that never touch production state. It has no
cron and expects no endpoints, so it never probes production; quota drills
post synthetic `coingecko-quota` reports.

## Cutover

1. Deploy the canary and two temporary Health Checks against it. Drive it with
   synthetic reports: healthy; lag on two reports then clean;
   `read_failed` then silence. Confirm one
   unhealthy and one healthy email for each episode, and the transition
   records in `cf alerting history list`.
2. Deploy the production receiver, set its token, add the deploy secrets, then
   merge so the existing workflow deploys `indexer-monitor`. Confirm healthy
   reports on all 15 chains and results matching the workstation monitors for
   the same period.
3. Disable `indexer-head-lag-monitor.timer` and remove its environment file containing
   the workstation's copy of the monitor role's credential. The role itself is
   shared with other read-only consumers and is not removed.

### Public endpoint and CoinGecko quota checks (2026-12)

1. Deploy the receiver with `cf` under the production gate. Its cron starts at
   once; `/summary` shows each chain's endpoints within two minutes.
2. Merge, so the workflow redeploys `token-price-sync` with the report
   variables. Confirm `coingecko-quota` appears in `/summary`, and both routes
   answer `200`.
3. Stop and disable `public-endpoint-monitor.timer` and
   `coingecko-quota-monitor.timer`. The quota timer's environment held a
   DigitalOcean token for the log scrape; nothing replaces it.

## Rollback

Before cutover the workstation timers keep running. If the new path misfires,
suspend its two Health Checks; the worker can be removed by reverting its
`.do/app.yaml` entry. After cutover, fix forward or redeploy the last verified
Worker or image; do not restore workstation database access as the steady
state. The App Platform `DEPLOYMENT_FAILED`, restart, CPU and memory alerts
continue to cover the worker itself.

## Residual risks

- A Cloudflare Health Check, notification or email outage at the same time as
  an indexer fault goes unreported; the existing public endpoint checks share
  that dependency.
- One email recipient. While Paperclip is down the email creates no Paperclip
  work; reconcile the episode when it is back.
- The receiver's routes are public and reveal only chain names in a fault;
  `/summary` adds receiver times, failure counts and quoter lag.
- One Health Check carries every observed fault. While any fault is open (an
  exhausted CoinGecko quota can last until the monthly reset), a second fault
  of another kind sends no new email; it shows in the check's body and in
  `/summary`. `low` sits under the 7% an on-pace month ends with, so it does
  not hold the check unhealthy every month's last week.
- An origin outage that Cloudflare reports only as `52x` or a timeout is
  reported on `/monitor` (`public-endpoints=unavailable`), not
  `/observations`.
