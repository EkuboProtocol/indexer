-- Additive only: EVM limit order book events and materialized resting depth
-- (EkuboProtocol/evm-contracts#410: LimitOrders.sol + LimitOrdersManager.sol).
-- Nothing here touches existing pool views or per-swap triggers, and nothing is
-- written unless a worker configures LIMIT_ORDERS_V3_ADDRESS.
--
-- LimitOrders emits topicless (LOG0) logs distinguished unambiguously by byte
-- length:
--   * 104 bytes -> limit_order_takes
--   * 92 + 96 * n bytes (n >= 1) -> limit_order_set_batches +
--     limit_order_set_operations
--
-- LimitOrdersManager ERC-721 Transfer events reuse nonfungible_token_transfers
-- and nonfungible_token_owners (token_id = uint256(salt)).
--
-- Forward ingestion records every non-zero resting depth change in
-- limit_order_level_deltas (-removed / +size for set operations; greedy range
-- drain across [start_level, limit_level] in traversal order for takes).
-- Triggers maintain limit_order_levels and limit_order_books transactionally.
-- On AFTER DELETE, triggers join surviving blocks so multi-block ON DELETE
-- CASCADE rollbacks restore exact resting depth and last_event_id without
-- transient negative depths.

SET LOCAL lock_timeout = '5s';

CREATE TABLE limit_order_takes (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    transaction_index int4 NOT NULL,
    event_index int4 NOT NULL,
    transaction_hash numeric NOT NULL,
    emitter numeric NOT NULL,
    event_id int8 GENERATED ALWAYS AS
        (compute_event_id(block_number, transaction_index, event_index)) STORED,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    amount numeric NOT NULL,
    consume_all boolean NOT NULL,
    is_token1 boolean NOT NULL,
    start_level int4 NOT NULL CHECK (start_level BETWEEN -887228 AND 887228),
    limit_level int4 NOT NULL CHECK (limit_level BETWEEN -887228 AND 887228),
    book_side_is_token1 boolean NOT NULL,
    delta0 numeric NOT NULL,
    delta1 numeric NOT NULL,
    PRIMARY KEY (chain_id, event_id),
    FOREIGN KEY (chain_id, block_number)
        REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE
);

CREATE INDEX ON limit_order_takes (chain_id, block_number);
CREATE INDEX ON limit_order_takes (chain_id, emitter, token0, token1, event_id DESC);

CREATE TRIGGER no_updates_limit_order_takes
    BEFORE UPDATE ON limit_order_takes
    FOR EACH ROW EXECUTE FUNCTION block_updates();

CREATE TABLE limit_order_set_batches (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    transaction_index int4 NOT NULL,
    event_index int4 NOT NULL,
    transaction_hash numeric NOT NULL,
    emitter numeric NOT NULL,
    event_id int8 GENERATED ALWAYS AS
        (compute_event_id(block_number, transaction_index, event_index)) STORED,
    owner numeric NOT NULL,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    operations_count int4 NOT NULL CHECK (operations_count >= 1),
    delta0 numeric NOT NULL,
    delta1 numeric NOT NULL,
    PRIMARY KEY (chain_id, event_id),
    FOREIGN KEY (chain_id, block_number)
        REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE
);

CREATE INDEX ON limit_order_set_batches (chain_id, block_number);
CREATE INDEX ON limit_order_set_batches (chain_id, emitter, token0, token1, event_id DESC);

CREATE TRIGGER no_updates_limit_order_set_batches
    BEFORE UPDATE ON limit_order_set_batches
    FOR EACH ROW EXECUTE FUNCTION block_updates();

CREATE TABLE limit_order_set_operations (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    event_id int8 NOT NULL,
    op_index int4 NOT NULL CHECK (op_index >= 0),
    emitter numeric NOT NULL,
    owner numeric NOT NULL,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    salt numeric NOT NULL,
    is_token1 boolean NOT NULL,
    level int4 NOT NULL CHECK (level BETWEEN -8388608 AND 8388607),
    size numeric NOT NULL CHECK (size >= 0),
    placed boolean NOT NULL,
    previous_level int4 NOT NULL CHECK (previous_level BETWEEN -887228 AND 887228),
    removed numeric NOT NULL CHECK (removed >= 0),
    filled numeric NOT NULL CHECK (filled >= 0),
    CHECK (NOT placed OR (size > 0 AND level BETWEEN -887228 AND 887228)),
    PRIMARY KEY (chain_id, event_id, op_index),
    FOREIGN KEY (chain_id, event_id)
        REFERENCES limit_order_set_batches (chain_id, event_id) ON DELETE CASCADE,
    FOREIGN KEY (chain_id, block_number)
        REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE
);

CREATE INDEX ON limit_order_set_operations (chain_id, block_number);
CREATE INDEX ON limit_order_set_operations (chain_id, emitter, owner, salt, event_id DESC, op_index DESC);
CREATE INDEX ON limit_order_set_operations (chain_id, owner, salt, event_id DESC, op_index DESC);

CREATE TRIGGER no_updates_limit_order_set_operations
    BEFORE UPDATE ON limit_order_set_operations
    FOR EACH ROW EXECUTE FUNCTION block_updates();

CREATE TABLE limit_order_level_deltas (
    chain_id int8 NOT NULL,
    block_number int8 NOT NULL,
    event_id int8 NOT NULL,
    delta_index int4 NOT NULL CHECK (delta_index >= 0),
    emitter numeric NOT NULL,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    is_token1 boolean NOT NULL,
    level int4 NOT NULL CHECK (level BETWEEN -887228 AND 887228),
    depth_delta numeric NOT NULL CHECK (depth_delta <> 0),
    PRIMARY KEY (chain_id, event_id, delta_index),
    FOREIGN KEY (chain_id, block_number)
        REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE
);

CREATE INDEX ON limit_order_level_deltas (chain_id, block_number);
CREATE INDEX ON limit_order_level_deltas (chain_id, emitter, token0, token1, event_id DESC);
CREATE INDEX ON limit_order_level_deltas (chain_id, emitter, token0, token1, is_token1, level, event_id DESC);

CREATE TRIGGER no_updates_limit_order_level_deltas
    BEFORE UPDATE ON limit_order_level_deltas
    FOR EACH ROW EXECUTE FUNCTION block_updates();

CREATE TABLE limit_order_books (
    chain_id int8 NOT NULL,
    emitter numeric NOT NULL,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    last_event_id int8 NOT NULL,
    PRIMARY KEY (chain_id, emitter, token0, token1)
);

CREATE INDEX ON limit_order_books (chain_id, emitter, last_event_id);

CREATE TABLE limit_order_levels (
    chain_id int8 NOT NULL,
    emitter numeric NOT NULL,
    token0 numeric NOT NULL,
    token1 numeric NOT NULL CHECK (token0 < token1),
    is_token1 boolean NOT NULL,
    level int4 NOT NULL CHECK (level BETWEEN -887228 AND 887228),
    depth numeric NOT NULL CHECK (depth >= 0),
    last_event_id int8 NOT NULL,
    PRIMARY KEY (chain_id, emitter, token0, token1, is_token1, level)
);

CREATE INDEX ON limit_order_levels (chain_id, emitter, token0, token1, is_token1, level)
    INCLUDE (depth)
    WHERE depth > 0;

CREATE FUNCTION limit_order_advance_book(
    p_chain_id int8,
    p_emitter numeric,
    p_token0 numeric,
    p_token1 numeric,
    p_event_id int8
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO limit_order_books (chain_id, emitter, token0, token1, last_event_id)
    VALUES (p_chain_id, p_emitter, p_token0, p_token1, p_event_id)
    ON CONFLICT (chain_id, emitter, token0, token1)
    DO UPDATE SET last_event_id = EXCLUDED.last_event_id
    WHERE EXCLUDED.last_event_id > limit_order_books.last_event_id;
END;
$$;

CREATE FUNCTION recompute_limit_order_book(
    p_chain_id int8,
    p_emitter numeric,
    p_token0 numeric,
    p_token1 numeric
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    v_last_event_id int8;
BEGIN
    SELECT GREATEST(
        (
            SELECT MAX(t.event_id)
            FROM limit_order_takes t
            JOIN blocks b ON b.chain_id = t.chain_id AND b.block_number = t.block_number
            WHERE t.chain_id = p_chain_id
              AND t.emitter = p_emitter
              AND t.token0 = p_token0
              AND t.token1 = p_token1
        ),
        (
            SELECT MAX(s.event_id)
            FROM limit_order_set_batches s
            JOIN blocks b ON b.chain_id = s.chain_id AND b.block_number = s.block_number
            WHERE s.chain_id = p_chain_id
              AND s.emitter = p_emitter
              AND s.token0 = p_token0
              AND s.token1 = p_token1
        ),
        (
            SELECT MAX(d.event_id)
            FROM limit_order_level_deltas d
            JOIN blocks b ON b.chain_id = d.chain_id AND b.block_number = d.block_number
            WHERE d.chain_id = p_chain_id
              AND d.emitter = p_emitter
              AND d.token0 = p_token0
              AND d.token1 = p_token1
        )
    ) INTO v_last_event_id;

    IF v_last_event_id IS NULL THEN
        DELETE FROM limit_order_books
        WHERE chain_id = p_chain_id
          AND emitter = p_emitter
          AND token0 = p_token0
          AND token1 = p_token1;
    ELSE
        INSERT INTO limit_order_books (chain_id, emitter, token0, token1, last_event_id)
        VALUES (p_chain_id, p_emitter, p_token0, p_token1, v_last_event_id)
        ON CONFLICT (chain_id, emitter, token0, token1)
        DO UPDATE SET last_event_id = EXCLUDED.last_event_id
        WHERE limit_order_books.last_event_id IS DISTINCT FROM EXCLUDED.last_event_id;
    END IF;
END;
$$;

CREATE FUNCTION limit_order_event_after_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM limit_order_advance_book(
        NEW.chain_id, NEW.emitter, NEW.token0, NEW.token1, NEW.event_id
    );
    RETURN NULL;
END;
$$;

CREATE FUNCTION limit_order_event_after_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT DISTINCT chain_id, emitter, token0, token1
        FROM deleted_rows
    LOOP
        PERFORM recompute_limit_order_book(
            r.chain_id, r.emitter, r.token0, r.token1
        );
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER limit_order_takes_after_insert
    AFTER INSERT ON limit_order_takes
    FOR EACH ROW EXECUTE FUNCTION limit_order_event_after_insert();

CREATE TRIGGER limit_order_takes_after_delete
    AFTER DELETE ON limit_order_takes
    REFERENCING OLD TABLE AS deleted_rows
    FOR EACH STATEMENT EXECUTE FUNCTION limit_order_event_after_delete();

CREATE TRIGGER limit_order_set_batches_after_insert
    AFTER INSERT ON limit_order_set_batches
    FOR EACH ROW EXECUTE FUNCTION limit_order_event_after_insert();

CREATE TRIGGER limit_order_set_batches_after_delete
    AFTER DELETE ON limit_order_set_batches
    REFERENCING OLD TABLE AS deleted_rows
    FOR EACH STATEMENT EXECUTE FUNCTION limit_order_event_after_delete();

CREATE FUNCTION limit_order_level_deltas_after_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    v_depth numeric;
BEGIN
    UPDATE limit_order_levels
    SET depth = depth + NEW.depth_delta,
        last_event_id = GREATEST(last_event_id, NEW.event_id)
    WHERE chain_id = NEW.chain_id
      AND emitter = NEW.emitter
      AND token0 = NEW.token0
      AND token1 = NEW.token1
      AND is_token1 = NEW.is_token1
      AND level = NEW.level
    RETURNING depth INTO v_depth;

    IF NOT FOUND THEN
        INSERT INTO limit_order_levels (
            chain_id, emitter, token0, token1, is_token1, level, depth, last_event_id
        ) VALUES (
            NEW.chain_id, NEW.emitter, NEW.token0, NEW.token1, NEW.is_token1, NEW.level, NEW.depth_delta, NEW.event_id
        );
    ELSIF v_depth = 0 THEN
        DELETE FROM limit_order_levels
        WHERE chain_id = NEW.chain_id
          AND emitter = NEW.emitter
          AND token0 = NEW.token0
          AND token1 = NEW.token1
          AND is_token1 = NEW.is_token1
          AND level = NEW.level;
    END IF;

    PERFORM limit_order_advance_book(
        NEW.chain_id, NEW.emitter, NEW.token0, NEW.token1, NEW.event_id
    );

    RETURN NULL;
END;
$$;

CREATE FUNCTION limit_order_level_deltas_after_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    r record;
    b_rec record;
    v_depth numeric;
    v_last_event_id int8;
BEGIN
    FOR r IN
        SELECT DISTINCT chain_id, emitter, token0, token1, is_token1, level
        FROM deleted_rows
    LOOP
        SELECT COALESCE(SUM(d.depth_delta), 0), MAX(d.event_id)
        INTO v_depth, v_last_event_id
        FROM limit_order_level_deltas d
        JOIN blocks b ON b.chain_id = d.chain_id AND b.block_number = d.block_number
        WHERE d.chain_id = r.chain_id
          AND d.emitter = r.emitter
          AND d.token0 = r.token0
          AND d.token1 = r.token1
          AND d.is_token1 = r.is_token1
          AND d.level = r.level;

        IF v_depth = 0 OR v_last_event_id IS NULL THEN
            DELETE FROM limit_order_levels
            WHERE chain_id = r.chain_id
              AND emitter = r.emitter
              AND token0 = r.token0
              AND token1 = r.token1
              AND is_token1 = r.is_token1
              AND level = r.level;
        ELSE
            INSERT INTO limit_order_levels (
                chain_id, emitter, token0, token1, is_token1, level, depth, last_event_id
            ) VALUES (
                r.chain_id, r.emitter, r.token0, r.token1, r.is_token1, r.level, v_depth, v_last_event_id
            )
            ON CONFLICT (chain_id, emitter, token0, token1, is_token1, level)
            DO UPDATE SET
                depth = EXCLUDED.depth,
                last_event_id = EXCLUDED.last_event_id
            WHERE limit_order_levels.depth IS DISTINCT FROM EXCLUDED.depth
               OR limit_order_levels.last_event_id IS DISTINCT FROM EXCLUDED.last_event_id;
        END IF;
    END LOOP;

    FOR b_rec IN
        SELECT DISTINCT chain_id, emitter, token0, token1
        FROM deleted_rows
    LOOP
        PERFORM recompute_limit_order_book(
            b_rec.chain_id, b_rec.emitter, b_rec.token0, b_rec.token1
        );
    END LOOP;

    RETURN NULL;
END;
$$;

CREATE TRIGGER limit_order_level_deltas_after_insert
    AFTER INSERT ON limit_order_level_deltas
    FOR EACH ROW EXECUTE FUNCTION limit_order_level_deltas_after_insert();

CREATE TRIGGER limit_order_level_deltas_after_delete
    AFTER DELETE ON limit_order_level_deltas
    REFERENCING OLD TABLE AS deleted_rows
    FOR EACH STATEMENT EXECUTE FUNCTION limit_order_level_deltas_after_delete();

CREATE FUNCTION recompute_limit_order_book_state(
    p_chain_id int8,
    p_emitter numeric,
    p_token0 numeric,
    p_token1 numeric
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM limit_order_levels
    WHERE chain_id = p_chain_id
      AND emitter = p_emitter
      AND token0 = p_token0
      AND token1 = p_token1;

    INSERT INTO limit_order_levels (
        chain_id, emitter, token0, token1, is_token1, level, depth, last_event_id
    )
    SELECT p_chain_id,
           p_emitter,
           p_token0,
           p_token1,
           d.is_token1,
           d.level,
           SUM(d.depth_delta) AS depth,
           MAX(d.event_id) AS last_event_id
    FROM limit_order_level_deltas d
    JOIN blocks b ON b.chain_id = d.chain_id AND b.block_number = d.block_number
    WHERE d.chain_id = p_chain_id
      AND d.emitter = p_emitter
      AND d.token0 = p_token0
      AND d.token1 = p_token1
    GROUP BY d.is_token1, d.level
    HAVING SUM(d.depth_delta) <> 0;

    PERFORM recompute_limit_order_book(
        p_chain_id, p_emitter, p_token0, p_token1
    );
END;
$$;

CREATE TABLE limit_order_sync_state (
    chain_id int8 NOT NULL,
    emitter numeric NOT NULL,
    synced_block_number int8 NOT NULL,
    PRIMARY KEY (chain_id, emitter)
);

CREATE FUNCTION rewind_limit_order_sync_state()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE limit_order_sync_state
    SET synced_block_number = NEW.order_key
    WHERE chain_id = NEW.chain_id
      AND synced_block_number > NEW.order_key;
    RETURN NULL;
END;
$$;

CREATE TRIGGER rewind_limit_order_sync_state
    AFTER UPDATE ON indexer_cursor
    FOR EACH ROW
    WHEN (NEW.order_key < OLD.order_key)
    EXECUTE FUNCTION rewind_limit_order_sync_state();
