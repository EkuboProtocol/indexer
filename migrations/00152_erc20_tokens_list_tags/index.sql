-- Origin tags from the default-tokens export (today only `qubyt`), written by
-- its token sync. Unlike launchy_origin, which triggers derive from indexed
-- events, these come from a reviewed source list, so the sync owns them. The
-- check keeps the sync from writing `launchy`: that origin is only ever
-- computed from canonical Launchy events.
SET LOCAL lock_timeout = '5s';

-- A constant default is a catalog-only change; no table rewrite.
ALTER TABLE erc20_tokens
    ADD COLUMN list_tags text[] NOT NULL DEFAULT '{}'
    CONSTRAINT erc20_tokens_list_tags_not_launchy
        CHECK (NOT ('launchy' = ANY (list_tags)));
