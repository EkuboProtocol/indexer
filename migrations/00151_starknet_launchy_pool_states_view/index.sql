-- Expose Starknet Launchy (Holder Rewards) launches on all_pool_states_view,
-- the way the other extension pools are: LEFT JOINs keyed by the pool, read by
-- quoter-service in its one pool-state query. Before this the quoter ran a
-- second query against starknet_launchy_pools_v1 on every head.
--
-- No new table and no trigger. The launch is immutable and already indexed:
--
-- * starknet_launchy_events (kind = 'launched') has a unique index on
--   (chain_id, core, pool_id), so the join is one index probe per pool row
--   and misses for every pool that is not a Launchy pool, on every chain.
-- * the 'created' event of the same token carries the initial supply (unique
--   index on (chain_id, token, kind)); the launch block gives launch_start.
--
-- The columns do not include readiness. Whether Launchy history is complete
-- (starknet_launchy_coverage_v1.ready) and whether the guard is still
-- registered with the reviewed call points are per-Core facts; the quoter
-- reads them once with the chain head, not per pool.
--
-- A launch is written in the block that initializes and funds its pool, so
-- the pool's last_event_id already moves with it and pool_last_event_id needs
-- no new feed. A historical import changes coverage readiness, which makes
-- the quoter replace its whole graph.
--
-- Deploy: columns are only appended, so CREATE OR REPLACE VIEW keeps every
-- existing reader working and older quoter binaries ignore the new columns.
-- Rollback: recreate the view from 00142 (DROP VIEW first; columns cannot be
-- removed in place) after rolling back any quoter that selects them.

SET LOCAL lock_timeout = '15s';

CREATE OR REPLACE VIEW all_pool_states_view AS
SELECT pk.pool_key_id,
       pk.chain_id,
       pk.core_address,
       pk.token0,
       pk.token1,
       pk.fee,
       pk.tick_spacing,
       pk.pool_extension,
       pk.pool_config,
       pk.pool_config_type,
       pk.stableswap_center_tick,
       pk.stableswap_amplification,
       ps.sqrt_ratio,
       ps.liquidity,
       ps.tick,
       plei.last_event_id                                        AS last_event_id,
       (SELECT JSONB_AGG(JSONB_BUILD_OBJECT('t', ppptl.tick, 'd',
                                            ppptl.net_liquidity_delta_diff::TEXT) ORDER BY ppptl.tick)
        FROM per_pool_per_tick_liquidity ppptl
        WHERE ppptl.pool_key_id = pk.pool_key_id)                AS ticks,
       CASE
           WHEN p0.value IS NULL OR p1.value IS NULL THEN NULL
           ELSE (COALESCE(pt.balance0, 0)
               / POWER(10::NUMERIC, COALESCE(t0.token_decimals, 0)))
               * p0.value +
                (COALESCE(pt.balance1, 0)
               / POWER(10::NUMERIC, COALESCE(t1.token_decimals, 0)))
               * p1.value
           END                                                   AS pool_tvl_usd,

       -- twamm state
       EXTRACT(EPOCH FROM tps.last_virtual_execution_time)::int8 AS twamm_last_virtual_execution_time,
       tps.token0_sale_rate                                      AS twamm_token0_sale_rate,
       tps.token1_sale_rate                                      AS twamm_token1_sale_rate,
       (SELECT JSONB_AGG(JSONB_BUILD_OBJECT('t', EXTRACT(EPOCH FROM tsrdm.time)::int8, 's0',
                                            tsrdm.net_sale_rate_delta0::TEXT,
                                            's1',
                                            tsrdm.net_sale_rate_delta1::TEXT) ORDER BY tsrdm.time)
        FROM twamm_sale_rate_deltas tsrdm
        WHERE tsrdm.pool_key_id = pk.pool_key_id
          AND time > last_virtual_execution_time)                AS twamm_orders,

       -- boosted fees state
       EXTRACT(EPOCH FROM bps.last_donated_time)::int8           AS boosted_fees_last_donated_time,
       bps.donate_rate0                                          AS boosted_fees_donate_rate0,
       bps.donate_rate1                                          AS boosted_fees_donate_rate1,
       (SELECT JSONB_AGG(JSONB_BUILD_OBJECT('t', EXTRACT(EPOCH FROM bfrd.time)::int8, 's0',
                                            bfrd.net_donate_rate_delta0::TEXT,
                                            's1',
                                            bfrd.net_donate_rate_delta1::TEXT) ORDER BY bfrd.time)
        FROM boosted_fees_donate_rate_deltas bfrd
        WHERE bfrd.pool_key_id = pk.pool_key_id
          AND bfrd.time > bps.last_donated_time)                 AS boosted_fees_donations,

       -- ve33 state
       vps.swap_fee                                              AS ve33_swap_fee,
       vps.pool_total_vote_weight                                AS ve33_pool_total_vote_weight,
       EXTRACT(EPOCH FROM vps.last_pool_fees_accounted_block_timestamp)::int8
                                                                  AS ve33_last_pool_fees_accounted_time,
       vps.last_pool_fees_accounted_amount0                      AS ve33_last_pool_fees_accounted_amount0,
       vps.last_pool_fees_accounted_amount1                      AS ve33_last_pool_fees_accounted_amount1,
       vps.total_pool_fees_accounted0                            AS ve33_total_pool_fees_accounted0,
       vps.total_pool_fees_accounted1                            AS ve33_total_pool_fees_accounted1,
       EXTRACT(EPOCH FROM vps.last_pool_emissions_accrued_block_timestamp)::int8
                                                                  AS ve33_last_pool_emissions_accrued_time,
       vps.last_pool_emissions_accrued_amount                    AS ve33_last_pool_emissions_accrued_amount,
       vps.total_pool_emissions_accrued                          AS ve33_total_pool_emissions_accrued,

       ops.last_snapshot_block_timestamp                         AS oracle_last_snapshot_block_timestamp,
       (mcpk.pool_key_id IS NOT NULL)                            AS is_mev_capture_pool,
       (sp.pool_key_id IS NOT NULL)                              AS is_spline_pool,
       (lops.pool_key_id IS NOT NULL)                            AS is_limit_order_pool,
       (vps.pool_key_id IS NOT NULL)                             AS is_ve33_pool,

       -- zero-seed launch config; see zero_seed_launch_created. Pool ticks
       -- (already oriented to token order), unix seconds, Q0.64 fees.
       zslc.token_is_token1                                      AS zero_seed_launch_token_is_token1,
       zslc.tick_lower                                           AS zero_seed_launch_tick_lower,
       zslc.tick_upper                                           AS zero_seed_launch_tick_upper,
       zslc.liquidity                                            AS zero_seed_launch_liquidity,
       zslc.trading_start                                        AS zero_seed_launch_trading_start,
       zslc.decay_rate_x32                                       AS zero_seed_launch_decay_rate_x32,
       zslc.initial_fee                                          AS zero_seed_launch_initial_fee,
       zslc.final_fee                                            AS zero_seed_launch_final_fee,
       (zslpk.pool_key_id IS NOT NULL OR zslc.pool_key_id IS NOT NULL)
                                                                  AS is_zero_seed_launch_pool,

       -- Starknet Launchy (Holder Rewards) launch; see starknet_launchy_events.
       -- All NULL, and both flags false, for every other pool.
       -- Addresses and class hashes are as recorded at the launch, so a reader
       -- can pin the deployment it has reviewed. Times are unix seconds.
       (sll.event_id IS NOT NULL)                                AS is_starknet_launchy_pool,
       sll.token                                                 AS starknet_launchy_token,
       (sll.fields ->> 'quote')::NUMERIC                         AS starknet_launchy_quote,
       (slc.fields ->> 'initial_supply')::NUMERIC                AS starknet_launchy_initial_supply,
       EXTRACT(EPOCH FROM slb.block_time)::int8                  AS starknet_launchy_launch_start,
       EXTRACT(EPOCH FROM slb.block_time)::int8 + (sll.fields ->> 'duration')::int8
                                                                  AS starknet_launchy_protection_expiry,
       sll.factory                                               AS starknet_launchy_factory,
       sll.factory_class                                         AS starknet_launchy_factory_class,
       sll.token_class                                           AS starknet_launchy_token_class,
       (sll.fields ->> 'guard_class')::NUMERIC                   AS starknet_launchy_guard_class,
       (sll.fields ->> 'locker')::NUMERIC                        AS starknet_launchy_positions,
       (sll.fields ->> 'position')::NUMERIC                      AS starknet_launchy_position_id,
       -- The launch used the Core and Positions the route model was reviewed
       -- against, and its creation is indexed (starknet_launchy_pools_v1).
       COALESCE(sll.fields ->> 'route_model' = '1' AND slc.event_id IS NOT NULL, FALSE)
                                                                  AS starknet_launchy_routable
FROM pool_keys pk
         JOIN pool_states ps USING (pool_key_id)
         LEFT JOIN pool_tvl pt USING (pool_key_id)
         -- Position matters twice over. It must come after the two USING
         -- joins, or a second pool_key_id on the left side makes them
         -- ambiguous. And it must sit inside the first eight relations: the
         -- planner collapses a JOIN list only up to join_collapse_limit (8 by
         -- default; 17 relations here), so a join placed further down is
         -- planned after the first group is fixed and its index can never
         -- drive the plan -- the predicate would go back to being a filter
         -- over every pool. Verified against the real planner at 3,000 pools.
         JOIN pool_last_event_id plei ON plei.pool_key_id = pk.pool_key_id
                                     AND plei.chain_id = pk.chain_id
                                     AND plei.core_address = pk.core_address
         LEFT JOIN erc20_tokens t0 ON t0.chain_id = pk.chain_id AND t0.token_address = pk.token0
         LEFT JOIN erc20_tokens_latest_price p0 ON p0.chain_id = pk.chain_id AND p0.token_address = pk.token0
         LEFT JOIN erc20_tokens t1 ON t1.chain_id = pk.chain_id AND t1.token_address = pk.token1
         LEFT JOIN erc20_tokens_latest_price p1 ON p1.chain_id = pk.chain_id AND p1.token_address = pk.token1
         LEFT JOIN twamm_pool_states tps ON pk.pool_key_id = tps.pool_key_id
         LEFT JOIN oracle_pool_states ops ON ops.pool_key_id = pk.pool_key_id
         LEFT JOIN mev_capture_pool_keys mcpk ON mcpk.pool_key_id = pk.pool_key_id
         LEFT JOIN boosted_fees_pool_states bps ON bps.pool_key_id = pk.pool_key_id
         LEFT JOIN spline_pools sp ON sp.pool_key_id = pk.pool_key_id
         LEFT JOIN limit_order_pool_states lops ON lops.pool_key_id = pk.pool_key_id
         LEFT JOIN ve33_pool_states vps ON vps.pool_key_id = pk.pool_key_id
         LEFT JOIN zero_seed_launch_created zslc ON zslc.pool_key_id = pk.pool_key_id
         LEFT JOIN zero_seed_launch_pool_keys zslpk ON zslpk.pool_key_id = pk.pool_key_id
         -- One probe of the unique launched-pool index per pool row; the two
         -- joins behind it only run for a Launchy pool.
         LEFT JOIN starknet_launchy_events sll ON sll.chain_id = pk.chain_id
                                              AND sll.kind = 'launched'
                                              AND (sll.fields ->> 'core')::NUMERIC = pk.core_address
                                              AND (sll.fields ->> 'pool_id')::NUMERIC = pk.pool_id
                                              AND (sll.fields ->> 'guard')::NUMERIC = pk.pool_extension
         LEFT JOIN starknet_launchy_events slc ON slc.chain_id = sll.chain_id
                                              AND slc.token = sll.token
                                              AND slc.kind = 'created'
                                              AND slc.factory = sll.factory
                                              AND slc.token_class = sll.token_class
                                              AND slc.event_id < sll.event_id
         LEFT JOIN blocks slb ON slb.chain_id = sll.chain_id AND slb.block_number = sll.block_number;
