-- Keep the pool API's post-swap prices and all swaps, including dust and
-- TWAMM core swaps. The pair OHLC table uses a different price and filter.
SET LOCAL lock_timeout = '15min';
LOCK TABLE blocks IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE hourly_pool_price_history (
    pool_key_id bigint NOT NULL REFERENCES pool_keys (pool_key_id),
    hour timestamptz NOT NULL,
    open_sqrt_ratio numeric NOT NULL,
    high_sqrt_ratio numeric NOT NULL,
    low_sqrt_ratio numeric NOT NULL,
    close_sqrt_ratio numeric NOT NULL,
    open_time timestamptz NOT NULL,
    open_event_id bigint NOT NULL,
    close_time timestamptz NOT NULL,
    close_event_id bigint NOT NULL,
    volume0 numeric NOT NULL,
    volume1 numeric NOT NULL,
    swap_count bigint NOT NULL,
    PRIMARY KEY (pool_key_id, hour)
);

CREATE FUNCTION summarize_pool_price_hours(p_pool bigint, p_start timestamptz, p_end timestamptz)
RETURNS SETOF hourly_pool_price_history
LANGUAGE sql STABLE AS $$
    SELECT p_pool,
           date_bin(INTERVAL '1 hour', block_time, '2000-01-01 00:00:00+00'::timestamptz),
           (array_agg(sqrt_ratio_after ORDER BY block_time, event_id))[1],
           max(sqrt_ratio_after), min(sqrt_ratio_after),
           (array_agg(sqrt_ratio_after ORDER BY block_time DESC, event_id DESC))[1],
           min(block_time), (array_agg(event_id ORDER BY block_time, event_id))[1],
           max(block_time), (array_agg(event_id ORDER BY block_time DESC, event_id DESC))[1],
           sum(abs(delta0)), sum(abs(delta1)), count(*)
    FROM swaps
    WHERE pool_key_id = p_pool AND block_time >= p_start AND block_time < p_end
    GROUP BY 2;
$$;

-- Serialize a pool's backfill with its live changes. Each worker writes pools
-- on its own chain, and each backfill transaction touches only one pool.
CREATE FUNCTION maintain_hourly_pool_price_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    s record;
BEGIN
    FOR s IN
        SELECT pool_key_id,
               date_bin(INTERVAL '1 hour', block_time, '2000-01-01 00:00:00+00'::timestamptz) AS hour,
               (array_agg(sqrt_ratio_after ORDER BY block_time, event_id))[1] AS open_price,
               max(sqrt_ratio_after) AS high_price, min(sqrt_ratio_after) AS low_price,
               (array_agg(sqrt_ratio_after ORDER BY block_time DESC, event_id DESC))[1] AS close_price,
               min(block_time) AS open_time, (array_agg(event_id ORDER BY block_time, event_id))[1] AS open_id,
               max(block_time) AS close_time, (array_agg(event_id ORDER BY block_time DESC, event_id DESC))[1] AS close_id,
               sum(abs(delta0)) AS volume0, sum(abs(delta1)) AS volume1, count(*) AS n
        FROM changed_swaps
        GROUP BY 1, 2 ORDER BY 1, 2
    LOOP
        PERFORM pg_advisory_xact_lock(s.pool_key_id);

        IF TG_OP = 'DELETE' THEN
            -- Cascade deletes can remove several swaps in one statement.
            -- Rebuild the affected hour once, from the surviving swaps.
            DELETE FROM hourly_pool_price_history WHERE pool_key_id = s.pool_key_id AND hour = s.hour;
            IF FOUND THEN
                INSERT INTO hourly_pool_price_history
                SELECT * FROM summarize_pool_price_hours(s.pool_key_id, s.hour, s.hour + INTERVAL '1 hour');
            END IF;
            CONTINUE;
        END IF;

        UPDATE hourly_pool_price_history h SET
            open_sqrt_ratio = CASE WHEN (s.open_time, s.open_id) < (h.open_time, h.open_event_id) THEN s.open_price ELSE h.open_sqrt_ratio END,
            open_event_id = CASE WHEN (s.open_time, s.open_id) < (h.open_time, h.open_event_id) THEN s.open_id ELSE h.open_event_id END,
            open_time = least(h.open_time, s.open_time),
            high_sqrt_ratio = greatest(h.high_sqrt_ratio, s.high_price),
            low_sqrt_ratio = least(h.low_sqrt_ratio, s.low_price),
            close_sqrt_ratio = CASE WHEN (s.close_time, s.close_id) > (h.close_time, h.close_event_id) THEN s.close_price ELSE h.close_sqrt_ratio END,
            close_event_id = CASE WHEN (s.close_time, s.close_id) > (h.close_time, h.close_event_id) THEN s.close_id ELSE h.close_event_id END,
            close_time = greatest(h.close_time, s.close_time),
            volume0 = h.volume0 + s.volume0, volume1 = h.volume1 + s.volume1,
            swap_count = h.swap_count + s.n
        WHERE h.pool_key_id = s.pool_key_id AND h.hour = s.hour;

        IF NOT FOUND THEN
            -- The first post-migration write in an existing hour must also
            -- include swaps written before the trigger was installed.
            INSERT INTO hourly_pool_price_history
            SELECT * FROM summarize_pool_price_hours(s.pool_key_id, s.hour, s.hour + INTERVAL '1 hour');
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER insert_hourly_pool_price_history
AFTER INSERT ON swaps REFERENCING NEW TABLE AS changed_swaps
FOR EACH STATEMENT EXECUTE FUNCTION maintain_hourly_pool_price_history();

CREATE TRIGGER delete_hourly_pool_price_history
AFTER DELETE ON swaps REFERENCING OLD TABLE AS changed_swaps
FOR EACH STATEMENT EXECUTE FUNCTION maintain_hourly_pool_price_history();

CREATE TABLE hourly_pool_price_backfill (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    through_pool bigint NOT NULL DEFAULT 0,
    last_pool bigint NOT NULL,
    next_hour timestamptz NOT NULL DEFAULT '-infinity'
);

INSERT INTO hourly_pool_price_backfill (last_pool)
SELECT coalesce(max(pool_key_id), 0) FROM pool_keys;

CREATE FUNCTION backfill_hourly_pool_price_step(p_hours integer DEFAULT 24) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    progress hourly_pool_price_backfill%ROWTYPE;
    pool bigint;
    first_hour timestamptz;
    end_hour timestamptz;
BEGIN
    IF p_hours < 1 OR p_hours > 24 THEN
        RAISE EXCEPTION 'Backfill batch hours must be between 1 and 24';
    END IF;
    SELECT * INTO STRICT progress FROM hourly_pool_price_backfill FOR UPDATE;
    IF progress.through_pool >= progress.last_pool THEN RETURN false; END IF;
    SELECT min(pool_key_id) INTO pool FROM pool_keys
    WHERE pool_key_id > progress.through_pool AND pool_key_id <= progress.last_pool;
    IF pool IS NULL THEN
        UPDATE hourly_pool_price_backfill SET through_pool = last_pool, next_hour = '-infinity';
        RETURN false;
    END IF;

    PERFORM pg_advisory_xact_lock(pool);
    SELECT date_bin(INTERVAL '1 hour', block_time, '2000-01-01 00:00:00+00'::timestamptz)
    INTO first_hour FROM swaps
    WHERE pool_key_id = pool AND block_time >= progress.next_hour
    ORDER BY block_time LIMIT 1;
    IF NOT FOUND THEN
        UPDATE hourly_pool_price_backfill SET through_pool = pool, next_hour = '-infinity';
        RETURN true;
    END IF;

    end_hour := first_hour + p_hours * INTERVAL '1 hour';
    INSERT INTO hourly_pool_price_history
    SELECT * FROM summarize_pool_price_hours(pool, first_hour, end_hour)
    ON CONFLICT (pool_key_id, hour) DO NOTHING;
    UPDATE hourly_pool_price_backfill SET next_hour = end_hour;
    RETURN true;
END;
$$;
