-- Separate from the Launchy writer/replay migration. No shared token writes.
SET LOCAL lock_timeout = '5s';

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE FUNCTION starknet_launchy_short_string_v1(word numeric) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    chunk_base constant numeric := 72057594037927936; -- 2^56
    rest numeric := word;
    hex text := '';
BEGIN
    -- Most symbols fit in one chunk. Pad only the lower chunks of longer words.
    WHILE rest >= chunk_base LOOP
        hex := lpad(to_hex(mod(rest, chunk_base)::bigint), 14, '0') || hex;
        rest := div(rest, chunk_base);
    END LOOP;
    hex := to_hex(rest::bigint) || hex;
    RETURN CASE WHEN hex ~ '^([2-6][0-9a-f]|7[0-9a-e])+$' AND hex !~ '^(20)+$'
                THEN convert_from(decode(hex, 'hex'), 'UTF8')
                ELSE '0x' || hex END;
END;
$$;

CREATE INDEX starknet_launchy_created_symbol_trgm_idx ON starknet_launchy_events
    USING gin (starknet_launchy_short_string_v1((fields->>'symbol_word')::numeric) gin_trgm_ops)
    WHERE kind = 'created';

-- Candidates are not origin: the API confirms each remaining address against
-- starknet_launchy_origin_v1, including launch/creation and canonical blocks.
CREATE VIEW starknet_launchy_symbol_candidates_v1 AS
SELECT chain_id, token AS token_address,
       starknet_launchy_short_string_v1((fields->>'symbol_word')::numeric) AS token_symbol
FROM starknet_launchy_events WHERE kind = 'created';
