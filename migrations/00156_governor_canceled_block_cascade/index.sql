-- governor_canceled was the only event table without the foreign key to blocks, so a
-- cancellation outlived the block it came from. After a rollback it kept showing, and the
-- insert's ON CONFLICT DO NOTHING then dropped the cancellation of the replacement chain.
SET LOCAL lock_timeout = '5s';

DELETE FROM governor_canceled c
WHERE NOT EXISTS (
    SELECT 1 FROM blocks b
    WHERE b.chain_id = c.chain_id AND b.block_number = c.block_number
);

CREATE INDEX ON governor_canceled (chain_id, block_number);

ALTER TABLE governor_canceled
    ADD FOREIGN KEY (chain_id, block_number)
    REFERENCES blocks (chain_id, block_number) ON DELETE CASCADE;
