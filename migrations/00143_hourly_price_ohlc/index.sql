-- Hourly open, high, low and close per pair in hourly_price_data, so the API's
-- pair price history (/price/{chainId}/{base}/{quote}/history) and candles
-- (/ohlc) can read one row per pair per hour instead of every swap.
--
-- hourly_price_data already holds k_volume = sum |d0 * d1| and total =
-- sum d1^2 per (chain_id, token0, token1, hour), which give the VWAP. This adds,
-- over the hour's qualifying swaps only:
--
--   min_price, max_price      lowest and highest |delta1 / delta0|
--   open_price, close_price   that price for the first and last swap, ordered
--                             by event_id (open_event_id, close_event_id)
--   volume0, volume1          sum |delta0| and sum |delta1|
--   swap_count                number of qualifying swaps
--
-- The price is the same NUMERIC expression the API computes from swaps today,
-- so min, max, open and close are byte-identical to it for the same swaps.
--
-- Dust filter. A swap qualifies when delta0 and delta1 are both non-zero and
-- |delta0| > dust_threshold0 and |delta1| > dust_threshold1, which is the
-- filter getPriceHistory applies to min/max and getPairOhlcHistory to every
-- column. The API picks each token's threshold at query time: 0.01 ETH of the
-- token at its ETH VWAP over the last 24 hours (pair with token 0, the native
-- token on EVM chains), or 0 when the token has no such pair. Here the same
-- formula is evaluated once per pair-hour, when the hour's first swap arrives,
-- over the 24 complete hours before that hour (hourly_price_dust_threshold),
-- and stored in the row. Every later swap of the hour, a reorg recompute and
-- the backfill use the stored value, so the row never depends on when it was
-- computed. The difference from today: an hour is filtered at the token's
-- price then, not at today's price. Starknet has no token 0, so its
-- thresholds are 0 here exactly as in the API.
--
-- Ordering. open and close order swaps by event_id, the API by (block_time,
-- event_id). event_id is (block_number, transaction_index, event_index) and
-- block times never decrease with block number, so the two agree.
--
-- Reorgs. Deleting a swap takes its k_volume and total back out as before. If
-- it qualified, the hour's OHLC columns are recomputed from the swaps that
-- remain (refresh_hourly_price_ohlc): min, max, open and close cannot be
-- un-applied incrementally. Reorgs are shallow, so this touches one hour of one
-- pair per deleted qualifying swap.
--
-- Rows written before this migration have NULL dust thresholds and OHLC
-- columns until backfill_hourly_price_ohlc fills them; see the README. A swap
-- landing in such a row (only the hour this deploys in) recomputes the row
-- from swaps instead of applying incrementally, so the backfill and the live
-- trigger can overlap.
--
-- Locks: ALTER TABLE hourly_price_data takes ACCESS EXCLUSIVE, which the
-- workers' swap trigger conflicts with, so park them on blocks first (the
-- 00120/00123 pattern). The column additions are metadata-only.
SET LOCAL lock_timeout = '15min';
LOCK TABLE blocks IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE hourly_price_data
    ADD COLUMN dust_threshold0 NUMERIC,
    ADD COLUMN dust_threshold1 NUMERIC,
    ADD COLUMN min_price       NUMERIC,
    ADD COLUMN max_price       NUMERIC,
    ADD COLUMN open_price      NUMERIC,
    ADD COLUMN open_event_id   int8,
    ADD COLUMN close_price     NUMERIC,
    ADD COLUMN close_event_id  int8,
    ADD COLUMN volume0         NUMERIC,
    ADD COLUMN volume1         NUMERIC,
    ADD COLUMN swap_count      int4;

-- 0.01 ETH of p_token at its ETH VWAP over the 24 hours before p_hour; the
-- API's dustThreshold() in routes/prices with the window fixed to the hour.
CREATE FUNCTION hourly_price_dust_threshold(p_chain_id int8, p_token NUMERIC, p_hour timestamptz)
    RETURNS NUMERIC
AS
$$
DECLARE
    v_total    NUMERIC;
    v_k_volume NUMERIC;
BEGIN
    IF p_token = 0 THEN
        RETURN 10000000000000000;
    END IF;

    SELECT SUM(total), SUM(k_volume)
    INTO v_total, v_k_volume
    FROM hourly_price_data
    WHERE chain_id = p_chain_id
      AND token0 = 0
      AND token1 = p_token
      AND hour >= p_hour - INTERVAL '24 hours'
      AND hour < p_hour;

    IF v_total IS NULL OR v_k_volume IS NULL OR v_k_volume <= 0 THEN
        RETURN 0;
    END IF;

    RETURN GREATEST(0, ROUND(10000000000000000 * v_total / v_k_volume));
END;
$$ LANGUAGE plpgsql STABLE;

-- Recompute one row's OHLC columns from swaps, keeping its stored thresholds
-- (or fixing them now if the row has none yet).
CREATE FUNCTION refresh_hourly_price_ohlc(p_chain_id int8, p_token0 NUMERIC, p_token1 NUMERIC, p_hour timestamptz)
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

-- Add (p_sign = 1) or remove (p_sign = -1) one swap's contribution.
CREATE FUNCTION apply_swap_to_hourly_price_data(
    p_chain_id int8,
    p_token0 NUMERIC,
    p_token1 NUMERIC,
    p_hour timestamptz,
    p_event_id int8,
    p_delta0 NUMERIC,
    p_delta1 NUMERIC,
    p_sign int
)
    RETURNS void
AS
$$
DECLARE
    v_k_volume  NUMERIC := ABS(p_delta0 * p_delta1);
    v_total     NUMERIC := p_delta1 * p_delta1;
    v_t0        NUMERIC;
    v_t1        NUMERIC;
    v_found     boolean;
    v_qualifies boolean;
    v_price     NUMERIC;
BEGIN
    IF v_k_volume = 0 AND v_total = 0 THEN
        RETURN;
    END IF;

    SELECT dust_threshold0, dust_threshold1
    INTO v_t0, v_t1
    FROM hourly_price_data
    WHERE chain_id = p_chain_id
      AND token0 = p_token0
      AND token1 = p_token1
      AND hour = p_hour;
    v_found := FOUND;

    IF p_sign = -1 THEN
        UPDATE hourly_price_data
        SET k_volume = k_volume - v_k_volume,
            total    = total - v_total
        WHERE chain_id = p_chain_id
          AND token0 = p_token0
          AND token1 = p_token1
          AND hour = p_hour;

        DELETE
        FROM hourly_price_data
        WHERE chain_id = p_chain_id
          AND token0 = p_token0
          AND token1 = p_token1
          AND hour = p_hour
          AND k_volume = 0
          AND total = 0;

        -- Row gone, or not backfilled yet: nothing to recompute.
        IF FOUND OR v_t0 IS NULL THEN
            RETURN;
        END IF;

        IF p_delta0 <> 0 AND p_delta1 <> 0 AND ABS(p_delta0) > v_t0 AND ABS(p_delta1) > v_t1 THEN
            PERFORM refresh_hourly_price_ohlc(p_chain_id, p_token0, p_token1, p_hour);
        END IF;
        RETURN;
    END IF;

    IF v_found AND v_t0 IS NULL THEN
        -- Written before 00143 and not backfilled yet: complete it from swaps,
        -- which already include this one.
        UPDATE hourly_price_data
        SET k_volume = k_volume + v_k_volume,
            total    = total + v_total
        WHERE chain_id = p_chain_id
          AND token0 = p_token0
          AND token1 = p_token1
          AND hour = p_hour;
        PERFORM refresh_hourly_price_ohlc(p_chain_id, p_token0, p_token1, p_hour);
        RETURN;
    END IF;

    IF NOT v_found THEN
        v_t0 := hourly_price_dust_threshold(p_chain_id, p_token0, p_hour);
        v_t1 := hourly_price_dust_threshold(p_chain_id, p_token1, p_hour);
    END IF;

    v_qualifies := p_delta0 <> 0 AND p_delta1 <> 0 AND ABS(p_delta0) > v_t0 AND ABS(p_delta1) > v_t1;
    IF v_qualifies THEN
        v_price := ABS(p_delta1 / p_delta0);
    END IF;

    INSERT INTO hourly_price_data AS h (chain_id, token0, token1, hour, k_volume, total,
                                        dust_threshold0, dust_threshold1,
                                        min_price, max_price, open_price, open_event_id,
                                        close_price, close_event_id,
                                        volume0, volume1, swap_count)
    VALUES (p_chain_id, p_token0, p_token1, p_hour, v_k_volume, v_total,
            v_t0, v_t1,
            v_price, v_price, v_price, CASE WHEN v_qualifies THEN p_event_id END,
            v_price, CASE WHEN v_qualifies THEN p_event_id END,
            CASE WHEN v_qualifies THEN ABS(p_delta0) ELSE 0 END,
            CASE WHEN v_qualifies THEN ABS(p_delta1) ELSE 0 END,
            CASE WHEN v_qualifies THEN 1 ELSE 0 END)
    ON CONFLICT (chain_id, token0, token1, hour) DO UPDATE
        SET k_volume       = h.k_volume + EXCLUDED.k_volume,
            total          = h.total + EXCLUDED.total,
            min_price      = LEAST(h.min_price, EXCLUDED.min_price),
            max_price      = GREATEST(h.max_price, EXCLUDED.max_price),
            open_price     = CASE
                                 WHEN h.open_event_id IS NULL OR EXCLUDED.open_event_id < h.open_event_id
                                     THEN COALESCE(EXCLUDED.open_price, h.open_price)
                                 ELSE h.open_price
                END,
            open_event_id  = LEAST(h.open_event_id, EXCLUDED.open_event_id),
            close_price    = CASE
                                 WHEN h.close_event_id IS NULL OR EXCLUDED.close_event_id > h.close_event_id
                                     THEN COALESCE(EXCLUDED.close_price, h.close_price)
                                 ELSE h.close_price
                END,
            close_event_id = GREATEST(h.close_event_id, EXCLUDED.close_event_id),
            volume0        = h.volume0 + EXCLUDED.volume0,
            volume1        = h.volume1 + EXCLUDED.volume1,
            swap_count     = h.swap_count + EXCLUDED.swap_count;
END;
$$ LANGUAGE plpgsql;

-- Same as 00026 except that hourly_price_data goes through
-- apply_swap_to_hourly_price_data.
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

	PERFORM apply_swap_to_hourly_price_data(
		rec.chain_id, v_token0, v_token1, v_hour, rec.event_id, rec.delta0, rec.delta1, sign
	);

	RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Fill the rows written before this migration, one chain at a time in primary
-- key order, at most p_limit rows per call. Pass the returned last key back in
-- until updated and examined are both 0. Rows that already have thresholds are
-- skipped, so it is idempotent and safe to run beside the live trigger.
CREATE FUNCTION backfill_hourly_price_ohlc(
    p_chain_id int8,
    p_after_token0 NUMERIC,
    p_after_token1 NUMERIC,
    p_after_hour timestamptz,
    p_limit int
)
    RETURNS TABLE
            (
                examined     int,
                updated      int,
                last_token0  NUMERIC,
                last_token1  NUMERIC,
                last_hour    timestamptz
            )
AS
$$
BEGIN
    RETURN QUERY
        WITH batch AS MATERIALIZED (
            SELECT h.token0, h.token1, h.hour, h.dust_threshold0
            FROM hourly_price_data h
            WHERE h.chain_id = p_chain_id
              AND (h.token0, h.token1, h.hour) > (p_after_token0, p_after_token1, p_after_hour)
            ORDER BY h.token0, h.token1, h.hour
            LIMIT p_limit
        ), targets AS MATERIALIZED (
            -- MATERIALIZED: inlined, the thresholds would be evaluated per swap.
            SELECT b.token0,
                   b.token1,
                   b.hour,
                   hourly_price_dust_threshold(p_chain_id, b.token0, b.hour) AS t0,
                   hourly_price_dust_threshold(p_chain_id, b.token1, b.hour) AS t1
            FROM batch b
            WHERE b.dust_threshold0 IS NULL
        ), agg AS (
            SELECT t.token0, t.token1, t.hour, t.t0, t.t1, q.*
            FROM targets t
                     CROSS JOIN LATERAL (
                SELECT MIN(price)                                   AS min_price,
                       MAX(price)                                   AS max_price,
                       (ARRAY_AGG(price ORDER BY event_id))[1]      AS open_price,
                       MIN(event_id)                                AS open_event_id,
                       (ARRAY_AGG(price ORDER BY event_id DESC))[1] AS close_price,
                       MAX(event_id)                                AS close_event_id,
                       COALESCE(SUM(volume0), 0)                    AS volume0,
                       COALESCE(SUM(volume1), 0)                    AS volume1,
                       COUNT(*)::int4                               AS swap_count
                FROM (SELECT s.event_id,
                             ABS(s.delta1 / s.delta0) AS price,
                             ABS(s.delta0)            AS volume0,
                             ABS(s.delta1)            AS volume1
                      FROM pool_keys pk
                               JOIN swaps s ON s.pool_key_id = pk.pool_key_id
                      WHERE pk.chain_id = p_chain_id
                        AND pk.token0 = t.token0
                        AND pk.token1 = t.token1
                        AND s.block_time >= t.hour
                        AND s.block_time < t.hour + INTERVAL '1 hour'
                        AND s.delta0 <> 0
                        AND s.delta1 <> 0
                        AND ABS(s.delta0) > t.t0
                        AND ABS(s.delta1) > t.t1) qualifying
                ) q
        ), written AS (
            UPDATE hourly_price_data h
                SET dust_threshold0 = agg.t0,
                    dust_threshold1 = agg.t1,
                    min_price = agg.min_price,
                    max_price = agg.max_price,
                    open_price = agg.open_price,
                    open_event_id = agg.open_event_id,
                    close_price = agg.close_price,
                    close_event_id = agg.close_event_id,
                    volume0 = agg.volume0,
                    volume1 = agg.volume1,
                    swap_count = agg.swap_count
                FROM agg
                WHERE h.chain_id = p_chain_id
                    AND h.token0 = agg.token0
                    AND h.token1 = agg.token1
                    AND h.hour = agg.hour
                    -- The live trigger may have filled it since the batch was read.
                    AND h.dust_threshold0 IS NULL
                RETURNING 1
        ), last_key AS (
            SELECT b.token0, b.token1, b.hour
            FROM batch b
            ORDER BY b.token0 DESC, b.token1 DESC, b.hour DESC
            LIMIT 1
        )
        SELECT (SELECT COUNT(*)::int FROM batch),
               (SELECT COUNT(*)::int FROM written),
               (SELECT lk.token0 FROM last_key lk),
               (SELECT lk.token1 FROM last_key lk),
               (SELECT lk.hour FROM last_key lk);
END;
$$ LANGUAGE plpgsql;

-- The backfill runs inside the database through pg_cron: every minute,
-- hourly_price_ohlc_backfill_step fills batches of 1000 rows for at most 10
-- seconds, keeping its place per chain in hourly_price_ohlc_backfill, and
-- unschedules itself once every chain is done. That holds it to a small
-- fraction of one core and never holds a row lock for more than 10 seconds.
-- Without pg_cron (local databases) run scripts/backfillHourlyPriceOhlc.ts.
CREATE TABLE hourly_price_ohlc_backfill
(
    chain_id    int8        NOT NULL PRIMARY KEY,
    last_token0 NUMERIC     NOT NULL DEFAULT -1,
    last_token1 NUMERIC     NOT NULL DEFAULT -1,
    last_hour   timestamptz NOT NULL DEFAULT 'epoch',
    examined    int8        NOT NULL DEFAULT 0,
    updated     int8        NOT NULL DEFAULT 0,
    done        boolean     NOT NULL DEFAULT false,
    updated_at  timestamptz
);

INSERT INTO hourly_price_ohlc_backfill (chain_id)
WITH RECURSIVE chains AS (
    SELECT MIN(chain_id) AS chain_id FROM hourly_price_data
    UNION ALL
    SELECT (SELECT MIN(h.chain_id) FROM hourly_price_data h WHERE h.chain_id > c.chain_id)
    FROM chains c
    WHERE c.chain_id IS NOT NULL
)
SELECT chain_id FROM chains WHERE chain_id IS NOT NULL;

CREATE FUNCTION hourly_price_ohlc_backfill_step(p_batch int DEFAULT 1000, p_budget interval DEFAULT '10 seconds')
    RETURNS int8
AS
$$
DECLARE
    v_started  timestamptz := clock_timestamp();
    v_progress hourly_price_ohlc_backfill%ROWTYPE;
    v_result   record;
    v_updated  int8        := 0;
BEGIN
    WHILE clock_timestamp() - v_started < p_budget LOOP
        SELECT *
        INTO v_progress
        FROM hourly_price_ohlc_backfill
        WHERE NOT done
        ORDER BY chain_id
        LIMIT 1
        FOR UPDATE SKIP LOCKED;

        IF NOT FOUND THEN
            IF NOT EXISTS (SELECT 1 FROM hourly_price_ohlc_backfill WHERE NOT done)
                AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
                PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'hourly_price_ohlc_backfill';
            END IF;
            RETURN v_updated;
        END IF;

        SELECT *
        INTO v_result
        FROM backfill_hourly_price_ohlc(v_progress.chain_id, v_progress.last_token0, v_progress.last_token1,
                                        v_progress.last_hour, p_batch);

        UPDATE hourly_price_ohlc_backfill
        SET last_token0 = COALESCE(v_result.last_token0, last_token0),
            last_token1 = COALESCE(v_result.last_token1, last_token1),
            last_hour   = COALESCE(v_result.last_hour, last_hour),
            examined    = examined + v_result.examined,
            updated     = updated + v_result.updated,
            done        = v_result.examined = 0,
            updated_at  = clock_timestamp()
        WHERE chain_id = v_progress.chain_id;

        v_updated := v_updated + v_result.updated;
    END LOOP;

    RETURN v_updated;
END;
$$ LANGUAGE plpgsql;

DO
$$
    DECLARE
        job_id int8;
    BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
            RAISE NOTICE 'pg_cron not installed; run scripts/backfillHourlyPriceOhlc.ts to backfill hourly OHLC.';
            RETURN;
        END IF;

        SELECT jobid INTO job_id FROM cron.job WHERE jobname = 'hourly_price_ohlc_backfill';
        IF job_id IS NOT NULL THEN
            PERFORM cron.unschedule(job_id);
        END IF;

        PERFORM cron.schedule(
            'hourly_price_ohlc_backfill',
            '* * * * *',
            'SELECT hourly_price_ohlc_backfill_step();'
        );
    END;
$$;
