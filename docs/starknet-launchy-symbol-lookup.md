# Starknet Launchy symbol lookup

Migration `00149_starknet_launchy_symbol_lookup` follows the existing capture
migration (`00148`). The view returns `(chain_id, token_address, token_symbol)`
from creation events. A candidate is not proof of a canonical launch. The API
joins by chain and address to `starknet_launchy_origin_v1` and applies its
existing class and visibility rules before returning a token. No token,
coverage, capture, or pool readiness records are written by this migration.
It is not a dependency of the trading release.

## Backend preflight and release order

1. On the intended primary, confirm migration 148 is recorded under its capture
   name, 149 is unused, and `pg_trgm` is available and permitted. If it is not
   already installed, the migration role needs permission to install this
   trusted extension. The migration role must own the Launchy event table (or
   have equivalent DDL authority). Verify that its search path resolves the
   intended schema and the extension's `gin_trgm_ops` operator class.
2. Check the event ledger's size, long-lived write transactions, indexer lag and
   the acceptable writer stall on a representative clone. `ekubo-indexer migrate`
   uses a transaction. The plain `CREATE INDEX` takes a `ShareLock` through
   commit: reads can continue, but writes to the ledger can queue even while
   the migration waits for an older writer. The 5-second `lock_timeout` bounds
   each lock acquisition, not the build or commit. Stop and review a timeout;
   do not raise the limit to force it through.
3. Under the backend production release gate, run the migration only if that
   lock budget is acceptable. Confirm one ledger row for 149, a ready and valid
   GIN index, and unchanged coverage/readiness. On the API read endpoint (and
   replicas, if used), confirm schema `USAGE`, `SELECT` on the new candidate
   view and existing origin/metadata reads, and `EXECUTE` on
   `starknet_launchy_short_string_v1(numeric)` if default execute grants are
   restricted. The reader does not need direct access to Launchy event rows.
4. Only then publish the API reader. Smoke-test ordinary search, opt-in hit,
   miss and pagination, and exact-address lookup. Confirm independently hidden
   tokens remain hidden and newly discovered addresses stay out of defaults.

If the target cannot tolerate the write stall, **do not run 149 as written**.
Before 149 is applied anywhere that must retain it, prepare and rehearse a
separate backend-owned release: stage the extension and exact decoder, build
this exact partial expression index with `CREATE INDEX CONCURRENTLY` from a
standalone session outside any transaction block, and verify its definition,
validity and readiness. Use a revised transactional finalizer to verify and
adopt those exact objects and record 149 while creating the view. Do not simply
prebuild and then run this migration (it creates the function and index), and
never silently accept an invalid index by name. If the concurrent build fails,
inspect and clear the invalid artifact before retrying.

## Rollback

Roll back the API first and confirm no serving reader depends on the candidate
view. Leave the additive schema and 149 ledger record in place by default; an
older binary does not depend on them. If schema removal is necessary, use a
separately reviewed forward migration after readers are drained: remove the
candidate view, then the symbol index, then the decoder. Do not edit the ledger
or roll back 148. Leave `pg_trgm` installed unless all dependencies have been
checked and its removal is independently approved.
