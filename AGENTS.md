# Repository Guidelines

## Project Structure & Module Organization

The production native Blood (`v0.0.19`) workspace lives under `blood/` (`ekubo_indexer`, `pkg_types`, `pkg_db_stream`, `pkg_evm_core`, `pkg_evm_addons`, `pkg_starknet`, `pkg_price_monitor`, `abi`, and `pg`), building a single PGO-optimized binary (`ekubo-indexer`) deployed across three DigitalOcean App Platform containers in `.do/app.yaml`: `indexer` (`ekubo-indexer supervisor`, spawning an isolated child OS process per chain with in-process restart durability), `indexer-monitor` (`ekubo-indexer monitor`, read-only DB role), and `token-price-sync` (`ekubo-indexer price-sync`), plus the `run-migrations` `PRE_DEPLOY` job (`ekubo-indexer migrate`).

TypeScript reference entrypoints `src/evm.ts` and `src/starknet.ts` orchestrate network-specific processors from `src/evm` and `src/starknet`, with shared utilities in `src/_shared` and runtime logic in `src/runtime.ts`, retained alongside `parity-harness/` as the side-by-side differential oracle and for operator tooling under `scripts/`. The independently scheduled TS token-price baseline lives in `src/price-sync`. Configuration bootstraps in `src/config.ts` (mirrored by `blood/pkg_types/src/env_config.blood`), which layers `.env` files per network. SQL migrations under `migrations/` execute sequentially and must remain byte-identical once applied. Tests live in `blood/*/src/*_tests.blood`, next to focused TS modules, or in `tests/migrations/*.test.ts`. The off-host Cloudflare monitor Worker lives in `infra/indexer-monitor/`, and automated Postgres dumps are handled via `.github/workflows/pg-dump.yaml`.

## Build, Test, and Development Commands

- `bun run eth:mainnet` (or any other `<chain>:mainnet` script): run the EVM indexer for the selected network; ensure database and RPC env vars are present.
- `bun run starknet:mainnet`: start the Starknet indexer with the same environment requirements.
- `bun run migrate` (or `bun scripts/migrate.ts`): apply `migrations/` against the configured Postgres instance locally; the production Docker image runs `ekubo-indexer migrate`.
- `bun run sync-token-prices`: start the long-running price-sync process.
- `bun test`: run the Bun test suite (backed by in-memory PGlite) to validate migrations and helpers.

## Coding Style & Naming Conventions

Use TypeScript with ESM syntax and two-space indentation. Prefer named exports and colocate modules with their network-specific logic. Functions and variables follow `camelCase`; types and interfaces use `PascalCase`. Surface shared helpers through `src/_shared`, and expose configuration via typed accessors in `env.d.ts` rather than direct `process.env` reads inside feature code. Keep logger usage structured and consistent.

## Testing Guidelines

Bun's built-in test runner drives the suite; add new cases under `tests/migrations` (or peers) using the `*.test.ts` suffix. Stand up temporary databases through `tests/helpers/db.ts`, seed the minimal fixtures, and assert deterministic SQL results. Run `bun test` before opening a PR, and include regression coverage when extending migrations or processors.

## Commit & Pull Request Guidelines

Commits follow short, action-oriented summaries (see `git log`, e.g. `increase number of depths to compute`), optionally referencing PR numbers inline (`cross chain indexer (#30)`). Rebase or squash to keep history linear. Pull requests should describe intent, note schema or protocol impacts, link tracking issues, and document how to validate the change. Confirm tests and migrations were run in the PR body or checklist.

## Environment & Deployment Tips

`src/config.ts` loads cascading `.env` files: `.env`, `.env.<networkType>`, `.env.<networkType>.<network>`, plus optional `.local` overrides. Keep secrets in untracked `.local` files. Production deployments rely on the Docker image described in `Dockerfile`/`README.md`, the DigitalOcean App spec in `.do/app.yaml`, and nightly Postgres dumps from `.github/workflows/pg-dump.yaml` for rapid restores. To load one into a local database non-interactively, follow "Restoring a dump from the command line" in the README; it covers finding the newest artifact with `gh`, the restore flags, and why `pg_restore`'s exit code cannot be used to judge success. Token metadata is owned and synchronized by the `EkuboProtocol/default-tokens` repository. Align local env vars with the DO spec, and prefer `bun` commands for any long-running workers or one-off scripts.

## Breaking Change Documentation

Any deployment that requires manual intervention or alters the database schema must be recorded in the README’s breaking changelog section. Include the date, affected networks, necessary operator actions, and downstream compatibility notes so future contributors know how to prepare for rollouts.

## Checks

- Run `bun run format:check` (`bun run format` fixes it), `bun run lint`,
  `bun run typecheck` and `bun run test` before considering a change done. CI
  runs them on every push, with the unit tests split across four parallel jobs.
  Bun strips types without checking them, so the typecheck is the only thing
  that catches a type error.
- Formatting is oxfmt (`.oxfmtrc.json`). `migrations/` is not formatted: applied
  migrations must stay byte-identical.
- `tsconfig.json` is a solution file: `tsconfig.app.json` covers `src/`,
  `scripts/` and `tests/`, and `tsconfig.lint.json` covers `scripts/lint.ts`. The
  typecheck (TypeScript 7, `tsc -b`) and the type-aware lint rules use these
  projects, so a new directory of TypeScript needs to be in one.

## Complexity and lint policy

- Lint is oxlint (`.oxlintrc.json`), run through `scripts/lint.ts`. It enforces
  `complexity`, capped at 10 per function, and the type-aware rules from
  typescript-eslint's recommended-type-checked set, which oxlint runs through
  `oxlint-tsgolint`. Warnings fail too.
- Violations of the type-aware rules that existed when they were introduced are
  recorded in `lint-suppressions.json` as file → rule → count. A new violation
  fails, and so does a recorded count higher than the file needs: after fixing
  one, run `bun run lint:prune` and commit the file. Never raise a count.
- One exemption exists: the stream loop in `src/runtime.ts`. Three of its switch arms
  reassign `currentCursor` and the retry loop reads it again after a failure, so
  splitting the arms out means threading that reassignment back through every return
  path — and there is no test coverage over that loop to catch a mistake. Getting the
  cursor wrong means reprocessing blocks or silently skipping them. Extract the arms
  when the loop is being reworked for other reasons, behind tests.
- Any new disable needs a reason on the same line. Otherwise, split the function.
