# Repository Guidelines

## Project Structure & Module Organization

The indexer is written in Blood (`v0.0.23`). The workspace under `blood/` holds:

- `ekubo_indexer`: the commands, the chain supervisor, and the worker that indexes one EVM or Starknet chain
- `pkg_db_stream`: the block stream, rollback guards and database writes
- `pkg_evm_core`, `pkg_evm_addons` and `pkg_starknet`: RPC reads, event filters and decoders
- `pkg_price_monitor`: token prices, head freshness and CoinGecko quota reports
- `pkg_types`: configuration, shared types and PostgreSQL helpers
- `abi` and `pg`: ABI coding, big integers and the PostgreSQL client

It builds one binary, `ekubo-indexer`. `.do/app.yaml` runs it as three workers: `indexer` (`supervisor`, one child process per chain), `indexer-monitor` (`monitor`, with a read-only database role) and `token-price-sync` (`price-sync`), plus the `run-migrations` `PRE_DEPLOY` job (`migrate`).

SQL migrations under `migrations/` execute in order and must remain byte-identical once applied. The off-host Cloudflare monitor Worker lives in `infra/indexer-monitor/`, and `.github/workflows/pg-dump.yaml` dumps PostgreSQL every night.

TypeScript remains only where Blood does not run: that Worker, the tests in `tests/`, and the lint wrapper in `scripts/lint.ts`. Do not add indexer logic or operator tools in TypeScript.

## Build, Test, and Development Commands

Install Blood as `.github/workflows/test.yaml` does, and run its commands from `blood/`.

- `blood check --all-errors`: typecheck.
- `blood test --release --all-reaching`: unit tests, in `blood/*/src/*_tests.blood`.
- `blood build --release ekubo_indexer.main -o bin/ekubo-indexer`: build the binary.
- `bun tests/e2e/run.ts blood/bin/ekubo-indexer`: run that binary against recorded chains and PostgreSQL 18. Needs Docker. See `tests/e2e/README.md`.
- `bun run test`: migration and monitor Worker tests, on in-memory PGlite.
- `blood/bin/ekubo-indexer evm` (or `starknet`), from the repository root: run one chain. Set `NETWORK`, `PG_CONNECTION_STRING` and the RPC URL.
- `blood/bin/ekubo-indexer migrate`: apply `migrations/` to `PG_CONNECTION_STRING`.

## Testing Guidelines

Decoder, stream and configuration logic is tested in Blood. Anything that depends on what reaches the database belongs in a scenario under `tests/e2e/`. SQL functions, triggers and views are tested in `tests/migrations/*.test.ts`: create a database through `tests/helpers/db.ts`, seed the minimum, and assert deterministic results. Cover every change to a migration, processor or the stream.

## Commit & Pull Request Guidelines

Commits follow short, action-oriented summaries (see `git log`, e.g. `increase number of depths to compute`), optionally referencing PR numbers inline (`cross chain indexer (#30)`). Rebase or squash to keep history linear. Pull requests should describe intent, note schema or protocol impacts, link tracking issues, and document how to validate the change. Confirm tests and migrations were run in the PR body or checklist.

## Environment & Deployment Tips

The binary loads cascading `.env` files (`blood/pkg_types/src/env_config.blood`): `.env`, `.env.<networkType>`, `.env.<networkType>.<network>`, plus optional `.local` overrides. Keep secrets in untracked `.local` files. Production deployments rely on the Docker image described in `Dockerfile`/`README.md`, the DigitalOcean App spec in `.do/app.yaml`, and nightly Postgres dumps from `.github/workflows/pg-dump.yaml` for rapid restores. To load one into a local database non-interactively, follow "Restoring a dump from the command line" in the README; it covers finding the newest artifact with `gh`, the restore flags, and why `pg_restore`'s exit code cannot be used to judge success. Token metadata is owned and synchronized by the `EkuboProtocol/default-tokens` repository.

## Breaking Change Documentation

Any deployment that requires manual intervention or alters the database schema must be recorded in the README’s breaking changelog section. Include the date, affected networks, necessary operator actions, and downstream compatibility notes so future contributors know how to prepare for rollouts.

## Checks

- Run `bun run format:check` (`bun run format` fixes it), `bun run lint`,
  `bun run typecheck` and `bun run test` before considering a change done. CI
  runs them on every push, with the unit tests split across four parallel jobs,
  next to the Blood typecheck, tests, build and end-to-end run.
  Bun strips types without checking them, so the typecheck is the only thing
  that catches a type error.
- Formatting is oxfmt (`.oxfmtrc.json`). `migrations/` is not formatted: applied
  migrations must stay byte-identical.
- `tsconfig.json` is a solution file: `tsconfig.app.json` covers `tests/` and
  `tsconfig.lint.json` covers `scripts/lint.ts`. The typecheck (TypeScript 7,
  `tsc -b`) and the type-aware lint rules use these projects. The monitor Worker
  has its own `tsconfig.json`.

## Complexity and lint policy

- Lint is oxlint (`.oxlintrc.json`), run through `scripts/lint.ts`. It enforces
  `complexity`, capped at 10 per function, and the type-aware rules from
  typescript-eslint's recommended-type-checked set, which oxlint runs through
  `oxlint-tsgolint`. Warnings fail too.
- Violations of the type-aware rules that existed when they were introduced are
  recorded in `lint-suppressions.json` as file → rule → count. A new violation
  fails, and so does a recorded count higher than the file needs: after fixing
  one, run `bun run lint:prune` and commit the file. Never raise a count.
- Any new disable needs a reason on the same line. Otherwise, split the function.
