-- Canonical Launchy membership stored on the shared token row, so token reads
-- can tag curated Launchy tokens without probing the origin view per request.
-- Triggers own the column: token sync cannot set it, and inserting or rolling
-- back a creation or launch event recomputes it in the same transaction.
-- Launchy-only addresses still have no shared row; readers keep verifying
-- those against starknet_launchy_origin_v1.
SET LOCAL lock_timeout = '5s';

-- A constant default is a catalog-only change; no table rewrite.
ALTER TABLE erc20_tokens ADD COLUMN launchy_origin boolean NOT NULL DEFAULT false;

CREATE FUNCTION erc20_token_has_launchy_origin_v1(token_chain_id int8, token numeric)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT EXISTS (
        SELECT 1 FROM starknet_launchy_origin_v1 o
        WHERE o.chain_id = token_chain_id AND o.token_address = token
    )
$$;

CREATE FUNCTION set_erc20_token_launchy_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.launchy_origin := erc20_token_has_launchy_origin_v1(NEW.chain_id, NEW.token_address);
    RETURN NEW;
END;
$$;

-- Token sync never lists launchy_origin, so an upsert of other columns keeps
-- the stored value; any attempt to write it is replaced by the live answer.
CREATE TRIGGER set_erc20_token_launchy_origin
    BEFORE INSERT OR UPDATE OF chain_id, token_address, launchy_origin ON erc20_tokens
    FOR EACH ROW EXECUTE FUNCTION set_erc20_token_launchy_origin();

CREATE FUNCTION refresh_erc20_token_launchy_origin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    event_chain_id int8;
    event_token numeric;
BEGIN
    IF TG_OP = 'DELETE' THEN
        event_chain_id := OLD.chain_id;
        event_token := OLD.token;
    ELSE
        event_chain_id := NEW.chain_id;
        event_token := NEW.token;
    END IF;
    -- The BEFORE UPDATE trigger recomputes the value; skip unchanged rows.
    UPDATE erc20_tokens SET launchy_origin = NOT launchy_origin
    WHERE chain_id = event_chain_id AND token_address = event_token
      AND launchy_origin IS DISTINCT FROM
          erc20_token_has_launchy_origin_v1(event_chain_id, event_token);
    RETURN NULL;
END;
$$;

-- AFTER row triggers run once the statement (including a reorg's cascading
-- block delete) has finished, so the origin view already reflects it.
CREATE TRIGGER refresh_erc20_token_launchy_origin_insert
    AFTER INSERT ON starknet_launchy_events
    FOR EACH ROW WHEN (NEW.kind IN ('created', 'launched'))
    EXECUTE FUNCTION refresh_erc20_token_launchy_origin();

CREATE TRIGGER refresh_erc20_token_launchy_origin_delete
    AFTER DELETE ON starknet_launchy_events
    FOR EACH ROW WHEN (OLD.kind IN ('created', 'launched'))
    EXECUTE FUNCTION refresh_erc20_token_launchy_origin();

UPDATE erc20_tokens t SET launchy_origin = TRUE
FROM (SELECT DISTINCT chain_id, token_address FROM starknet_launchy_origin_v1) o
WHERE t.chain_id = o.chain_id AND t.token_address = o.token_address;
