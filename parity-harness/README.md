# Ekubo Indexer Differential Parity Harness

Side-by-side PostgreSQL 18 differential verification suite comparing the Bun TypeScript reference indexer against the Blood (`ekubo-indexer`) binary across every table, row, column, `LISTEN`/`NOTIFY` notification, and off-host monitor HTTP report.

## Running

### Verify Bun TS baseline only

```bash
bun parity-harness/run.ts --ts-only
```

### Run full differential parity against Blood binary

```bash
bun parity-harness/run.ts --blood-bin /home/moody/Work/ekubo/indexer/blood/bin/ekubo-indexer
```

### Options

- `--ts-only`: Run all scenarios against Bun TS on ephemeral `postgres:18` and assert expected tables, row counts, notifications, and reports.
- `--blood-bin <path>`: Run both Bun TS (`ekubo-parity-pg-ts-*`) and Blood (`ekubo-parity-pg-blood-*`) side-by-side and assert **zero diffs**.
- `--scenarios A,B,C,D,E,F,G,H,I`: Run a subset of scenarios (default: all).
- `--keep-containers`: Leave the ephemeral Docker containers running for inspection.

## Blood Binary CLI & Env Contract

The harness invokes `<blood-bin>` with these subcommands and matching environment variables:

- `<blood-bin> migrate` with `PG_CONNECTION_STRING`
- `<blood-bin> evm` with `PG_CONNECTION_STRING`, `EVM_RPC_URL` (comma-separated in Scenario C), and contract address env vars
- `<blood-bin> starknet` with `PG_CONNECTION_STRING`, `STARKNET_RPC_URL`, and contract address env vars
- `<blood-bin> price-sync --once` with `PG_CONNECTION_STRING`, `EKUBO_QUOTER_URL`, `COINGECKO_BASE_URL`, `SUSHISWAP_API_BASE_URL`, `CHAINLINK_TOKEN_PRICE_CONFIG`, `COINGECKO_API_KEY`, `MONITOR_REPORT_URL`, `MONITOR_REPORT_TOKEN`
- `<blood-bin> monitor --once` with `MONITOR_PG_CONNECTION_STRING`, `HEAD_LAG_CHAINS`, `MONITOR_REPORT_URL`, `MONITOR_REPORT_TOKEN`

> Note: Unmodified Bun TS hardcodes `https://pro-api.coingecko.com/api/v3` and `https://api.sushi.com` inside `src/price-sync/fetchers/{coingecko,sushiswap}.ts`. The harness injects `parity-harness/fetchRedirectPreload.ts` via `bun --preload` exclusively for the TS subprocess so zero files under `src/` are modified. Blood reads `COINGECKO_BASE_URL` and `SUSHISWAP_API_BASE_URL` directly.

## Scenarios

Use `--scenarios I` to exercise a replica catching up between reconciliation and finality confirmation. The first branch ends at empty block 103. A new finalized block at 102 belongs to the replacement branch. Both workers must store the replacement swaps at 102 and 104 before the test can pass.

Run `--scenarios H` to test interrupted transactions independently on both workers.
The fixture kills each process while a block is waiting to update its cursor, verifies that the transaction disappeared, then restarts on a replacement fork. It checks replay of a partial block after an empty height and verifies that a stale finalized height cannot lower the database watermark on restart.

- **A — EVM Mainnet V2 + V3 + MEVCapture v2.1 + LimitOrders + ZeroSeedLaunch**: Exercises every V2/V3 log processor, LimitOrders startup catch-up + live `SetBatch`/`Take`, MEVCapture v2.1 `eth_call` pinned to `blockHash` + `AnchorGateFailed` + swap surcharges, and ZeroSeedLaunch frozen `853b608` metadata + discovered `LaunchToken` mints/transfers/approvals.
- **B — Empty Block Advancement, Finality & 2-Block Reorg**: Indexes blocks `100..103` (empty block `103` writes no `blocks` row, emits `NOTIFY blocks`), finalizes `101`, then triggers a 2-block reorg at `102..103` with new head `104`, verifying `blocks_delete` notifications, `fork_counter` bump, and converged state.
- **C — StickyRpc 503 Failover**: Primary returns HTTP 503 on block `201`; verifies failover to secondary without dropping or duplicating events.
- **D1 — Starknet v0.10 Full Suite + Launchy**: Paginated `starknet_getEvents` with `continuation_token`, leading-zero-stripped `block_hash` (`canonicalFelt`), all Starknet processors, and Launchy (`tests/fixtures/launchy/mainnet.json`).
- **D2 — Starknet v0.9 Missing-Index Refusal**: Omits `transaction_index`/`event_index` and verifies both TS and Blood exit non-zero without writing corrupt blocks.
- **E1 — `token-price-sync`**: Covers `cl1` (including `excludeTokens`), `qp1`, `cg1`, `cgn`, `ss1`, `em1`, `bm1`, and `POST /report` `coingecko-quota`.
- **E2 — `indexer-monitor`**: Covers `head-lag` (`mainnet` ok, `opt-mainnet` lagging).
