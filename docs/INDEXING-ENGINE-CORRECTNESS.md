# Indexing engine correctness

Reviewed on 2026-12-24 against baseline `963c556`, and revised the same day when the engine stopped re-reading blocks below its cursor. The scope ends at the handoff of matching records to the block transaction. It includes stream and cursor recovery, EVM log selection and Starknet pagination. Processor semantics, pricing and a retrospective reconciliation of production tables are outside this review.

## What the cursor guarantees

Let B be the configured starting cursor, C the committed cursor and H its hash. Assume a correct initial prefix through B or a previously valid checkpoint. For a fixed filter configuration, the intended invariant is that the database represents every matching event in (B, C] on the ancestry of H. Each covered height has either a processed block or no matching event. Only event-bearing heights need a `blocks` row. A cursor and head record cover the empty suffix.

The invariant concerns a specific branch. A committed tip can become an orphan immediately after verification. Under the assumptions below the next successful reconciliation detects a changed prefix, rewinds and replays it. For any finite sequence of forks above irreversible history, each height that eventually stabilizes is eventually covered if the worker can keep making progress. Neither permanent RPC failure nor an infinitely changing history permits a catch-up deadline.

**A successful but incomplete response breaks the guarantee.** Suppose an endpoint returns a valid empty array for a block that contains one matching event. The enclosing headers can all be correct. The worker advances and does not see that event again. A truly empty block produces the same observations. Header checks cannot prove completeness. The engine relies on assumption 3 instead of re-reading, except for new Starknet blocks, whose headers state how many events they hold. No conclusion about historical gaps follows from these tests.

## Shared engine and scope

The deployed App Platform supervisor runs one native Blood worker per chain. EVM and Starknet share [one loop](../blood/ekubo_indexer/src/chain_worker.blood), [block reads](../blood/ekubo_indexer/src/chain_rpc.blood), [stream state](../blood/pkg_db_stream/src/block_stream.blood), [cursor persistence](../blood/pkg_db_stream/src/dao_cursor.blood), [rollback guards](../blood/pkg_db_stream/src/rollback_guard.blood) and [RPC record checks](../blood/pkg_types/src/rpc_records.blood). Only two things differ: how a range of events is read ([EVM](../blood/pkg_evm_core/src/log_stream.blood), [Starknet](../blood/pkg_starknet/src/starknet_stream.blood)) and which rows a block writes ([EVM](../blood/ekubo_indexer/src/evm_source.blood), [Starknet](../blood/ekubo_indexer/src/starknet_source.blood)).

CI and the deployment gate run the built binary through the [end-to-end tests](../tests/e2e/README.md). Until 2026-12-24 a TypeScript implementation served as a second opinion. Its results are now the recorded expectations of those tests.

## Required assumptions and how they were checked

1. **Identity and ancestry.** The endpoint serves the configured chain. A height and hash identify immutable block contents and a unique parent history. A successful canonical lookup for a number returns that number. The chain ID is checked before anything else is used. Chain IDs, consecutive parent links and repeated numbered reads were sampled below. No full header chain is downloaded.
2. **One view per accepted range.** When the ending hash agrees before and after a read, successful intermediate lookups, address batches, split ranges and pages belong to its ancestry, including empty results. A change must be visible to the checks or cause an error. This excludes an invisible A → B → A switch inside one endpoint. Between turns, the endpoint's replicas may disagree on any reversible suffix. The hash-pinned comparisons below support this assumption for the sample. They cannot establish cache consistency during an actual fork. The same consistency is needed for finality verification: a finalized block and a cursor that both match by number, read one after the other, must be on one branch.
3. **Range completeness.** Successful [EVM log queries](https://www.alchemy.com/docs/chains/ethereum/ethereum-api-endpoints/eth-get-logs) return all matching records in the inclusive interval or a detectable failure. A silently applied result cap must be exactly 10,000 logs. Normal empty results are authoritative. Address discovery must include the discovery block, and the configured start must precede the first needed record. The split, block-hash and receipt comparisons below are spot checks. Unknown caps and arbitrary omissions remain unobservable. On Starknet the assumption does not hold at the head: from 2026-12-24 to 2026-12-25, 72 of about 16,400 blocks with events were served with none while they were new. The [read](../blood/pkg_starknet/src/starknet_stream.blood) therefore counts every event of the newest 10,000 blocks against `event_count` in their headers. The same comparison found no omission on Ethereum, Base and Arbitrum.
4. **Starknet pagination.** [Event pages](https://www.alchemy.com/docs/chains/starknet/starknet-api-endpoints/starknet-get-events) with an unchanged filter and end hash collectively enumerate every matching event. Each nonterminal token advances the same listing, even behind a load balancer. Termination means the listing is complete. The [v0.10 schema](https://github.com/starkware-libs/starknet-specs/blob/v0.10.0/api/starknet_api_openrpc.json) supplies transaction and event positions. The two-page experiment below checked a real token, ordering and fields. A failed read restarts the listing.
5. **Finality.** On each EVM network listed below, using `finalized` as a recovery landing requires that the reported hash and its ancestors remain irreversible. On Starknet the corresponding tag is `l1_accepted`. Replicas may lag or return an older prefix. A later usable canonical view must contain the accepted finalized history. `safe` and `latest` carry no such assumption. Repeated tag reads checked availability and short-term agreement. A supported tag, particularly one equal to the latest height, does not establish a chain's settlement policy. A conflicting irreversible history requires intervention.
6. **Recoverability and progress.** Missing blocks, timeouts, errors and stale snapshots can recur arbitrarily often without authorizing progress over the failure. Eventually the worker needs a stable view covering its cursor, available historical headers, enough capacity to drain the backlog and a range small enough to serve. The normal provider outage budget is ten minutes of consecutive failures before exit. Startup can retry under supervision. Null heads can cause waiting with no advance. Future-height reads and the outage fixtures below exercise these paths. No live outage or reorg was induced.
7. **Storage and configuration.** A per-chain writer lock, PostgreSQL atomic commits and rollback cascades work as configured. Processors either complete the full planned work or fail the transaction. The configured filter set and indexing boundary describe the required history, positions fit the database fields, and operator rollback limits permit the necessary rewind. A blocked rollback stops progress. The `evm-crash` scenario tests atomicity and restart on disposable PostgreSQL 18 databases. Alchemy cannot verify a database assumption.

## Alchemy observations

Read-only checks on 2026-12-24 around 13:17–13:19 UTC used the indexer's existing configured Alchemy access. The table records one sample per deployed mainnet. F is the first finalized height. These were diagnostic queries against Alchemy.

For each EVM row, `eth_chainId` returned the listed ID. `eth_getBlockByNumber` supplied the three tags and numbered headers. F matched its tag on reread, its parent matched F−1, a second finalized read never went backwards, and a height one million above the sampled latest returned null. Polygon's `safe` query returned error −32000. No indexing decision uses that tag.

The address column counts `eth_getLogs` results for [F−1, F] using USDC on Ethereum and the Ekubo Core address on the other networks. Every query equalled the concatenation of the two individual heights. Each F result also equalled the query pinned to its block hash. The Transfer column counts a separate single-height query at F using the ERC Transfer topic without an address restriction. On all 13 nonempty samples, the numbered and hash-pinned records agreed, every log had the expected block identity and no removal flag, and matching logs for the first transaction agreed with `eth_getTransactionReceipt` on block hash, log index, address, topics and data. MegaETH's empty sample provided no transaction for that comparison.

| Network            | Chain ID |    Latest |      Safe |         F | Address logs | Transfer logs |
| ------------------ | -------: | --------: | --------: | --------: | -----------: | ------------: |
| eth-mainnet        |        1 |  26700475 |  26700413 |  26700381 |          243 |           690 |
| base-mainnet       |     8453 |  74639286 |  74639130 |  74633375 |            0 |            28 |
| robinhood-mainnet  |     4663 | 145659661 | 145652230 | 145648217 |            0 |            15 |
| arb-mainnet        |    42161 | 536293553 | 536290411 | 536288818 |            0 |             1 |
| opt-mainnet        |       10 | 161259733 | 161259705 | 161259142 |            0 |            17 |
| bnb-mainnet        |       56 | 141223193 | 141223192 | 141223192 |            0 |           591 |
| gnosis-mainnet     |      100 |  49954012 |  49953990 |  49953975 |            0 |            32 |
| unichain-mainnet   |      130 |  67369897 |  67369701 |  67368621 |            0 |             8 |
| polygon-mainnet    |      137 |  99608487 |     error |  99608485 |            0 |           141 |
| monad-mainnet      |      143 | 133596750 | 133596750 | 133596750 |            0 |            21 |
| worldchain-mainnet |      480 |  39391314 |  39391124 |  39390879 |            0 |             9 |
| megaeth-mainnet    |     4326 |  35321261 |  35321033 |  35319484 |            0 |             0 |
| ink-mainnet        |    57073 |  64619865 |  64619670 |  64618924 |            0 |            10 |
| elysium-mainnet    |    99901 |  30611696 |  30601076 |  30601076 |            0 |             2 |

Alchemy calls the BSC network `bnb-mainnet` (chain 56). The filters used for the address comparison were `0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` on Ethereum and `0x00000000000014aa86c5d3c41765bb24e11bd701` elsewhere. Empty comparisons exercise range handling but provide little evidence of completeness.

On Starknet, `starknet_chainId` returned `SN_MAIN` (23448594291968334). `starknet_getBlockWithTxHashes` returned latest 20007323 and `l1_accepted` 20004928 with status `ACCEPTED_ON_L1`. Its parent matched 20004927, its numbered reread matched, and a second accepted height did not regress. A future height returned RPC error 24. At 20004928, `starknet_getEvents` used a numeric lower bound and the accepted hash as the inclusive upper bound. Chunk size 1 gave two one-event pages in the same order as one page at size 3. Both events included the expected hash, block number, transaction index and event index. The terminal page of the larger query omitted the token or returned null.

### Reads at and past the head

Checked on 2026-12-24 with an Alchemy key, on all 14 EVM mainnets, with an unrestricted Transfer topic filter so that ranges were not empty.

- **A range ending past the head is refused.** Every network answered `eth_getLogs` with error -32602, "block range extends beyond current head block", for a range that spans the head and for one entirely above it. The two public endpoints that served as a fallback until that day refuse as well: `rpc-gel.inkonchain.com` with the same error and `rpc.elysium.kinetiq.xyz` with -32000, "invalid block range params". Alchemy's `eth_getLogs` page does not document this. A log index that knows it is behind therefore fails the read instead of shortening it.
- **No short read was observed at the tip.** A probe repeated the stream's own order (latest header, range read, header recheck) and read each accepted range again at least 25 seconds later. None of 3,041 accepted reads had missed a log, 1,604 of them on BNB Chain, Monad and Polygon, where `finalized` was 1 to 5 blocks behind `latest`. This bounds the rate at roughly one in a thousand reads. It does not show that it is zero.
- **Large results were complete.** Reads of 5,000 blocks on Arbitrum (27,549 logs) and Robinhood (17,864), and of 200 to 1,000 blocks on Base, BNB Chain, Polygon and Monad, were identical to the concatenation of five smaller reads. None was cut at 10,000.
- **Monad answers an unknown block hash with an empty array.** Other networks return an error. The stream queries by number, so this does not affect it. A hash-pinned read would not be safe there.

## Why a successful step preserves coverage

1. **Start.** Delete stored blocks above the cursor once. From then on only a transaction that also moves the cursor adds or removes blocks, so a stored block at or below the cursor always has everything beneath it.
2. **Plan.** Read from C+1 to the head, clipped to the configured span and any prior failed end. While the head is more than a whole range away, the last one seen is used again: it only decides where a range ends, and that block is read and verified by itself. Wait if the head is below C. A head with C's number and hash proves there is nothing new. A head with C's number and another hash goes straight to recovery.
3. **Read and verify.** Obtain the end header and collect all records, checking range membership, positions, ordering and hashes. Verify the cursor hash, then read the end header again. For a one-block range the end header's parent hash is the cursor check. Starknet pins its upper bound by hash.
4. **Resolve disagreement before extending.** A different cursor hash means part of the saved suffix was replaced. Walk stored event blocks and the confirmed finalized block from the highest down, verifying each by number. The first match commits to everything beneath it. A missing checkpoint is a failed read. With none stored, use the trusted initial boundary.
5. **Commit.** Publish only a verified snapshot, in order. A block transaction includes its event writes and an update conditional on the expected old cursor and hash. Empty intervening heights are covered by that same range. A trailing empty height gets its own checkpoint. A rollback removes the suffix and records the landing cursor in one transaction. It also clears any now-unreachable finality and head metadata. Failure before commit leaves the previous prefix. Failure after commit resumes from the new prefix.
6. **Repeat.** A fork just after verification may temporarily leave a coherent old prefix. If it affects a committed height, that cursor hash cannot match the replacement ancestry, so the next step recovers. If it affects only heights above the cursor, they have not been read yet. Inductively the worker either retains a covered prefix, rewinds to one, or extends it. The argument requires a previously valid prefix. It cannot repair arbitrary old corruption.

### What the engine does not repair

Earlier versions read about two minutes of blocks again on every poll and compared them with what was stored. That could repair one case: a successful answer that was silently short, if a later answer inside those two minutes was complete. Ethereum block 25739240 was lost this way in an earlier stream, to a provider whose log index trailed its head for one read (EKU-272). It could not repair a short answer during catch-up or one that stayed short.

The re-read was removed on 2026-12-24 because the endpoints in use refuse a range beyond their head instead of shortening it, and none of 3,041 reads at the tip was short (see above). Before changing the provider, check that the new one does the same.

## Scenarios and tests

| Scenario                                  | Outcome and regression coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fork at the tip, including an empty tip   | The cursor hash detects a replacement even when the old tip had no row. `evm-reorg` replaces 102–103 and advances through 104. `evm-events-forked` replaces blocks holding every event type with empty ones, then brings the originals back.                                                                                                                                                                                                                                                                  |
| Deep fork and a second fork during replay | The stored-history walk has no depth limit above confirmed finality. `forks` and the [stream tests](../blood/pkg_db_stream/src/pkg_db_stream_tests.blood) exercise consecutive forks.                                                                                                                                                                                                                                                                                                                         |
| Restart on a fork or a stale replica      | Verify the saved cursor before reading. Wait when latest is lower. A missing hash requires verified history. `evm-crash` restarts on another fork, and `forks` restarts workers at random.                                                                                                                                                                                                                                                                                                                    |
| Crash mid-batch                           | `evm-crash` blocks the cursor update inside the block 102 transaction and kills the worker. The database keeps cursor 101, no block at or above 102 and no partial swap. The restart processes replacement 102, empty 103 and 104. `supervisor` exercises supervisor restart and lock release.                                                                                                                                                                                                                |
| Fork while backfilling                    | A missing end or a changed end or cursor prevents publication. `forks` reads in ranges of 1 to 20 blocks while the chain and the serving replica change.                                                                                                                                                                                                                                                                                                                                                      |
| Endpoint failure and lag                  | Each chain has one endpoint, so what a range is checked against comes from the provider that served it. A failed read waits and is tried again with a shorter range. `evm-outage` refuses a range for a while, and the endpoint of `forks` fails and lags.                                                                                                                                                                                                                                                    |
| Finality lag, regression or conflict      | A finalized reading counts only if it and then the cursor match by number. Otherwise it is dropped. `evm-finality-on-another-fork` checks a replica change during promotion. The database preserves the newer height and hash on a stale update and rejects a conflicting same-height hash. The [guard tests](../blood/pkg_db_stream/src/pkg_db_stream_tests.blood) exercise refused depth and conflicts with saved finality on a recovery walk.                                                              |
| Empty, null, malformed or delayed replies | Valid empty results advance only through a verified anchor. An unreadable header, malformed record array, mismatched RPC ID or missing position cannot substitute for an empty listing. The [stream](../blood/pkg_db_stream/src/pkg_db_stream_tests.blood), [EVM parser](../blood/pkg_evm_core/src/pkg_evm_core_tests.blood) and [Starknet parser](../blood/pkg_starknet/src/pkg_starknet_tests.blood) tests cover failures. `starknet-without-positions` verifies that nothing is written without positions. |
| EVM range splitting                       | A successful response exactly at the configured cap is replaced by [from, mid] and [mid+1, to]. Their disjoint union is the original range. Each accepted leaf checks its own bounds and removal flags. One ambiguous block fails closed. A provider span error can stall until configuration changes. The [log tests](../blood/pkg_evm_core/src/pkg_evm_core_tests.blood) cover the cap, sibling contamination, over-cap success, provider errors and discovery.                                             |
| Starknet paging                           | A page is never an independently committed prefix. Repeated or invalid tokens, excessive pages, mixed hashes or duplicate positions discard the read. The [event tests](../blood/pkg_starknet/src/pkg_starknet_tests.blood) and `starknet-events` check ordering, end-hash pinning, null termination and pages.                                                                                                                                                                                               |

A missing event in a successful answer, or an invisible branch change affecting only empty answers, cannot be detected by this approach. A provider's unknown truncation policy and a paging backend silently misinterpreting a token belong to that class. The live checks produced no evidence of either failure in the sampled answers.

### Finality on a different branch

A tag can be ahead of the replica that supplies the latest block. In a reproduction against `ce50bc8`, one replica returned an empty suffix through 105 on branch A. The service switched to B in time to confirm finalized block 104 by number. Records at 102–104 were present only on B. Accepting 104 at this point let recovery jump over those records. Both native workers reached 110 with the three blocks missing in disposable PostgreSQL databases. This was a synthetic test. It supplies no evidence of a corresponding production incident.

The engine reads the finalized block by number and then the cursor. Both must match before the block becomes a recovery landing or is stored. That includes a finalized block above the cursor: a replica further along can name one while the cursor's own replica still serves an orphaned fork. This costs three calls every five minutes, and none during a backfill.

The [stream tests](../blood/pkg_db_stream/src/pkg_db_stream_tests.blood) cover a missing, misnumbered or different cursor, including a finalized block exactly at the cursor. The `evm-finality-on-another-fork` scenario reproduces a shorter version with an empty tip at 103. Before the fix the database contained only the swap at 104. With the fix the worker stores the replacement swaps at 102 and 104.

### Randomized histories

The `forks` test runs the built binary against random chains that keep reorganizing while it indexes them. The endpoint serves current or stale views, changes views at most once within a turn (settling on the final chain counts as that change), fails and returns null blocks, and the worker is killed at random. The final chain is then compared with PostgreSQL. On 2026-12-24 it passed 240 histories holding 125,622 event blocks, with 1,433 rollbacks and 1,118 restarts. CI runs 24.

It notices the errors it is meant to find: removing the end recheck, the cursor check or the cursor's part in the finality check each made it fail. It also found the last of these as a real defect. A finalized block at or above the cursor was accepted without checking the cursor, so an orphaned cursor could be recorded as final. Later rollbacks were then refused and the worker stopped until someone intervened. No event was lost.

Before that, an in-memory simulator ran the former TypeScript stream. The engine at `ce50bc8` failed 1 of 48,000 histories and 15 of 9,000 with more frequent lag and failures. The current design passed 40,050 and 8,000 of the harsher kind.

These were local experiments in which every successful answer was complete, as assumption 3 requires. The failure rates are not production estimates. The comparison starts after the trusted initial cursor. A fork through the configured starting boundary can replay earlier rows and remains outside this guarantee.

## Reproduction and remaining evidence

Run `bun run format:check`, `bun run typecheck`, `bun run lint` and `bun run test` from the repository root. With Blood 0.0.23 and Docker available, the end-to-end tests use a disposable database.

```sh
(
  cd blood
  blood pkg fetch
  blood check --all-errors
  blood test --release --all-reaching
  mkdir -p bin
  blood build --release ekubo_indexer.main -o bin/ekubo-indexer
)
bun tests/e2e/run.ts blood/bin/ekubo-indexer
```

Every scenario passes against its recorded result: 617 filters across 16 configurations, and mainnet ranges from Ethereum (300 blocks, 365 events), Arbitrum (70,000 blocks, 69 events) and Starknet (40 blocks, 252 events). Agreement with the TypeScript implementation is weaker evidence than it looks, because both can share a mistake. The random forks and the written RPC conditions do not depend on it.

**Scope of evidence.** These results cover functional correctness.

**External review.** Three V12 runs on 2026-12-24 covered the engine. None came with a proof of concept.

- [Run 87](https://v12.sh/ekuboprotocol/runs/87) reviewed the ten TypeScript engine files at `ce50bc8`, before the redesign. Its findings are F-99 and F-100.
- [Run 88](https://v12.sh/ekuboprotocol/runs/88) reviewed the ten Blood engine files of the current design. Its only finding is F-101.
- [Run 89](https://v12.sh/ekuboprotocol/runs/89) reviewed the finality fix described above and repeated F-101.

- **F-99, rollback to an empty block may bind a new-fork hash to old rows (rated high).** Rollbacks no longer land on empty blocks chosen from a re-read range. They land on a stored checkpoint whose hash was just verified.
- **F-100, a replacement chain shorter than the cursor leaves orphaned rows visible (rated medium).** This is deliberate: a lower head is indistinguishable from a lagging replica, and rolling back on it would delete good history. The worker holds its cursor, then removes the orphaned rows and indexes the replacement once the head reaches the cursor height again. No event is lost, but rows from the old fork stay visible until then. The head-lag monitor alerts once the lag passes five minutes on two consecutive checks.
- **F-101, a finality check can combine different forks (rated high).** One finality check reads the finalized block, then its height, then the cursor. If the endpoint serves fork A for the poll that verified the cursor, then B for the first two reads, then A again for the last, a block of B is accepted as an ancestor of a cursor on A. Assumption 2 excludes this A → B → A switch, as it does for range reads, and no order of single reads can detect it. No change was made.
