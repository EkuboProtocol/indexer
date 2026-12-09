-- Starknet Launchy (Holder Rewards) launches on all_pool_states_view, the way
-- the other extension pools are exposed: a per-pool state row keyed by
-- pool_key_id, kept exact by row triggers on the event table, LEFT JOINed by
-- primary key. quoter-service reads the columns in its one pool-state query.
--
-- Overhead elsewhere:
--
-- * all_pool_states_view gains one primary-key LEFT JOIN, like
--   zero_seed_launch_states. The quoter's poll is driven by the
--   pool_last_event_id range scan (00123), so the probe runs only for the
--   changed pools it returns; it never reads the Launchy event log, blocks or
--   JSON fields.
-- * Writes: the triggers are on starknet_launchy_events only, for its
--   'created' and 'launched' rows. Swaps and position updates on every chain
--   do no new work. recompute_pool_last_event_id gains the same primary-key
--   LEFT JOIN; it runs on pool creation, deletes and downward moves only, not
--   on the per-event path.
--
-- Freshness: the Starknet writer decodes a block's Launchy events after its
-- Core events, in the same transaction, so a launch's pool_keys row exists
-- when the launch is inserted. The state row then moves pool_last_event_id
-- to the launch event (trigger below), so the quoter's incremental poll picks
-- up the launch without a full refetch, in the block that made it.
-- Reorgs cascade the event rows away; the delete trigger removes the state
-- row and recomputes pool_last_event_id. A creation inserted after its
-- launch (only a history import does that) updates the row in place without
-- moving last_event_id; the import publishes coverage readiness last, and
-- that change makes the quoter replace its whole graph.
--
-- Readiness (complete Launchy history, reviewed guard registration) is a
-- per-Core fact; the quoter reads it with the chain head, not per pool.
--
-- Deploy: blocks is locked first so no indexer transaction holds a lock on
-- starknet_launchy_events or the pool tables while the triggers are created
-- (the 00123/00142 convention). The seed reads the ~1k launch rows through
-- the unique launched-pool index; no history scan, no RPC.
--
-- Rollback (after rolling back any quoter that selects the new columns):
-- DROP VIEW all_pool_states_view and recreate it from 00142, restore
-- recompute_pool_last_event_id from 00142, then drop the objects below.

SET LOCAL lock_timeout = '15min';

LOCK TABLE blocks IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE starknet_launchy_pool_states
(
    pool_key_id       int8    PRIMARY KEY REFERENCES pool_keys (pool_key_id),
    chain_id          int8    NOT NULL,
    token             NUMERIC NOT NULL,
    -- the launch event; a launch is immutable, so this is also the last
    -- event that changed the row (the name trg_pool_last_event_id reads)
    last_event_id     int8    NOT NULL,
    quote             NUMERIC NOT NULL,
    -- raw units, from the token's creation; NULL when the creation is not
    -- indexed, which also leaves the pool unroutable
    initial_supply    NUMERIC,
    -- unix seconds: the launch block time and the end of launch protection
    launch_start      int8    NOT NULL,
    protection_expiry int8    NOT NULL,
    -- as recorded at the launch, so a reader can pin the reviewed deployment
    factory           NUMERIC NOT NULL,
    factory_class     NUMERIC NOT NULL,
    token_class       NUMERIC NOT NULL,
    guard_class       NUMERIC NOT NULL,
    positions         NUMERIC NOT NULL,
    position_id       NUMERIC NOT NULL,
    -- launched on the Core and Positions the route model was reviewed
    -- against, with its creation indexed
    routable          bool    NOT NULL,
    FOREIGN KEY (chain_id, last_event_id) REFERENCES starknet_launchy_events (chain_id, event_id) ON DELETE CASCADE
);

CREATE INDEX ON starknet_launchy_pool_states (chain_id, token);

-- The state of a set of launched tokens, from their 'launched' and 'created'
-- rows. A plain SQL function, so it inlines into the set-based refresh below.
CREATE FUNCTION starknet_launchy_pool_states_of(p_chain_ids int8[], p_tokens NUMERIC[])
    RETURNS TABLE
            (
                pool_key_id       int8,
                chain_id          int8,
                token             NUMERIC,
                last_event_id     int8,
                quote             NUMERIC,
                initial_supply    NUMERIC,
                launch_start      int8,
                protection_expiry int8,
                factory           NUMERIC,
                factory_class     NUMERIC,
                token_class       NUMERIC,
                guard_class       NUMERIC,
                positions         NUMERIC,
                position_id       NUMERIC,
                routable          bool
            )
    LANGUAGE sql
    STABLE AS
$$
SELECT pk.pool_key_id,
       l.chain_id,
       l.token,
       l.event_id,
       (l.fields ->> 'quote')::NUMERIC,
       (c.fields ->> 'initial_supply')::NUMERIC,
       EXTRACT(EPOCH FROM b.block_time)::int8,
       EXTRACT(EPOCH FROM b.block_time)::int8 + (l.fields ->> 'duration')::int8,
       l.factory,
       l.factory_class,
       l.token_class,
       (l.fields ->> 'guard_class')::NUMERIC,
       (l.fields ->> 'locker')::NUMERIC,
       (l.fields ->> 'position')::NUMERIC,
       COALESCE(l.fields ->> 'route_model' = '1' AND c.event_id IS NOT NULL, FALSE)
FROM (SELECT DISTINCT u.chain_id, u.token FROM UNNEST(p_chain_ids, p_tokens) AS u(chain_id, token)) k
         JOIN starknet_launchy_events l ON l.chain_id = k.chain_id AND l.token = k.token AND l.kind = 'launched'
         JOIN pool_keys pk ON pk.chain_id = l.chain_id
    AND pk.core_address = (l.fields ->> 'core')::NUMERIC
    AND pk.pool_id = (l.fields ->> 'pool_id')::NUMERIC
    AND pk.pool_extension = (l.fields ->> 'guard')::NUMERIC
         JOIN blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number
         LEFT JOIN starknet_launchy_events c ON c.chain_id = l.chain_id
    AND c.token = l.token
    AND c.kind = 'created'
    AND c.factory = l.factory
    AND c.token_class = l.token_class
    AND c.event_id < l.event_id
$$;

-- Brings the rows of a set of tokens to their exact state, set-based so a
-- bulk import costs one pass. Also the repair tool:
--   SELECT refresh_starknet_launchy_pool_states(array_agg(chain_id), array_agg(token))
--   FROM starknet_launchy_events WHERE kind = 'launched';
CREATE FUNCTION refresh_starknet_launchy_pool_states(p_chain_ids int8[], p_tokens NUMERIC[])
    RETURNS VOID
    LANGUAGE plpgsql AS
$$
BEGIN
    -- last_event_id is only ever set by an insert, so the pool_last_event_id
    -- trigger (INSERT OR DELETE) sees every change to it.
    DELETE
    FROM starknet_launchy_pool_states s
        USING UNNEST(p_chain_ids, p_tokens) AS k(chain_id, token)
    WHERE s.chain_id = k.chain_id
      AND s.token = k.token
      AND NOT EXISTS (SELECT 1
                      FROM starknet_launchy_pool_states_of(p_chain_ids, p_tokens) r
                      WHERE r.pool_key_id = s.pool_key_id
                        AND r.last_event_id = s.last_event_id);

    INSERT INTO starknet_launchy_pool_states AS s
    SELECT *
    FROM starknet_launchy_pool_states_of(p_chain_ids, p_tokens)
    ON CONFLICT (pool_key_id) DO UPDATE
        SET chain_id          = EXCLUDED.chain_id,
            token             = EXCLUDED.token,
            quote             = EXCLUDED.quote,
            initial_supply    = EXCLUDED.initial_supply,
            launch_start      = EXCLUDED.launch_start,
            protection_expiry = EXCLUDED.protection_expiry,
            factory           = EXCLUDED.factory,
            factory_class     = EXCLUDED.factory_class,
            token_class       = EXCLUDED.token_class,
            guard_class       = EXCLUDED.guard_class,
            positions         = EXCLUDED.positions,
            position_id       = EXCLUDED.position_id,
            routable          = EXCLUDED.routable
    WHERE (s.*) IS DISTINCT FROM (EXCLUDED.*);
END
$$;

-- The same for one token with scalar parameters: what the live writer hits,
-- one launch per statement. Its plans stay cached, where the set-based form
-- is re-planned on every call. The repair test checks that both agree.
CREATE FUNCTION refresh_starknet_launchy_pool_state(p_chain_id int8, p_token NUMERIC)
    RETURNS VOID
    LANGUAGE plpgsql AS
$$
DECLARE
    r RECORD;
BEGIN
    SELECT pk.pool_key_id,
           l.event_id                                            AS last_event_id,
           (l.fields ->> 'quote')::NUMERIC                       AS quote,
           (c.fields ->> 'initial_supply')::NUMERIC              AS initial_supply,
           EXTRACT(EPOCH FROM b.block_time)::int8                AS launch_start,
           EXTRACT(EPOCH FROM b.block_time)::int8 + (l.fields ->> 'duration')::int8
                                                                 AS protection_expiry,
           l.factory,
           l.factory_class,
           l.token_class,
           (l.fields ->> 'guard_class')::NUMERIC                 AS guard_class,
           (l.fields ->> 'locker')::NUMERIC                      AS positions,
           (l.fields ->> 'position')::NUMERIC                    AS position_id,
           COALESCE(l.fields ->> 'route_model' = '1' AND c.event_id IS NOT NULL, FALSE)
                                                                 AS routable
    INTO r
    FROM starknet_launchy_events l
             JOIN pool_keys pk ON pk.chain_id = l.chain_id
        AND pk.core_address = (l.fields ->> 'core')::NUMERIC
        AND pk.pool_id = (l.fields ->> 'pool_id')::NUMERIC
        AND pk.pool_extension = (l.fields ->> 'guard')::NUMERIC
             JOIN blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number
             LEFT JOIN starknet_launchy_events c ON c.chain_id = l.chain_id
        AND c.token = l.token
        AND c.kind = 'created'
        AND c.factory = l.factory
        AND c.token_class = l.token_class
        AND c.event_id < l.event_id
    WHERE l.chain_id = p_chain_id
      AND l.token = p_token
      AND l.kind = 'launched';

    -- See refresh_starknet_launchy_pool_states on last_event_id.
    DELETE
    FROM starknet_launchy_pool_states
    WHERE chain_id = p_chain_id
      AND token = p_token
      AND (r.pool_key_id IS NULL OR pool_key_id <> r.pool_key_id OR last_event_id <> r.last_event_id);

    IF r.pool_key_id IS NULL THEN
        RETURN;
    END IF;

    INSERT INTO starknet_launchy_pool_states AS s
    (pool_key_id, chain_id, token, last_event_id, quote, initial_supply, launch_start, protection_expiry,
     factory, factory_class, token_class, guard_class, positions, position_id, routable)
    VALUES (r.pool_key_id, p_chain_id, p_token, r.last_event_id, r.quote, r.initial_supply, r.launch_start,
            r.protection_expiry, r.factory, r.factory_class, r.token_class, r.guard_class, r.positions,
            r.position_id, r.routable)
    ON CONFLICT (pool_key_id) DO UPDATE
        SET chain_id          = EXCLUDED.chain_id,
            token             = EXCLUDED.token,
            quote             = EXCLUDED.quote,
            initial_supply    = EXCLUDED.initial_supply,
            launch_start      = EXCLUDED.launch_start,
            protection_expiry = EXCLUDED.protection_expiry,
            factory           = EXCLUDED.factory,
            factory_class     = EXCLUDED.factory_class,
            token_class       = EXCLUDED.token_class,
            guard_class       = EXCLUDED.guard_class,
            positions         = EXCLUDED.positions,
            position_id       = EXCLUDED.position_id,
            routable          = EXCLUDED.routable
    WHERE (s.*) IS DISTINCT FROM (EXCLUDED.*);
END
$$;

-- Statement-level with transition tables, so a bulk insert or a reorg
-- cascade refreshes each affected token once, set-based beyond a handful of
-- tokens (a per-row trigger made a 20,000-launch insert quadratic on an
-- unanalyzed table). Only creations and launches feed the state; claims and
-- payouts do not change what the quoter needs.
CREATE FUNCTION trg_starknet_launchy_pool_states()
    RETURNS TRIGGER
    LANGUAGE plpgsql AS
$$
DECLARE
    chain_ids int8[];
    tokens    NUMERIC[];
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT array_agg(chain_id), array_agg(token)
        INTO chain_ids, tokens
        FROM (SELECT DISTINCT chain_id, token FROM new_rows WHERE kind IN ('created', 'launched')) t;
    ELSE
        SELECT array_agg(chain_id), array_agg(token)
        INTO chain_ids, tokens
        FROM (SELECT DISTINCT chain_id, token FROM old_rows WHERE kind IN ('created', 'launched')) t;
    END IF;
    IF chain_ids IS NULL THEN
        RETURN NULL;
    END IF;
    IF cardinality(chain_ids) <= 8 THEN
        FOR i IN 1..cardinality(chain_ids)
            LOOP
                PERFORM refresh_starknet_launchy_pool_state(chain_ids[i], tokens[i]);
            END LOOP;
    ELSE
        PERFORM refresh_starknet_launchy_pool_states(chain_ids, tokens);
    END IF;
    RETURN NULL;
END
$$;

CREATE TRIGGER starknet_launchy_events_pool_states_ins
    AFTER INSERT
    ON starknet_launchy_events
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
EXECUTE FUNCTION trg_starknet_launchy_pool_states();

CREATE TRIGGER starknet_launchy_events_pool_states_del
    AFTER DELETE
    ON starknet_launchy_events
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
EXECUTE FUNCTION trg_starknet_launchy_pool_states();

-- 00142's function plus the launch event; the launch is immutable, so only
-- inserts and deletes of the state row move it.
CREATE OR REPLACE FUNCTION recompute_pool_last_event_id(p_pool_key_id int8)
    RETURNS VOID
    LANGUAGE plpgsql
AS
$$
BEGIN
    INSERT INTO pool_last_event_id (pool_key_id, chain_id, core_address, last_event_id)
    SELECT pk.pool_key_id,
           pk.chain_id,
           pk.core_address,
           GREATEST(ps.last_event_id, tps.last_event_id, bps.last_event_id, lops.last_event_id,
                    vps.last_event_id, zsls.created_event_id, slps.last_event_id)
    FROM pool_keys pk
             JOIN pool_states ps USING (pool_key_id)
             LEFT JOIN twamm_pool_states tps ON tps.pool_key_id = pk.pool_key_id
             LEFT JOIN boosted_fees_pool_states bps ON bps.pool_key_id = pk.pool_key_id
             LEFT JOIN limit_order_pool_states lops ON lops.pool_key_id = pk.pool_key_id
             LEFT JOIN ve33_pool_states vps ON vps.pool_key_id = pk.pool_key_id
             LEFT JOIN zero_seed_launch_states zsls ON zsls.pool_key_id = pk.pool_key_id
             LEFT JOIN starknet_launchy_pool_states slps ON slps.pool_key_id = pk.pool_key_id
    WHERE pk.pool_key_id = p_pool_key_id
    ON CONFLICT (pool_key_id) DO UPDATE
        SET last_event_id = EXCLUDED.last_event_id,
            chain_id      = EXCLUDED.chain_id,
            core_address  = EXCLUDED.core_address
        WHERE (pool_last_event_id.last_event_id, pool_last_event_id.chain_id, pool_last_event_id.core_address)
                  IS DISTINCT FROM (EXCLUDED.last_event_id, EXCLUDED.chain_id, EXCLUDED.core_address);

    DELETE
    FROM pool_last_event_id
    WHERE pool_key_id = p_pool_key_id
      AND NOT EXISTS (SELECT 1 FROM pool_states ps WHERE ps.pool_key_id = p_pool_key_id);
END;
$$;

CREATE TRIGGER starknet_launchy_pool_states_maintain_pool_last_event_id
    AFTER INSERT OR DELETE
    ON starknet_launchy_pool_states
    FOR EACH ROW
EXECUTE FUNCTION trg_pool_last_event_id();

-- Seed through the maintainer so the seed and the triggers cannot disagree.
SELECT refresh_starknet_launchy_pool_states(array_agg(chain_id), array_agg(token))
FROM starknet_launchy_events
WHERE kind = 'launched';

ANALYZE starknet_launchy_pool_states;

-- 00142's view, plus the starknet_launchy_* columns and their join.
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

       -- Starknet Launchy (Holder Rewards); see starknet_launchy_pool_states.
       -- All NULL, and both flags false, for every other pool.
       (slps.pool_key_id IS NOT NULL)                            AS is_starknet_launchy_pool,
       slps.token                                                AS starknet_launchy_token,
       slps.quote                                                AS starknet_launchy_quote,
       slps.initial_supply                                       AS starknet_launchy_initial_supply,
       slps.launch_start                                         AS starknet_launchy_launch_start,
       slps.protection_expiry                                    AS starknet_launchy_protection_expiry,
       slps.factory                                              AS starknet_launchy_factory,
       slps.factory_class                                        AS starknet_launchy_factory_class,
       slps.token_class                                          AS starknet_launchy_token_class,
       slps.guard_class                                          AS starknet_launchy_guard_class,
       slps.positions                                            AS starknet_launchy_positions,
       slps.position_id                                          AS starknet_launchy_position_id,
       COALESCE(slps.routable, FALSE)                            AS starknet_launchy_routable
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
         LEFT JOIN starknet_launchy_pool_states slps ON slps.pool_key_id = pk.pool_key_id;
