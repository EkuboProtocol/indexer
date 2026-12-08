-- Additive only. No population or changes to existing pool queries/triggers.
SET LOCAL lock_timeout = '5s';

CREATE TABLE starknet_launchy_events (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    transaction_index int4 NOT NULL,
    event_index int4 NOT NULL,
    transaction_hash numeric NOT NULL,
    emitter numeric NOT NULL,
    event_id int8 GENERATED ALWAYS AS
        (compute_event_id(block_number, transaction_index, event_index)) STORED,
    factory numeric NOT NULL,
    factory_class numeric NOT NULL,
    kind text NOT NULL CHECK (kind IN ('created', 'launched', 'claim', 'payout',
        'template', 'core', 'positions', 'platform', 'pause', 'oracle')),
    token numeric,
    token_class numeric,
    fields jsonb NOT NULL,
    PRIMARY KEY (chain_id, event_id),
    FOREIGN KEY (chain_id, block_number) REFERENCES blocks ON DELETE CASCADE,
    CHECK ((token IS NOT NULL) = (kind IN ('created', 'launched', 'claim', 'payout')))
);

CREATE INDEX ON starknet_launchy_events (chain_id, block_number);
CREATE INDEX ON starknet_launchy_events (chain_id, factory, kind, event_id DESC) WHERE token IS NULL;
CREATE UNIQUE INDEX ON starknet_launchy_events (chain_id, token, kind) WHERE kind IN ('created', 'launched');
CREATE INDEX ON starknet_launchy_events (chain_id, token, kind, event_id DESC) WHERE kind IN ('claim', 'payout');
CREATE UNIQUE INDEX ON starknet_launchy_events (chain_id, ((fields->>'core')::numeric), ((fields->>'pool_id')::numeric)) WHERE kind = 'launched';

CREATE TRIGGER no_updates_starknet_launchy_events
    BEFORE UPDATE ON starknet_launchy_events
    FOR EACH ROW EXECUTE FUNCTION block_updates();

-- Installed by the reconciled import, not by the migration or by a live
-- binary starting on a pre-existing shared cursor. One row per reader Core.
-- The anchor must be in blocks (including an explicitly imported empty anchor).
CREATE TABLE starknet_launchy_coverage (
    chain_id int8 NOT NULL,
    core_address numeric NOT NULL,
    from_block int8 NOT NULL CHECK (from_block = 15224896),
    anchor_block int8 NOT NULL CHECK (anchor_block >= from_block),
    through_block int8 NOT NULL CHECK (through_block >= anchor_block),
    through_hash numeric,
    PRIMARY KEY (chain_id, core_address),
    FOREIGN KEY (chain_id, anchor_block) REFERENCES blocks ON DELETE CASCADE
);

CREATE INDEX ON starknet_launchy_coverage (chain_id, anchor_block);

-- A rewind drops readiness immediately, even if performed by the old binary.
-- The surviving prefix can advance again only via the new writer.
CREATE FUNCTION rewind_starknet_launchy_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM starknet_launchy_coverage WHERE chain_id = NEW.chain_id
        AND (anchor_block > NEW.order_key OR
             (NEW.order_key = OLD.order_key AND OLD.unique_key IS NOT NULL AND NEW.unique_key IS DISTINCT FROM OLD.unique_key));
    UPDATE starknet_launchy_coverage SET through_block = NEW.order_key, through_hash = NEW.unique_key
    WHERE chain_id = NEW.chain_id AND through_block >= NEW.order_key;
    RETURN NULL;
END; $$;
CREATE TRIGGER rewind_starknet_launchy_coverage AFTER UPDATE ON indexer_cursor
    FOR EACH ROW WHEN (NEW.order_key < OLD.order_key OR
        (NEW.order_key = OLD.order_key AND NEW.unique_key IS DISTINCT FROM OLD.unique_key))
    EXECUTE FUNCTION rewind_starknet_launchy_coverage();

CREATE VIEW starknet_launchy_coverage_v1 AS
SELECT c.*, a.block_hash AS anchor_hash,
       COALESCE(i.order_key = c.through_block AND c.through_hash IS NOT NULL
                AND i.unique_key = c.through_hash AND i.head_block_number = i.order_key
                AND i.head_block_hash = i.unique_key, false) AS ready
FROM starknet_launchy_coverage c
JOIN blocks a ON a.chain_id = c.chain_id AND a.block_number = c.anchor_block
LEFT JOIN indexer_cursor i ON i.chain_id = c.chain_id;

-- Origin is independent of the current route policy. A created but unlaunched
-- token is not tagged. A class unknown to this integration never appears here.
CREATE VIEW starknet_launchy_origin_v1 AS
SELECT l.chain_id, l.token AS token_address, 'launchy'::text AS origin,
       l.factory, l.factory_class, l.token_class,
       (c.fields->>'name_word')::numeric AS name_word,
       (c.fields->>'symbol_word')::numeric AS symbol_word,
       (c.fields->>'initial_supply')::numeric AS initial_supply,
       c.event_id AS creation_event_id, c.block_number AS creation_block_number,
       cb.block_hash AS creation_block_hash, c.transaction_hash AS creation_transaction_hash,
       c.transaction_index AS creation_transaction_index, c.event_index AS creation_event_index,
       l.event_id AS launch_event_id, l.block_number AS launch_block_number,
       l.transaction_hash AS launch_transaction_hash,
       l.transaction_index AS launch_transaction_index, l.event_index AS launch_event_index,
       b.block_hash AS launch_block_hash, EXTRACT(EPOCH FROM b.block_time)::int8 AS launch_start
FROM starknet_launchy_events l
JOIN starknet_launchy_events c ON (c.chain_id, c.token, c.factory) = (l.chain_id, l.token, l.factory)
    AND c.kind = 'created' AND c.event_id < l.event_id AND c.token_class = l.token_class
JOIN blocks b ON b.chain_id = l.chain_id AND b.block_number = l.block_number
JOIN blocks cb ON cb.chain_id = c.chain_id AND cb.block_number = c.block_number
WHERE l.kind = 'launched';

CREATE VIEW starknet_launchy_pools_v1 AS
SELECT o.*, (l.fields->>'core')::numeric AS core_address,
       (l.fields->>'pool_id')::numeric AS pool_id,
       (l.fields->>'token0')::numeric AS token0, (l.fields->>'token1')::numeric AS token1,
       (l.fields->>'fee')::numeric AS fee, (l.fields->>'spacing')::int4 AS tick_spacing,
       (l.fields->>'quote')::numeric AS quote_address,
       (l.fields->>'token1')::numeric = o.token_address AS token_is_token1,
       (l.fields->>'guard')::numeric AS pool_extension, (l.fields->>'guard_class')::numeric AS guard_class,
       (l.fields->>'locker')::numeric AS positions_address, (l.fields->>'position')::numeric AS position_id,
       (l.fields->>'creator_buy_bps')::int4 AS creator_buy_bps,
       o.launch_start + (l.fields->>'duration')::int8 AS protection_expiry,
       compute_event_id(l.block_number, l.transaction_index, (l.fields->>'init_index')::int4) AS initialization_event_id,
       compute_event_id(l.block_number, l.transaction_index, (l.fields->>'deposit_index')::int4) AS position_event_id,
       r.event_id AS registration_event_id, r.call_points,
       cov.through_block AS coverage_through_block, cov.through_hash AS coverage_through_hash,
       COALESCE(cov.ready AND r.call_points = 49 AND r.event_id IS NOT NULL, false) AS ready
FROM starknet_launchy_events l
JOIN starknet_launchy_origin_v1 o ON o.chain_id = l.chain_id AND o.launch_event_id = l.event_id
LEFT JOIN starknet_launchy_coverage_v1 cov ON cov.chain_id = l.chain_id AND cov.core_address = (l.fields->>'core')::numeric
LEFT JOIN LATERAL (
    SELECT r.event_id, r.call_points
    FROM starknet_extension_call_points r
    WHERE r.chain_id = l.chain_id AND r.emitter = (l.fields->>'core')::numeric
      AND r.pool_extension = (l.fields->>'guard')::numeric
    ORDER BY r.event_id DESC LIMIT 1
) r ON true
WHERE l.kind = 'launched' AND l.fields->>'route_model' = '1';
