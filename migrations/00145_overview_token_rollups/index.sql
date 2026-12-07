-- Expand only. Take the write-conflicting locks before recording the seed set,
-- so each pool is either seeded from the old data or maintained from inception.
SET LOCAL lock_timeout = '2s';
LOCK TABLE hourly_tvl_delta_by_token, hourly_volume_by_token IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE overview_token_rollups (
    metric text NOT NULL CHECK (metric IN ('tvl', 'volume')),
    daily boolean NOT NULL,
    bucket timestamptz NOT NULL,
    chain_id bigint NOT NULL,
    token numeric NOT NULL,
    amount numeric NOT NULL,
    fees numeric NOT NULL,
    ve33_fees numeric NOT NULL,
    source_rows bigint NOT NULL CHECK (source_rows >= 0),
    PRIMARY KEY (metric, daily, bucket, chain_id, token)
);

CREATE TABLE overview_rollup_pending (
    chain_id bigint NOT NULL,
    pool_key_id bigint NOT NULL,
    PRIMARY KEY (chain_id, pool_key_id)
);

CREATE TABLE overview_rollup_coverage (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    since timestamptz NOT NULL
);

INSERT INTO overview_rollup_pending (chain_id, pool_key_id)
SELECT chain_id, pool_key_id FROM pool_keys;

INSERT INTO overview_rollup_coverage (since)
VALUES (date_trunc('day', now(), 'UTC') - interval '768 hours');

CREATE FUNCTION maintain_overview_token_rollups() RETURNS trigger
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
            DELETE FROM overview_token_rollups
            WHERE (metric, daily, bucket, chain_id, token) = (metric_name, is_daily, bucket_start, pool_chain, row_data.token)
                AND source_rows = 0;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER overview_tvl_rollup AFTER INSERT OR UPDATE OR DELETE ON hourly_tvl_delta_by_token
    FOR EACH ROW EXECUTE FUNCTION maintain_overview_token_rollups('tvl');
CREATE TRIGGER overview_volume_rollup AFTER INSERT OR UPDATE OR DELETE ON hourly_volume_by_token
    FOR EACH ROW EXECUTE FUNCTION maintain_overview_token_rollups('volume');

CREATE FUNCTION backfill_overview_token_rollups_step(batch_size integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    pool_chain bigint;
    pools bigint[];
    coverage_since timestamptz;
BEGIN
    IF batch_size NOT BETWEEN 1 AND 64 OR batch_size IS NULL THEN
        RAISE EXCEPTION 'overview rollup batch size must be between 1 and 64';
    END IF;
    SELECT chain_id INTO pool_chain FROM overview_rollup_pending ORDER BY chain_id, pool_key_id LIMIT 1;
    IF NOT FOUND THEN RETURN 0; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('overview-token-rollup', pool_chain));
    SELECT ARRAY(SELECT pool_key_id FROM overview_rollup_pending
                 WHERE chain_id = pool_chain ORDER BY pool_key_id LIMIT batch_size) INTO pools;
    SELECT since INTO STRICT coverage_since FROM overview_rollup_coverage;

    -- Use the existing (pool_key_id, hour, token) indexes. The lateral LIMIT
    -- prevents the planner from pulling this up into a full history scan.
    WITH source AS (
        SELECT 'tvl' AS metric, h.hour, h.token, h.delta AS amount, 0::numeric AS fees, 0::numeric AS ve33_fees
        FROM unnest(pools) AS p(id)
        CROSS JOIN LATERAL (SELECT hour, token, delta FROM hourly_tvl_delta_by_token
                            WHERE pool_key_id = p.id AND hour >= coverage_since LIMIT ALL) h
        UNION ALL
        SELECT 'volume', h.hour, h.token, h.volume, h.fees, h.ve33_fees
        FROM unnest(pools) AS p(id)
        CROSS JOIN LATERAL (SELECT hour, token, volume, fees, ve33_fees FROM hourly_volume_by_token
                            WHERE pool_key_id = p.id AND hour >= coverage_since LIMIT ALL) h
    )
    INSERT INTO overview_token_rollups AS r (metric, daily, bucket, chain_id, token, amount, fees, ve33_fees, source_rows)
    SELECT metric, d.daily, CASE WHEN d.daily THEN date_trunc('day', hour, 'UTC') ELSE hour END,
           pool_chain, token, sum(amount), sum(fees), sum(ve33_fees), count(*)
    FROM source CROSS JOIN (VALUES (false), (true)) d(daily)
    GROUP BY 1, 2, 3, 4, 5
    ON CONFLICT (metric, daily, bucket, chain_id, token) DO UPDATE
        SET amount = r.amount + EXCLUDED.amount, fees = r.fees + EXCLUDED.fees,
            ve33_fees = r.ve33_fees + EXCLUDED.ve33_fees, source_rows = r.source_rows + EXCLUDED.source_rows;

    DELETE FROM overview_rollup_pending WHERE chain_id = pool_chain AND pool_key_id = ANY(pools);
    RETURN cardinality(pools);
END;
$$;
