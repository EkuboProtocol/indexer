-- An EVM log is numbered within its block, not its transaction, so a block with more than 65536
-- logs has indices that do not fit in 16 bits, and one Ekubo event among them stopped the chain.
-- Such an index now carries into the bits of the transaction index. IDs stay unique and in order,
-- because a later transaction never has a lower log index. No ID that was valid before changes.
-- Blocks from 2147483648 on no longer overflow halfway through the sum. The last block that 32 bits
-- can number is refused, because its last ID would not fit.
CREATE OR REPLACE FUNCTION compute_event_id(p_block_number int8, p_transaction_index int4, p_event_index int4)
RETURNS int8
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
  block_limit int8 := pow(2, 32)::int8;
  index_limit int8 := pow(2, 16)::int8;
  within_block int8 := p_transaction_index * index_limit + p_event_index;
BEGIN
  IF p_block_number < 0 OR p_block_number >= block_limit - 1 THEN
    RAISE EXCEPTION 'block_number % out of allowed range [0, %)', p_block_number, block_limit - 1;
  END IF;
  IF p_transaction_index < 0 OR p_event_index < 0 OR within_block >= block_limit THEN
    RAISE EXCEPTION 'transaction_index % and event_index % out of allowed range', p_transaction_index, p_event_index;
  END IF;

  RETURN (p_block_number - 2147483648) * block_limit + within_block + 1;
END;
$$;
