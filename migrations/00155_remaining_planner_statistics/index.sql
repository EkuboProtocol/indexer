-- These tables have had no analyze since the last statistics reset, and at the
-- default 10% threshold the largest needs millions of further changes first.
-- Refresh them now and re-analyze at 1%, as in migrations 00125 and 00154.
-- ALTER TABLE ... SET and ANALYZE take SHARE UPDATE EXCLUSIVE, which allows
-- normal reads and writes. The timeout leaves room for PostgreSQL to cancel a
-- conflicting autovacuum, which it does after deadlock_timeout (1s).
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.pool_balance_change SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE incentives.computed_rewards SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.oracle_snapshots SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.twamm_virtual_order_executions SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.position_current_liquidity SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.twamm_hourly_volume_by_token SET (autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE public.ve33_pool_fees_accounted SET (autovacuum_analyze_scale_factor = 0.01);

ANALYZE public.pool_balance_change;
ANALYZE incentives.computed_rewards;
ANALYZE public.oracle_snapshots;
ANALYZE public.twamm_virtual_order_executions;
ANALYZE public.position_current_liquidity;
ANALYZE public.twamm_hourly_volume_by_token;
ANALYZE public.ve33_pool_fees_accounted;
