\set ON_ERROR_STOP on
SET TIME ZONE 'UTC';
SET statement_timeout = '5min';

-- One consistent hourly snapshot without taking the prune lock. The temp
-- table survives the short merge transactions, but not a disconnect.
CREATE TEMP TABLE daily_price_seed AS
SELECT DISTINCT ON (chain_id, token_address, date_trunc('day', hour, 'UTC'))
       chain_id, token_address, date_trunc('day', hour, 'UTC') AS day_start,
       hour, "timestamp", source, value
FROM erc20_tokens_usd_prices_hourly
ORDER BY chain_id, token_address, date_trunc('day', hour, 'UTC'), hour DESC;
CREATE INDEX ON daily_price_seed (day_start);
ANALYZE daily_price_seed;

-- psql executes one transaction per day. Take the lock in its own statement
-- so the merge sees the latest committed retention floor in READ COMMITTED.
-- A newer prune close wins over the staged close; an expired hour never wins.
SELECT format($merge$
    BEGIN ISOLATION LEVEL READ COMMITTED;
    SET LOCAL lock_timeout = '1s';
    SET LOCAL statement_timeout = '2s';
    SELECT 1 FROM erc20_tokens_usd_prices_daily_state WHERE singleton FOR UPDATE;
    INSERT INTO erc20_tokens_usd_prices_daily (chain_id, token_address, day_start, "timestamp", source, value)
    SELECT s.chain_id, s.token_address, s.day_start, s."timestamp", s.source, s.value
    FROM daily_price_seed s CROSS JOIN erc20_tokens_usd_prices_daily_state c
    WHERE s.day_start = %L::timestamptz AND c.singleton
      AND s.hour >= COALESCE(c.retain_from, '-infinity'::timestamptz)
    ON CONFLICT (chain_id, token_address, day_start) DO UPDATE
        SET "timestamp" = excluded."timestamp", source = excluded.source, value = excluded.value
    WHERE (excluded."timestamp", excluded.source) >
          (erc20_tokens_usd_prices_daily."timestamp", erc20_tokens_usd_prices_daily.source);
    COMMIT;
$merge$, day_start)
FROM daily_price_seed GROUP BY day_start ORDER BY day_start
\gexec

-- Publish only after every day committed. Do not include the oldest staged
-- day: it may have been partial even before the first upgraded prune.
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '2s';
UPDATE erc20_tokens_usd_prices_daily_state
SET coverage_start = LEAST(coverage_start, (SELECT min(day_start) + INTERVAL '24 hours' FROM daily_price_seed))
WHERE singleton;
COMMIT;
