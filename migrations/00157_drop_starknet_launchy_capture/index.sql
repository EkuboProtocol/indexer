-- Launchy coverage has been live since the hand-over these tables existed for, and the worker
-- no longer captures events for a later import. Both are empty.
SET LOCAL lock_timeout = '5s';

DROP TABLE starknet_launchy_capture_blocks, starknet_launchy_capture;
