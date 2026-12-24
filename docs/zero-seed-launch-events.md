# Zero-seed launch event coverage

Final interface only: EkuboProtocol/evm-contracts `853b608` (source freeze,
deployed at the same addresses on every chain). Provenance and hashes: `tests/fixtures/zero-seed-launch/freeze-853b608/PROVENANCE.md`.
Schema: `migrations/00142_zero_seed_launch`. The deployments are pinned in
`ZERO_SEED_LAUNCH_PINS`; these filters are active on a worker whose
`ZERO_SEED_LAUNCH_ADDRESS` and `ZERO_SEED_LAUNCH_RUNTIME_CODEHASH` match its
chain's pin. The
[end-to-end tests](../tests/e2e/README.md) replay a local chain's launches at the pinned
addresses.

"Extension" and "periphery" are the pin's `address` and `periphery`. Every
contract filter is `address` + `topic0` through
`process_zero_seed_launch_log`; `LaunchCreated` also keeps the raw logo bytes. The LaunchToken filters are `topic0` on
every token the extension's `LaunchCreated` names (`discoveredBy`, below). API fields are those of the API's `zero-seed-launch-api/v7` contract.

| Event (signature)                                                                                                                                                           | topic0                                                               | Emitter           | Capture filter                                                                        | Write                                                                                         | Table / columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | API field                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LaunchCreated(bytes32,address,address,(address,address,bytes32),bytes32,uint128,(bytes32,bytes32,uint128,address,int32,int32,uint64,uint64,uint64,uint64,bytes32),string)` | `0x0a54c7540832cb23832d30bbf27c5597cfb779d070a1c253a7aee90571c2da4c` | extension         | extension + topic0                                                                    | `dao_insert_zero_seed_launch_created_event`                                                   | `zero_seed_launch_created`: `pool_id`, `token`, `controller`, `quote_token`/`quote_kind`, `position_id`, `liquidity`, `requested_supply`, `installed_supply` (Core `PositionUpdated` of the creation), `sink_supply`, `name_word`/`symbol_word` + `name`/`symbol`, `logo_url_bytes` + `logo_url`, `ask_tick`, `upper_tick`, `tick_spacing`, `aligned_ask_tick`, `aligned_upper_tick`, `tick_lower`/`tick_upper`, `trading_start`, `decay_rate_x32`, `initial_fee`, `final_fee`, `salt`; starts `zero_seed_launch_states` | launch object: `pool_id`, `pool_key`, `token` (name/symbol decoded from the words, decimals 18), `quote_token`, `controller`, `logo_url` (null when empty or not UTF-8), `parameters.*`, `range.*`, `supply.*`, `trading_start`, `status`, `fee_schedule`, `created` |
| `LaunchSwapped(bytes32,address,int128,int128,uint64,uint128,bool)`                                                                                                          | `0x3e58795f52a8e88efdec2da89ea3798175f8764145ccd7bf5e40633a7d571f6d` | extension         | extension + topic0                                                                    | `dao_insert_zero_seed_launch_swapped_event`                                                   | `zero_seed_launch_swapped`: `locker`, `delta0`, `delta1`, `fee_rate`, `fee_amount`, `fee_is_token1`; `states.accrued{0,1}`, `swap_count`                                                                                                                                                                                                                                                                                                                                                                                 | swaps page; `market.trade_count`; detail `fee_ledger.*.accrued`                                                                                                                                                                                                      |
| `CreatorFeesClaimed(bytes32,address,uint128,uint128)`                                                                                                                       | `0xf0ffdfa84530baef2e9f8bbb160545a59bfef8da319fa27aa69e4f3c8f05a41d` | extension         | extension + topic0                                                                    | `dao_insert_zero_seed_launch_fees_claimed_event` (controller must be the launch's)            | `zero_seed_launch_fees_claimed`: `controller`, `amount0`, `amount1`; `states.claimed{0,1}`, `claim_count`; the claim row of `zero_seed_launch_claims`                                                                                                                                                                                                                                                                                                                                                                    | claims page: `event`, `launch_token_amount`, `quote_token_amount`, `totals`                                                                                                                                                                                          |
| `LaunchFeesClaimed(bytes32,address,address,uint128,uint128)`                                                                                                                | `0x908c6b2c19765fe47aef218b4f71ea1a10a9e156d9d5c3500c3a298e01428805` | periphery         | periphery + topic0                                                                    | `dao_insert_zero_seed_launch_fees_paid_event`                                                 | `zero_seed_launch_fees_paid`: `owner`, `recipient`, `amount0`, `amount1`, `claimed_event_id` (unique, the extension claim earlier in the same transaction with equal amounts); `states.paid{0,1}` (reconciliation only); `owner`/`recipient` of `zero_seed_launch_claims`                                                                                                                                                                                                                                                | claims page: `owner`, `recipient`, `payout_event_id`                                                                                                                                                                                                                 |
| `LaunchOwnerChanged(bytes32,address,address)`                                                                                                                               | `0x478004cf03e8c3b648608ce0259ce479c813aa671a383230ee7763fe5da22391` | periphery         | periphery + topic0                                                                    | `dao_insert_zero_seed_launch_owner_changed_event` (from 0 first, then from the current owner) | `zero_seed_launch_owner_changed`: `previous_owner`, `new_owner`; `states.initial_owner`, `current_owner`, `owner_event_id`, `owner_change_count`                                                                                                                                                                                                                                                                                                                                                                         | `creator`, `owner`; owners page; list filter `owner`/`creator`                                                                                                                                                                                                       |
| `Transfer(address,address,uint256)` (LaunchToken)                                                                                                                           | `0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef` | each launch token | each launch token: `topic0` + `discoveredBy` (topics[2] of extension `LaunchCreated`) | `dao_insert_zero_seed_launch_token_event`; mints checked at `LaunchCreated`                   | `zero_seed_launch_token_events`: `emitter` (token), `kind` = `transfer`, `from_or_owner`, `to_or_spender`, `value`; creation mints (before `LaunchCreated`, same transaction) must be exactly `Transfer(0, Core, installed_supply)` and, if positive, `Transfer(0, 0, sink_supply)`                                                                                                                                                                                                                                      | none (raw only); `supply.*` comes from `zero_seed_launch_created`                                                                                                                                                                                                    |
| `Approval(address,address,uint256)` (LaunchToken)                                                                                                                           | `0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925` | each launch token | each launch token: `topic0` + `discoveredBy` (topics[2] of extension `LaunchCreated`) | `dao_insert_zero_seed_launch_token_event`                                                     | `zero_seed_launch_token_events`: `emitter` (token), `kind` = `approval`, `from_or_owner` (owner), `to_or_spender` (spender), `value`                                                                                                                                                                                                                                                                                                                                                                                     | none (raw only)                                                                                                                                                                                                                                                      |

## How LaunchToken Transfer and Approval are captured

Each launch token is a new CREATE2 address first named by `LaunchCreated`
(`topics[2]`), and its mints precede that event in the creation transaction.
The token filters declare what discovers them (the extension, `LaunchCreated`,
topic 2), and the log stream (`blood/pkg_evm_core/src/log_stream.blood`) follows the named
addresses:

- Known tokens are loaded once when the stream starts
  (`zero_seed_launch_created.token` of the
  extension) and join the address list of every range read.
- A token named inside a read range is read again, alone, from the block of
  its `LaunchCreated` to the end of the range. That captures its mints at
  lower log indexes in the creation transaction and any later log in the same
  range. Matching scans the whole batch for names before matching any log.
- The set only grows; a token of an orphaned creation emits nothing on the
  canonical chain.

Processing is in log order, so the mints are stored before `LaunchCreated`
in the same database transaction, and the creation is refused unless they are
exactly Core's installed supply and the sink remainder.

RPC cost: none without a pinned launch. With one, one address per launch in
each `eth_getLogs` (split into requests of `MAX_ADDRESSES_PER_GET_LOGS` =
1,000 addresses), one extra request per range read that creates a token,
and responses grow with token activity; the existing truncation guard
(`SUSPECT_LOG_COUNT`) still bisects a response at the cap.

Rows are raw: no balances, holders or allowances are derived and the API reads
none of them.

## Idempotency and reorgs

Every event row is keyed `(chain_id, event_id)` with
`event_id = compute_event_id(block_number, transaction_index, event_index)`
and inserted `ON CONFLICT DO NOTHING`; a redelivered periphery log is
recognised before its checks. All tables cascade from `blocks`, the ledger
triggers add or subtract exactly the row, owners are recomputed from the
remaining changes, and `recompute_zero_seed_launch_state` repairs a launch from
the event tables.

## Tests

Blood unit tests decode every frozen receipt log and all 56 installation vectors. The
`zero-seed-launch` scenario of the [end-to-end tests](../tests/e2e/README.md) indexes a
recorded chain through a fork with other claims, transfers and a creation, then through
the canonical chain, and compares every table after each.
`tests/migrations/zero-seed-launch-fee-at.test.ts` checks the SQL fee function against
the contract's fee vectors.
