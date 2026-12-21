-- A new chain can accumulate many blocks before 10% of a multi-chain
-- table changes. Refresh estimates sooner, as in migration 00125.
-- Changing these options does not rewrite the tables.
SET LOCAL lock_timeout = '1s';

ALTER TABLE public.blocks SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.position_updates SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.swaps SET (autovacuum_analyze_scale_factor = 0.01);
