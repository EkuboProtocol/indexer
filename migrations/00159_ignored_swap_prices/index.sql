-- Leaves prices that did not last until the end of their block out of
-- hourly_price_data.
--
-- An hour's price is the average over all its swaps, weighted by size. Anyone can
-- push a pool far away and back within one block, for example with a flash loan in
-- a pool without fees. Nobody else could trade at such a passing price, but it can
-- outweigh the rest of the hour: ETH/USDC on Ethereum averaged 1.19 USDC on
-- 2026-12-28 at 17:00 UTC.
--
-- The rule. When a pool has several swaps in a block, the prices that lasted are
-- the one before the block, the one after it, and those its own extension left
-- (TWAMM orders trade at real prices, too). A swap's price is ignored when it is
-- more than 2% (98:100, up or down) outside that range after the pool's fee, and
-- the pool itself was outside just before or after the swap (tiny amounts round to
-- odd prices).
-- Always counted: a swap alone in its block, a swap by the pool's own extension,
-- and the first block of a pool, which has no price before it.
--
-- Only prices change. Volume, fees, TVL, pool_states and hourly_pool_price_history
-- (a pool's own chart) still include every swap. ignored_swap_prices lists the
-- swaps that were left out, so that readers of raw swaps can do the same.
--
-- Locks: creating the trigger conflicts with the workers' inserts, so park them on
-- blocks first (the 00120/00123 pattern). reset_indexer_cursor removes swaps before
-- blocks, so it has to wait at swaps.
SET LOCAL lock_timeout = '15min';
LOCK TABLE blocks IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE swaps IN SHARE ROW EXCLUSIVE MODE;

-- Keyed like hourly_price_data, so a reader finds a pair's list in one place.
CREATE TABLE ignored_swap_prices
(
    chain_id   int8        NOT NULL,
    token0     NUMERIC     NOT NULL,
    token1     NUMERIC     NOT NULL,
    block_time timestamptz NOT NULL,
    event_id   int8        NOT NULL,
    PRIMARY KEY (chain_id, token0, token1, block_time, event_id)
);

-- Lists the passing prices of one complete block and takes them out of
-- hourly_price_data. Running it again changes nothing.
CREATE FUNCTION ignore_passing_prices(p_chain_id int8, p_block_number int8)
    RETURNS void
    SET plan_cache_mode = 'force_generic_plan' -- planning would take longer than running
AS
$$
DECLARE
    v_pair record;
BEGIN
    -- A price can only pass if a swap left its pool more than 2% away from where the
    -- last one did. Most blocks have no such pool and end here.
    PERFORM 1
    FROM swaps
    WHERE chain_id = p_chain_id
      AND block_number = p_block_number
    GROUP BY pool_key_id
    HAVING COUNT(*) > 1
       AND MIN(sqrt_ratio_after) ^ 2 * 100 < MAX(sqrt_ratio_after) ^ 2 * 98;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    FOR v_pair IN
        -- The block is read once. Joined to swaps again, a generic plan can read the
        -- whole history of a pool instead.
        WITH block_swaps AS MATERIALIZED (
            SELECT pool_key_id, event_id, block_time, locker, delta0, delta1, sqrt_ratio_after
            FROM swaps
            WHERE chain_id = p_chain_id
              AND block_number = p_block_number
        ), busy_pools AS (
            SELECT pool_key_id, MIN(event_id) AS first_event_id
            FROM block_swaps
            GROUP BY pool_key_id
            HAVING COUNT(*) > 1
        ), judged AS (
            SELECT s.block_time,
                   s.event_id,
                   s.delta0,
                   s.delta1,
                   pk.token0,
                   pk.token1,
                   pk.fee_denominator             AS whole,
                   pk.fee_denominator - pk.fee    AS after_fee,
                   s.locker = pk.pool_extension   AS by_extension,
                   LAG(s.sqrt_ratio_after, 1, start.sqrt_ratio_after) OVER in_block AS ratio_before,
                   s.sqrt_ratio_after             AS ratio_after,
                   LEAST(start.sqrt_ratio_after,
                         LAST_VALUE(s.sqrt_ratio_after) OVER in_block,
                         MIN(s.sqrt_ratio_after) FILTER (WHERE s.locker = pk.pool_extension) OVER in_block) AS low,
                   GREATEST(start.sqrt_ratio_after,
                            LAST_VALUE(s.sqrt_ratio_after) OVER in_block,
                            MAX(s.sqrt_ratio_after) FILTER (WHERE s.locker = pk.pool_extension) OVER in_block) AS high
            FROM busy_pools b
                     JOIN pool_keys pk ON pk.pool_key_id = b.pool_key_id
                     CROSS JOIN LATERAL (SELECT sqrt_ratio_after
                                         FROM swaps
                                         WHERE pool_key_id = b.pool_key_id
                                           AND event_id < b.first_event_id
                                         ORDER BY event_id DESC
                                         LIMIT 1) start
                     JOIN block_swaps s ON s.pool_key_id = b.pool_key_id
            WINDOW in_block AS (PARTITION BY s.pool_key_id ORDER BY s.event_id
                                ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
        ), passing AS (
            SELECT j.*
            FROM judged j
                     JOIN swaps s ON s.chain_id = p_chain_id
                                 AND s.event_id = j.event_id
            WHERE NOT j.by_extension
              AND j.delta0 <> 0
              AND j.delta1 <> 0
              -- A price is (sqrt_ratio / 2^128)^2. Everything is multiplied out, so the
              -- comparisons are between integers and exact.
              AND (LEAST(ratio_before, ratio_after) ^ 2 * 100 < low ^ 2 * 98
                OR GREATEST(ratio_before, ratio_after) ^ 2 * 98 > high ^ 2 * 100)
              AND (ABS(j.delta1) * 2::NUMERIC ^ 256 * whole * 100 < ABS(j.delta0) * low ^ 2 * after_fee * 98
                OR ABS(j.delta1) * 2::NUMERIC ^ 256 * after_fee * 98 > ABS(j.delta0) * high ^ 2 * whole * 100)
            -- Removing a swap also takes its price out of the hour, unless it finds the
            -- mark. The lock keeps the two apart, so no price is taken out twice. It
            -- fails instead of waiting, which could end in a deadlock.
            FOR KEY SHARE OF s NOWAIT
        ), ignored AS (
            INSERT INTO ignored_swap_prices (chain_id, token0, token1, block_time, event_id)
            SELECT p_chain_id, token0, token1, block_time, event_id
            FROM passing
            ON CONFLICT DO NOTHING
            RETURNING event_id
        )
        SELECT p.token0,
               p.token1,
               date_trunc('hour', p.block_time) AS hour,
               SUM(ABS(p.delta0 * p.delta1))    AS k_volume,
               SUM(p.delta1 * p.delta1)         AS total
        FROM ignored
                 JOIN passing p USING (event_id)
        GROUP BY p.token0, p.token1, date_trunc('hour', p.block_time)
    LOOP
        UPDATE hourly_price_data
        SET k_volume = k_volume - v_pair.k_volume,
            total    = total - v_pair.total
        WHERE chain_id = p_chain_id
          AND token0 = v_pair.token0
          AND token1 = v_pair.token1
          AND hour = v_pair.hour;

        DELETE
        FROM hourly_price_data
        WHERE chain_id = p_chain_id
          AND token0 = v_pair.token0
          AND token1 = v_pair.token1
          AND hour = v_pair.hour
          AND k_volume = 0
          AND total = 0;

        IF NOT FOUND THEN
            PERFORM refresh_hourly_price_ohlc(p_chain_id, v_pair.token0, v_pair.token1, v_pair.hour);
        END IF;
    END LOOP;
END;
$$ LANGUAGE plpgsql;

-- The worker writes every block with its events in a transaction of its own, so at
-- commit the block is complete and all earlier ones have been checked.
CREATE FUNCTION ignore_passing_prices_of_block()
    RETURNS TRIGGER
AS
$$
BEGIN
    PERFORM ignore_passing_prices(NEW.chain_id, NEW.block_number);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ignore_passing_prices
    AFTER INSERT
    ON blocks
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
EXECUTE FUNCTION ignore_passing_prices_of_block();

-- As in 00143, but without ignored prices.
CREATE OR REPLACE FUNCTION refresh_hourly_price_ohlc(p_chain_id int8, p_token0 NUMERIC, p_token1 NUMERIC, p_hour timestamptz)
    RETURNS void
AS
$$
DECLARE
    v_t0 NUMERIC;
    v_t1 NUMERIC;
BEGIN
    SELECT dust_threshold0, dust_threshold1
    INTO v_t0, v_t1
    FROM hourly_price_data
    WHERE chain_id = p_chain_id
      AND token0 = p_token0
      AND token1 = p_token1
      AND hour = p_hour;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF v_t0 IS NULL OR v_t1 IS NULL THEN
        v_t0 := hourly_price_dust_threshold(p_chain_id, p_token0, p_hour);
        v_t1 := hourly_price_dust_threshold(p_chain_id, p_token1, p_hour);
    END IF;

    WITH qualifying AS (
        SELECT s.event_id,
               ABS(s.delta1 / s.delta0) AS price,
               ABS(s.delta0)            AS volume0,
               ABS(s.delta1)            AS volume1
        FROM pool_keys pk
                 JOIN swaps s ON s.pool_key_id = pk.pool_key_id
        WHERE pk.chain_id = p_chain_id
          AND pk.token0 = p_token0
          AND pk.token1 = p_token1
          AND s.block_time >= p_hour
          AND s.block_time < p_hour + INTERVAL '1 hour'
          AND s.delta0 <> 0
          AND s.delta1 <> 0
          AND ABS(s.delta0) > v_t0
          AND ABS(s.delta1) > v_t1
          -- An array, so that PostgreSQL looks swaps up in a hash table however long the list is.
          AND s.event_id NOT IN (SELECT UNNEST(ARRAY(SELECT event_id
                                                     FROM ignored_swap_prices
                                                     WHERE chain_id = p_chain_id
                                                       AND token0 = p_token0
                                                       AND token1 = p_token1
                                                       AND block_time >= p_hour
                                                       AND block_time < p_hour + INTERVAL '1 hour')))
    ), agg AS (
        SELECT MIN(price)                                   AS min_price,
               MAX(price)                                   AS max_price,
               (ARRAY_AGG(price ORDER BY event_id))[1]      AS open_price,
               MIN(event_id)                                AS open_event_id,
               (ARRAY_AGG(price ORDER BY event_id DESC))[1] AS close_price,
               MAX(event_id)                                AS close_event_id,
               COALESCE(SUM(volume0), 0)                    AS volume0,
               COALESCE(SUM(volume1), 0)                    AS volume1,
               COUNT(*)::int4                               AS swap_count
        FROM qualifying
    )
    UPDATE hourly_price_data h
    SET dust_threshold0 = v_t0,
        dust_threshold1 = v_t1,
        min_price       = agg.min_price,
        max_price       = agg.max_price,
        open_price      = agg.open_price,
        open_event_id   = agg.open_event_id,
        close_price     = agg.close_price,
        close_event_id  = agg.close_event_id,
        volume0         = agg.volume0,
        volume1         = agg.volume1,
        swap_count      = agg.swap_count
    FROM agg
    WHERE h.chain_id = p_chain_id
      AND h.token0 = p_token0
      AND h.token1 = p_token1
      AND h.hour = p_hour;
END;
$$ LANGUAGE plpgsql;

-- As in 00143, but a deleted swap whose price was ignored is not taken out again.
CREATE OR REPLACE FUNCTION upsert_hourly_swap_metrics()
    RETURNS trigger AS
$$
DECLARE
	rec swaps%ROWTYPE;
	sign int := 1;
	v_hour timestamptz;
	v_token0 NUMERIC;
	v_token1 NUMERIC;
	v_fee NUMERIC;
	v_fee_denominator NUMERIC;
	v_volume0 NUMERIC := 0;
	v_volume1 NUMERIC := 0;
	v_fees0 NUMERIC := 0;
	v_fees1 NUMERIC := 0;
BEGIN
	IF TG_OP = 'DELETE' THEN
		rec := OLD;
		sign := -1;
	ELSE
		rec := NEW;
	END IF;

	SELECT pk.token0,
	       pk.token1,
	       pk.fee,
	       pk.fee_denominator
	INTO STRICT v_token0,
	             v_token1,
	             v_fee,
	             v_fee_denominator
	FROM pool_keys pk
	WHERE pk.pool_key_id = rec.pool_key_id;

	v_hour := date_trunc('hour', rec.block_time);

	IF rec.delta0 > 0 THEN
		v_volume0 := rec.delta0;
		v_fees0 := CEIL((rec.delta0 * v_fee) / v_fee_denominator);
	END IF;

	IF rec.delta1 > 0 THEN
		v_volume1 := rec.delta1;
		v_fees1 := CEIL((rec.delta1 * v_fee) / v_fee_denominator);
	END IF;

	IF v_volume0 <> 0 THEN
		INSERT INTO hourly_volume_by_token (pool_key_id, hour, token, volume, fees)
		VALUES (rec.pool_key_id, v_hour, v_token0, sign * v_volume0, sign * v_fees0)
		ON CONFLICT (pool_key_id, hour, token) DO UPDATE
		SET volume = hourly_volume_by_token.volume + EXCLUDED.volume,
		    fees = hourly_volume_by_token.fees + EXCLUDED.fees;

		IF sign = -1 THEN
			DELETE FROM hourly_volume_by_token
			WHERE pool_key_id = rec.pool_key_id
			  AND hour = v_hour
			  AND token = v_token0
			  AND volume = 0
			  AND fees = 0;
		END IF;
	END IF;

	IF v_volume1 <> 0 THEN
		INSERT INTO hourly_volume_by_token (pool_key_id, hour, token, volume, fees)
		VALUES (rec.pool_key_id, v_hour, v_token1, sign * v_volume1, sign * v_fees1)
		ON CONFLICT (pool_key_id, hour, token) DO UPDATE
		SET volume = hourly_volume_by_token.volume + EXCLUDED.volume,
		    fees = hourly_volume_by_token.fees + EXCLUDED.fees;

		IF sign = -1 THEN
			DELETE FROM hourly_volume_by_token
			WHERE pool_key_id = rec.pool_key_id
			  AND hour = v_hour
			  AND token = v_token1
			  AND volume = 0
			  AND fees = 0;
		END IF;
	END IF;

	-- An ignored price is no longer in the hour, so only its mark goes away.
	IF sign = -1 THEN
		DELETE FROM ignored_swap_prices
		WHERE chain_id = rec.chain_id
		  AND token0 = v_token0
		  AND token1 = v_token1
		  AND block_time = rec.block_time
		  AND event_id = rec.event_id;

		IF FOUND THEN
			RETURN NULL;
		END IF;
	END IF;

	PERFORM apply_swap_to_hourly_price_data(
		rec.chain_id, v_token0, v_token1, v_hour, rec.event_id, rec.delta0, rec.delta1, sign
	);

	RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- The new check costs each block a little time. These two changes save more.
--
-- As in 00145, but a bucket can only become empty when a source row goes away, so
-- updates no longer look for empty ones.
CREATE OR REPLACE FUNCTION maintain_overview_token_rollups() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    row_data record;
    pool_chain bigint;
    bucket_start timestamptz;
    is_daily boolean;
    value_delta numeric := 0;
    fee_delta numeric := 0;
    ve33_delta numeric := 0;
    count_delta bigint := 0;
    metric_name text := TG_ARGV[0];
BEGIN
    -- The hourly primary key never changes in the indexer. Reject a move
    -- instead of silently applying its difference to the wrong key.
    IF TG_OP = 'UPDATE' AND (NEW.pool_key_id, NEW.hour, NEW.token) IS DISTINCT FROM
                            (OLD.pool_key_id, OLD.hour, OLD.token) THEN
        RAISE EXCEPTION 'overview rollup source key cannot change';
    END IF;
    IF TG_OP <> 'DELETE' THEN
        row_data := NEW;
        count_delta := 1;
        IF metric_name = 'tvl' THEN
            value_delta := NEW.delta;
        ELSE
            value_delta := NEW.volume;
            fee_delta := NEW.fees;
            ve33_delta := NEW.ve33_fees;
        END IF;
    END IF;
    IF TG_OP <> 'INSERT' THEN
        IF TG_OP = 'DELETE' THEN row_data := OLD; END IF;
        count_delta := count_delta - 1;
        IF metric_name = 'tvl' THEN
            value_delta := value_delta - OLD.delta;
        ELSE
            value_delta := value_delta - OLD.volume;
            fee_delta := fee_delta - OLD.fees;
            ve33_delta := ve33_delta - OLD.ve33_fees;
        END IF;
    END IF;
    IF (count_delta, value_delta, fee_delta, ve33_delta) = (0, 0, 0, 0)
        OR row_data.hour < (SELECT since FROM overview_rollup_coverage) THEN
        RETURN NULL;
    END IF;
    SELECT chain_id INTO STRICT pool_chain FROM pool_keys WHERE pool_key_id = row_data.pool_key_id;
    PERFORM pg_advisory_xact_lock(hashtextextended('overview-token-rollup', pool_chain));
    -- The seed step includes every committed change to a pending pool itself.
    IF EXISTS (SELECT 1 FROM overview_rollup_pending
               WHERE chain_id = pool_chain AND pool_key_id = row_data.pool_key_id) THEN
        RETURN NULL;
    END IF;

    FOREACH is_daily IN ARRAY ARRAY[false, true] LOOP
        bucket_start := CASE WHEN is_daily THEN date_trunc('day', row_data.hour, 'UTC') ELSE row_data.hour END;
        IF count_delta = 1 THEN
            INSERT INTO overview_token_rollups AS r
                (metric, daily, bucket, chain_id, token, amount, fees, ve33_fees, source_rows)
            VALUES (metric_name, is_daily, bucket_start, pool_chain, row_data.token,
                    value_delta, fee_delta, ve33_delta, 1)
            ON CONFLICT (metric, daily, bucket, chain_id, token) DO UPDATE
                SET amount = r.amount + EXCLUDED.amount, fees = r.fees + EXCLUDED.fees,
                    ve33_fees = r.ve33_fees + EXCLUDED.ve33_fees, source_rows = r.source_rows + 1;
        ELSE
            UPDATE overview_token_rollups
            SET amount = amount + value_delta, fees = fees + fee_delta,
                ve33_fees = ve33_fees + ve33_delta, source_rows = source_rows + count_delta
            WHERE (metric, daily, bucket, chain_id, token) = (metric_name, is_daily, bucket_start, pool_chain, row_data.token);
            IF NOT FOUND THEN RAISE EXCEPTION 'missing overview rollup source bucket'; END IF;
            IF count_delta = -1 THEN
                DELETE FROM overview_token_rollups
                WHERE (metric, daily, bucket, chain_id, token) = (metric_name, is_daily, bucket_start, pool_chain, row_data.token)
                    AND source_rows = 0;
            END IF;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

-- PostgreSQL planned this function's queries anew on every call.
ALTER FUNCTION maintain_hourly_pool_price_history() SET plan_cache_mode = 'force_generic_plan';

-- Repairs existing hours, newest first. The last day of each chain is repaired here,
-- while the workers wait: they still write to those hours, and current prices come
-- from them. pg_cron does the rest, for 10 seconds of every minute, and unschedules
-- itself. A step that meets a removal of the same blocks fails, and the next minute
-- tries again. Dust limits already stored in later hours stay as they are.
CREATE TABLE passing_price_repair
(
    chain_id   int8        NOT NULL PRIMARY KEY,
    from_block int8        NOT NULL, -- repaired from this block on
    done       boolean     NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION repair_passing_prices_step(p_batch int DEFAULT 1000, p_budget interval DEFAULT '10 seconds')
    RETURNS boolean -- whether every chain is done
AS
$$
DECLARE
    v_started timestamptz := clock_timestamp();
    v_repair  passing_price_repair%ROWTYPE;
    v_block   int8;
BEGIN
    WHILE clock_timestamp() - v_started < p_budget LOOP
        SELECT *
        INTO v_repair
        FROM passing_price_repair
        WHERE NOT done
        ORDER BY chain_id
        LIMIT 1
        FOR UPDATE SKIP LOCKED;

        IF NOT FOUND THEN
            IF EXISTS (SELECT 1 FROM passing_price_repair WHERE NOT done) THEN
                RETURN false; -- another session is on the last chain
            END IF;
            IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
                PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'repair_passing_prices';
            END IF;
            RETURN true;
        END IF;

        FOR v_block IN
            SELECT block_number
            FROM blocks
            WHERE chain_id = v_repair.chain_id
              AND block_number < v_repair.from_block
            ORDER BY block_number DESC
            LIMIT p_batch
        LOOP
            PERFORM ignore_passing_prices(v_repair.chain_id, v_block);
            v_repair.from_block := v_block;
            EXIT WHEN clock_timestamp() - v_started >= p_budget;
        END LOOP;

        UPDATE passing_price_repair
        SET from_block = v_repair.from_block,
            done       = NOT FOUND, -- the loop found no more blocks
            updated_at = clock_timestamp()
        WHERE chain_id = v_repair.chain_id;
    END LOOP;

    RETURN false;
END;
$$ LANGUAGE plpgsql;

DO
$$
    DECLARE
        v_chain_id   int8;
        v_from_block int8;
    BEGIN
        FOR v_chain_id IN SELECT DISTINCT chain_id FROM hourly_price_data LOOP
            SELECT block_number
            INTO STRICT v_from_block
            FROM blocks
            WHERE chain_id = v_chain_id
              AND block_time >= (SELECT date_trunc('hour', MAX(block_time)) - INTERVAL '24 hours'
                                 FROM blocks
                                 WHERE chain_id = v_chain_id)
            ORDER BY block_time, block_number
            LIMIT 1;

            PERFORM ignore_passing_prices(chain_id, block_number)
            FROM blocks
            WHERE chain_id = v_chain_id
              AND block_number >= v_from_block;

            INSERT INTO passing_price_repair (chain_id, from_block) VALUES (v_chain_id, v_from_block);
        END LOOP;

        IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
            PERFORM cron.schedule('repair_passing_prices', '* * * * *', 'SELECT repair_passing_prices_step();');
        ELSE
            RAISE NOTICE 'pg_cron not installed; run SELECT repair_passing_prices_step() until it returns true to repair older hours.';
        END IF;
    END;
$$;
