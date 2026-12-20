import { checksumAddress } from "viem";
import { parsePoolBalanceUpdate } from "./poolKey";
import { toSigned } from "./swapEvent";

export const MIN_LIMIT_ORDER_LEVEL = -887228;
export const MAX_LIMIT_ORDER_LEVEL = 887228;

const TAKE_LOG_BYTES = 104;
const SET_BATCH_HEADER_BYTES = 60;
const SET_BATCH_OP_BYTES = 96;
const SET_BATCH_FOOTER_BYTES = 32;
const SET_BATCH_BASE_BYTES = SET_BATCH_HEADER_BYTES + SET_BATCH_FOOTER_BYTES;

const MAX_UINT24 = 0xffffffn;
const MAX_UINT112 = (1n << 112n) - 1n;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

const TAKE_PARAMS_MASK =
  0xffffffffffffffffffffffffffffffff00000000000000000003ffffffffffffn;
const SET_PARAMS_MASK = 0x1ffffffffffffffffffffffffffffffffffn;
const SET_RESULT_MASK =
  0x01ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn;

export interface LimitOrderLevelDelta {
  isToken1: boolean;
  level: number;
  depthDelta: bigint;
}

export interface ParsedLimitOrderTake {
  kind: "take";
  token0: `0x${string}`;
  token1: `0x${string}`;
  amount: bigint;
  consumeAll: boolean;
  isToken1: boolean;
  startLevel: number;
  limitLevel: number;
  bookSideIsToken1: boolean;
  filledTotal: bigint;
  delta0: bigint;
  delta1: bigint;
}

export interface ParsedLimitOrderSetOperation {
  opIndex: number;
  salt: bigint;
  isToken1: boolean;
  level: number;
  size: bigint;
  placed: boolean;
  previousLevel: number;
  removed: bigint;
  filled: bigint;
}

export interface ParsedLimitOrderSetBatch {
  kind: "set_batch";
  owner: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  operations: ParsedLimitOrderSetOperation[];
  levelDeltas: LimitOrderLevelDelta[];
  delta0: bigint;
  delta1: bigint;
}

export type ParsedLimitOrdersLog =
  | ParsedLimitOrderTake
  | ParsedLimitOrderSetBatch;

function sliceBytes(
  hexBody: string,
  startBytes: number,
  lengthBytes: number,
): string {
  const start = startBytes * 2;
  return hexBody.slice(start, start + lengthBytes * 2);
}

function readAddress(hexBody: string, startBytes: number): `0x${string}` {
  return checksumAddress(`0x${sliceBytes(hexBody, startBytes, 20)}`);
}

function readWord(hexBody: string, startBytes: number): bigint {
  return BigInt(`0x${sliceBytes(hexBody, startBytes, 32)}`);
}

function requireValidLevel(level: number, label: string): void {
  if (level < MIN_LIMIT_ORDER_LEVEL || level > MAX_LIMIT_ORDER_LEVEL) {
    throw new Error(
      `LimitOrders ${label} ${level} outside [${MIN_LIMIT_ORDER_LEVEL}, ${MAX_LIMIT_ORDER_LEVEL}]`,
    );
  }
}

function requireSortedTokens(token0: `0x${string}`, token1: `0x${string}`) {
  if (BigInt(token0) >= BigInt(token1)) {
    throw new Error(
      `LimitOrders tokens are not strictly sorted: ${token0} >= ${token1}`,
    );
  }
}

function parseTakeParametersWord(word: bigint) {
  if ((word & ~TAKE_PARAMS_MASK) !== 0n) {
    throw new Error(
      `LimitOrders TakeParameters has dirty reserved bits: 0x${word.toString(16)}`,
    );
  }
  const amount = toSigned(word >> 128n, 128);
  const consumeAll = ((word >> 49n) & 1n) === 1n;
  const isToken1 = ((word >> 48n) & 1n) === 1n;
  const startLevel = Number(toSigned((word >> 24n) & MAX_UINT24, 24));
  const limitLevel = Number(toSigned(word & MAX_UINT24, 24));
  requireValidLevel(startLevel, "take startLevel");
  requireValidLevel(limitLevel, "take limitLevel");
  return { amount, consumeAll, isToken1, startLevel, limitLevel };
}

function validateTakeDirectionAndFill(
  startLevel: number,
  limitLevel: number,
  increasing: boolean,
  filledTotal: bigint,
  delta0: bigint,
  delta1: bigint,
): void {
  if (delta0 === 0n && delta1 === 0n) {
    throw new Error("LimitOrders take log cannot carry a zero balance update");
  }
  if (filledTotal < 0n) {
    throw new Error(
      `LimitOrders take filledTotal must be non-negative, got ${filledTotal}`,
    );
  }
  const emptyWindow = increasing
    ? startLevel > limitLevel
    : startLevel < limitLevel;
  if (filledTotal > 0n && emptyWindow) {
    throw new Error(
      `LimitOrders take filled ${filledTotal} across an empty window [${startLevel}, ${limitLevel}]`,
    );
  }
}

function parseTakeLog(hexBody: string): ParsedLimitOrderTake {
  const token0 = readAddress(hexBody, 0);
  const token1 = readAddress(hexBody, 20);
  requireSortedTokens(token0, token1);

  const params = parseTakeParametersWord(readWord(hexBody, 40));
  const { delta0, delta1 } = parsePoolBalanceUpdate(
    `0x${sliceBytes(hexBody, 72, 32)}`,
  );

  const isExactOut = params.amount < 0n;
  const increasing = isExactOut !== params.isToken1;
  const bookSideIsToken1 = !increasing;
  const filledTotal = bookSideIsToken1 ? -delta1 : -delta0;

  validateTakeDirectionAndFill(
    params.startLevel,
    params.limitLevel,
    increasing,
    filledTotal,
    delta0,
    delta1,
  );

  return {
    kind: "take",
    token0,
    token1,
    ...params,
    bookSideIsToken1,
    filledTotal,
    delta0,
    delta1,
  };
}

function parseSetOperationAt(
  hexBody: string,
  opIndex: number,
): ParsedLimitOrderSetOperation {
  const offset = SET_BATCH_HEADER_BYTES + SET_BATCH_OP_BYTES * opIndex;
  const salt = readWord(hexBody, offset);
  const paramsWord = readWord(hexBody, offset + 32);
  const resultWord = readWord(hexBody, offset + 64);

  if ((paramsWord & ~SET_PARAMS_MASK) !== 0n) {
    throw new Error(
      `LimitOrders SetParameters has dirty reserved bits: 0x${paramsWord.toString(16)}`,
    );
  }
  if ((resultWord & ~SET_RESULT_MASK) !== 0n) {
    throw new Error(
      `LimitOrders SetResult has dirty reserved bits: 0x${resultWord.toString(16)}`,
    );
  }

  const isToken1 = ((paramsWord >> 136n) & 1n) === 1n;
  const level = Number(toSigned((paramsWord >> 112n) & MAX_UINT24, 24));
  const size = paramsWord & MAX_UINT112;

  const placed = ((resultWord >> 248n) & 1n) === 1n;
  const previousLevel = Number(toSigned((resultWord >> 224n) & MAX_UINT24, 24));
  const removed = (resultWord >> 112n) & MAX_UINT112;
  const filled = resultWord & MAX_UINT112;

  requireValidLevel(previousLevel, "set previousLevel");
  if (placed) {
    if (size === 0n) {
      throw new Error("LimitOrders SetResult marked placed with zero size");
    }
    requireValidLevel(level, "set placed level");
  }

  return {
    opIndex,
    salt,
    isToken1,
    level,
    size,
    placed,
    previousLevel,
    removed,
    filled,
  };
}

function collectOperationDeltas(
  operations: readonly ParsedLimitOrderSetOperation[],
): LimitOrderLevelDelta[] {
  const deltas: LimitOrderLevelDelta[] = [];
  for (const op of operations) {
    if (op.removed > 0n) {
      deltas.push({
        isToken1: op.isToken1,
        level: op.previousLevel,
        depthDelta: -op.removed,
      });
    }
    if (op.placed) {
      deltas.push({
        isToken1: op.isToken1,
        level: op.level,
        depthDelta: op.size,
      });
    }
  }
  return deltas;
}

function parseSetBatchLog(
  hexBody: string,
  operationsCount: number,
): ParsedLimitOrderSetBatch {
  const owner = readAddress(hexBody, 0);
  const token0 = readAddress(hexBody, 20);
  const token1 = readAddress(hexBody, 40);
  requireSortedTokens(token0, token1);

  const operations: ParsedLimitOrderSetOperation[] = [];
  for (let opIndex = 0; opIndex < operationsCount; opIndex++) {
    operations.push(parseSetOperationAt(hexBody, opIndex));
  }

  const footerOffset =
    SET_BATCH_HEADER_BYTES + SET_BATCH_OP_BYTES * operationsCount;
  const { delta0, delta1 } = parsePoolBalanceUpdate(
    `0x${sliceBytes(hexBody, footerOffset, 32)}`,
  );

  return {
    kind: "set_batch",
    owner,
    token0,
    token1,
    operations,
    levelDeltas: collectOperationDeltas(operations),
    delta0,
    delta1,
  };
}

export function parseLimitOrdersLog(data: `0x${string}`): ParsedLimitOrdersLog {
  if (!/^0x[0-9a-fA-F]+$/.test(data) || data.length % 2 !== 0) {
    throw new Error(`Invalid LimitOrders log hex data: ${data}`);
  }
  const hexBody = data.slice(2);
  const byteLength = hexBody.length / 2;

  if (byteLength === TAKE_LOG_BYTES) {
    return parseTakeLog(hexBody);
  }

  if (
    byteLength >= SET_BATCH_BASE_BYTES + SET_BATCH_OP_BYTES &&
    (byteLength - SET_BATCH_BASE_BYTES) % SET_BATCH_OP_BYTES === 0
  ) {
    const operationsCount =
      (byteLength - SET_BATCH_BASE_BYTES) / SET_BATCH_OP_BYTES;
    return parseSetBatchLog(hexBody, operationsCount);
  }

  throw new Error(`Unexpected LimitOrders log byte length: ${byteLength}`);
}

function encodeAddress20(address: `0x${string}`): string {
  return BigInt(address).toString(16).padStart(40, "0");
}

function encodeWord32(word: bigint): string {
  if (word < 0n || word > MAX_UINT256) {
    throw new Error(`Word out of uint256 range: ${word}`);
  }
  return word.toString(16).padStart(64, "0");
}

function toUnsigned(value: bigint, bits: bigint): bigint {
  const modulus = 1n << bits;
  return ((value % modulus) + modulus) % modulus;
}

export function encodePoolBalanceUpdateWord(
  delta0: bigint,
  delta1: bigint,
): bigint {
  return (
    (toUnsigned(delta0, 128n) << 128n) |
    (toUnsigned(delta1, 128n) & MAX_UINT128)
  );
}

export function encodeLimitOrderTakeLog(input: {
  token0: `0x${string}`;
  token1: `0x${string}`;
  amount: bigint;
  consumeAll: boolean;
  isToken1: boolean;
  startLevel: number;
  limitLevel: number;
  delta0: bigint;
  delta1: bigint;
}): `0x${string}` {
  const paramsWord =
    (toUnsigned(input.amount, 128n) << 128n) |
    (input.consumeAll ? 1n << 49n : 0n) |
    (input.isToken1 ? 1n << 48n : 0n) |
    (toUnsigned(BigInt(input.startLevel), 24n) << 24n) |
    toUnsigned(BigInt(input.limitLevel), 24n);
  const updateWord = encodePoolBalanceUpdateWord(input.delta0, input.delta1);
  return `0x${encodeAddress20(input.token0)}${encodeAddress20(input.token1)}${encodeWord32(paramsWord)}${encodeWord32(updateWord)}`;
}

export function encodeLimitOrderSetBatchLog(input: {
  owner: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  operations: readonly {
    salt: bigint;
    isToken1: boolean;
    level: number;
    size: bigint;
    placed: boolean;
    previousLevel: number;
    removed: bigint;
    filled: bigint;
  }[];
  delta0: bigint;
  delta1: bigint;
}): `0x${string}` {
  if (input.operations.length === 0) {
    throw new Error("SetBatch log requires at least one operation");
  }
  const opsHex = input.operations
    .map((op) => {
      const paramsWord =
        (op.isToken1 ? 1n << 136n : 0n) |
        (toUnsigned(BigInt(op.level), 24n) << 112n) |
        (op.size & MAX_UINT112);
      const resultWord =
        (op.placed ? 1n << 248n : 0n) |
        (toUnsigned(BigInt(op.previousLevel), 24n) << 224n) |
        ((op.removed & MAX_UINT112) << 112n) |
        (op.filled & MAX_UINT112);
      return `${encodeWord32(op.salt)}${encodeWord32(paramsWord)}${encodeWord32(resultWord)}`;
    })
    .join("");
  const updateWord = encodePoolBalanceUpdateWord(input.delta0, input.delta1);
  return `0x${encodeAddress20(input.owner)}${encodeAddress20(input.token0)}${encodeAddress20(input.token1)}${opsHex}${encodeWord32(updateWord)}`;
}
