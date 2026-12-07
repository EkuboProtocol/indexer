-- Hourly prices stay authoritative. Existing readers are unchanged.
CREATE TABLE erc20_tokens_usd_prices_daily
(
    chain_id      int8             NOT NULL,
    token_address NUMERIC          NOT NULL,
    day_start     timestamptz      NOT NULL,
    "timestamp"   timestamptz      NOT NULL,
    source        CHAR(3)          NOT NULL,
    value         DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (chain_id, token_address, day_start) INCLUDE (value)
);
CREATE INDEX ON erc20_tokens_usd_prices_daily (day_start);

-- The singleton serializes prune and each short backfill merge. Prune does
-- not wait for the initial snapshot copy. NULL coverage means not ready.
CREATE TABLE erc20_tokens_usd_prices_daily_state
(
    singleton           BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    retain_from         timestamptz,
    coverage_start      timestamptz
);
INSERT INTO erc20_tokens_usd_prices_daily_state DEFAULT VALUES;

-- Drain old prune executions before applying this migration: a call already
-- using the old function body cannot maintain the new daily table.
CREATE OR REPLACE FUNCTION prune_erc20_tokens_usd_prices(
    p_as_of timestamptz DEFAULT CURRENT_TIMESTAMP
)
    RETURNS BIGINT
    LANGUAGE plpgsql
AS
$$
DECLARE
    pruned BIGINT;
    oldest_hour timestamptz := p_as_of - INTERVAL '31 days';
    oldest_day timestamptz;
BEGIN
    UPDATE erc20_tokens_usd_prices_daily_state
    SET retain_from = GREATEST(retain_from, oldest_hour)
    WHERE singleton
    RETURNING retain_from INTO STRICT oldest_hour;
    oldest_day := date_trunc('day', oldest_hour, 'UTC');

    WITH pruned_prices AS (
        DELETE FROM erc20_tokens_usd_prices
        WHERE "timestamp" < p_as_of - INTERVAL '1 day'
          AND (valid_until IS NULL OR valid_until < p_as_of)
        RETURNING chain_id, token_address, "timestamp", source, value
    ),
    rolled_up AS (
        INSERT INTO erc20_tokens_usd_prices_hourly
            (chain_id, token_address, hour, "timestamp", source, value)
        SELECT DISTINCT ON (chain_id, token_address, hour)
               chain_id, token_address, hour, "timestamp", source, value
        FROM (
            SELECT chain_id,
                   token_address,
                   date_bin(INTERVAL '1 hour', "timestamp",
                            TIMESTAMPTZ '2000-01-01 00:00:00+00') AS hour,
                   "timestamp",
                   source,
                   value
            FROM pruned_prices
        ) binned
        ORDER BY chain_id, token_address, hour, "timestamp" DESC, source DESC
        ON CONFLICT (chain_id, token_address, hour) DO UPDATE
            SET "timestamp" = excluded."timestamp",
                source      = excluded.source,
                value       = excluded.value
        WHERE (excluded."timestamp", excluded.source)
                  > (erc20_tokens_usd_prices_hourly."timestamp",
                     erc20_tokens_usd_prices_hourly.source)
        RETURNING chain_id, token_address, hour, "timestamp", source, value
    ), daily AS (
        INSERT INTO erc20_tokens_usd_prices_daily
            (chain_id, token_address, day_start, "timestamp", source, value)
        SELECT DISTINCT ON (chain_id, token_address, date_trunc('day', hour, 'UTC'))
               chain_id, token_address, date_trunc('day', hour, 'UTC'), "timestamp", source, value
        FROM rolled_up
        WHERE hour >= oldest_hour
        ORDER BY chain_id, token_address, date_trunc('day', hour, 'UTC'), "timestamp" DESC, source DESC
        ON CONFLICT (chain_id, token_address, day_start) DO UPDATE
            SET "timestamp" = excluded."timestamp",
                source = excluded.source,
                value = excluded.value
        WHERE (excluded."timestamp", excluded.source) >
              (erc20_tokens_usd_prices_daily."timestamp", erc20_tokens_usd_prices_daily.source)
    )
    SELECT COUNT(*) INTO pruned FROM pruned_prices;

    DELETE FROM erc20_tokens_usd_prices_hourly WHERE hour < oldest_hour;

    -- When a token's last hour in the partial day expires, all of its
    -- earlier hours have already expired too.
    DELETE FROM erc20_tokens_usd_prices_daily
    WHERE day_start < oldest_day
       OR (day_start = oldest_day
           AND date_bin(INTERVAL '1 hour', "timestamp", TIMESTAMPTZ '2000-01-01 00:00:00+00') < oldest_hour);

    RETURN pruned;
END;
$$;
