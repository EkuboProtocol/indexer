-- Capture only candidates until the operator has reconciled their dependencies.
-- A legacy restart must not be mistaken for continuous capture.
SET LOCAL lock_timeout = '250ms';

CREATE TABLE starknet_launchy_capture (
    chain_id bigint PRIMARY KEY,
    boundary bigint NOT NULL,
    boundary_hash numeric NOT NULL,
    through_block bigint NOT NULL CHECK (through_block >= boundary),
    through_hash numeric NOT NULL,
    fork_counter bigint NOT NULL,
    FOREIGN KEY (chain_id, boundary) REFERENCES blocks ON DELETE CASCADE
);

CREATE INDEX ON starknet_launchy_capture (chain_id, boundary);

CREATE TABLE starknet_launchy_capture_blocks (
    chain_id bigint NOT NULL,
    block_number bigint NOT NULL,
    logs jsonb NOT NULL CHECK (jsonb_typeof(logs) = 'array'),
    PRIMARY KEY (chain_id, block_number),
    FOREIGN KEY (chain_id, block_number) REFERENCES blocks ON DELETE CASCADE
);
