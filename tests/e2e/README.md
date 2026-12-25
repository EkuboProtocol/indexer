# End-to-end tests

These run the built `ekubo-indexer` binary against a fake RPC server and a disposable PostgreSQL 18, and compare what it stored with what is recorded in `expected/`. They know nothing about how the indexer is written: they start the program, serve it chains and read its database.

```sh
bun tests/e2e/run.ts blood/bin/ekubo-indexer
```

Needs Bun, Docker and `openssl`. A full run takes under half a minute.

| Option           | Meaning                                                 |
| ---------------- | ------------------------------------------------------- |
| `--only a,b`     | Run these scenarios. `forks` is the random test.        |
| `--update`       | Record results instead of comparing. Review the diff.   |
| `--forks count`  | Number of random histories (default 24)                 |
| `--seed first`   | First seed (default 1). A failure prints its seed.      |
| `--seconds each` | How long each random history keeps changing (default 5) |

## Scenarios

| Name                                    | What it covers                                                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `filters`                               | The contracts and events each of the 16 network configurations subscribes to                                            |
| `evm-events`, `starknet-events`         | Every event type and the rows, triggers and notifications it leads to. Starknet reads more than one page.               |
| `evm-unusual-events`                    | Valid events with uncommon values, each of which must be indexed without stopping the chain                             |
| `evm-events-forked`                     | A fork that removes all of those events, then the original chain again                                                  |
| `zero-seed-launch`                      | Launches, trades, fee claims and ownership transfers of a recorded local chain, on a fork and then without it           |
| `evm-limit-orders-forked-catch-up`      | Limit orders placed before the cursor, read once and correctly after a fork                                             |
| `evm-limit-orders-fork-beneath-start`   | A fork beneath the starting block, after which limit order history is read again                                        |
| `evm-reorg`                             | An empty tip, then a two-block reorg                                                                                    |
| `evm-reset`                             | Re-indexing after `reset_indexer_cursor`                                                                                |
| `evm-outage`                            | An endpoint that refuses part of a range for a while                                                                    |
| `evm-crash`                             | A kill inside a block's transaction, then a restart on another fork                                                     |
| `evm-finality-on-another-fork`          | A finalized block from a replica that is on another fork                                                                |
| `starknet-late-events`                  | An endpoint that serves new blocks before their events                                                                  |
| `starknet-events-forked`                | A fork that removes all Starknet events, then the original chain again                                                  |
| `starknet-launchy-from-start`           | Launchy coverage that starts when the cursor passes the first Launchy block                                             |
| `starknet-without-positions`            | An RPC version without event positions, which must index nothing                                                        |
| `live-eth`, `live-arb`, `live-starknet` | Recorded mainnet ranges                                                                                                 |
| `price-sync`, `monitor`                 | All price sources, and the reports both workers send                                                                    |
| `supervisor`                            | One process per chain, restarted alone, with nothing left behind on exit                                                |
| `database-tls`                          | Database certificates that must be refused                                                                              |
| `forks`                                 | Random chains that keep reorganizing, a stale and failing endpoint, and kills. The database must match the final chain. |

`forks` checks the database against the chain itself. The other expectations are recorded results. They were first recorded from the TypeScript indexer this one replaced, on 2026-12-24, and the Blood binary reproduced them exactly; `filters` and `evm-reset` were recorded from Blood. Treat any change to them as a change in behavior.
