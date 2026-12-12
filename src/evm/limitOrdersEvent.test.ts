import { describe, expect, it } from "bun:test";
import {
  encodeLimitOrderSetBatchLog,
  encodeLimitOrderTakeLog,
  MAX_LIMIT_ORDER_LEVEL,
  MIN_LIMIT_ORDER_LEVEL,
  parseLimitOrdersLog,
} from "./limitOrdersEvent";

const OWNER = "0xdd44796A7334fac01130DA54eb436F840f40Ec25";
const TOKEN0 = "0x5587AF6850b9c11d6694026db0984Fe8F4f44246";
const TOKEN1 = "0x6D8F0CD088f341d7361878fAdC870f0D3ee39D6b";

describe("parseLimitOrdersLog", () => {
  it("decodes all four take direction combinations and negative levels", () => {
    // 1. Exact-in paying token1 -> consumes asks (token0, increasing)
    const exactInAsks = parseLimitOrdersLog(
      encodeLimitOrderTakeLog({
        token0: TOKEN0,
        token1: TOKEN1,
        amount: 100_000_000_000_000_000_000n,
        consumeAll: true,
        isToken1: true,
        startLevel: -500,
        limitLevel: 250,
        delta0: -198_967_221n,
        delta1: 100_000_000_000_000_000_000n,
      }),
    );
    expect(exactInAsks).toEqual({
      kind: "take",
      token0: TOKEN0,
      token1: TOKEN1,
      amount: 100_000_000_000_000_000_000n,
      consumeAll: true,
      isToken1: true,
      startLevel: -500,
      limitLevel: 250,
      bookSideIsToken1: false,
      filledTotal: 198_967_221n,
      delta0: -198_967_221n,
      delta1: 100_000_000_000_000_000_000n,
    });

    // 2. Exact-out receiving token0 -> consumes asks (token0, increasing)
    const exactOutAsks = parseLimitOrdersLog(
      encodeLimitOrderTakeLog({
        token0: TOKEN0,
        token1: TOKEN1,
        amount: -50_000_000n,
        consumeAll: false,
        isToken1: false,
        startLevel: MIN_LIMIT_ORDER_LEVEL,
        limitLevel: MAX_LIMIT_ORDER_LEVEL,
        delta0: -50_000_000n,
        delta1: 25_000_000_000_000_000_000n,
      }),
    );
    expect(exactOutAsks).toMatchObject({
      kind: "take",
      bookSideIsToken1: false,
      filledTotal: 50_000_000n,
      startLevel: MIN_LIMIT_ORDER_LEVEL,
      limitLevel: MAX_LIMIT_ORDER_LEVEL,
    });

    // 3. Exact-in paying token0 -> consumes bids (token1, decreasing)
    const exactInBids = parseLimitOrdersLog(
      encodeLimitOrderTakeLog({
        token0: TOKEN0,
        token1: TOKEN1,
        amount: 300_000_000n,
        consumeAll: false,
        isToken1: false,
        startLevel: 269379,
        limitLevel: 269329,
        delta0: 300_000_000n,
        delta1: -150_000_000_000_000_000_000n,
      }),
    );
    expect(exactInBids).toMatchObject({
      kind: "take",
      bookSideIsToken1: true,
      filledTotal: 150_000_000_000_000_000_000n,
    });

    // 4. Exact-out receiving token1 -> consumes bids (token1, decreasing)
    const exactOutBids = parseLimitOrdersLog(
      encodeLimitOrderTakeLog({
        token0: TOKEN0,
        token1: TOKEN1,
        amount: -75_000_000_000_000_000_000n,
        consumeAll: false,
        isToken1: true,
        startLevel: 100,
        limitLevel: -100,
        delta0: 150_000_000n,
        delta1: -75_000_000_000_000_000_000n,
      }),
    );
    expect(exactOutBids).toMatchObject({
      kind: "take",
      bookSideIsToken1: true,
      filledTotal: 75_000_000_000_000_000_000n,
    });
  });

  it("decodes exact-in consumeAll dust take with zero filledTotal", () => {
    const dustTake = parseLimitOrdersLog(
      encodeLimitOrderTakeLog({
        token0: TOKEN0,
        token1: TOKEN1,
        amount: 7n,
        consumeAll: true,
        isToken1: true,
        startLevel: 100,
        limitLevel: 200,
        delta0: 0n,
        delta1: 7n,
      }),
    );
    expect(dustTake).toMatchObject({
      kind: "take",
      consumeAll: true,
      bookSideIsToken1: false,
      filledTotal: 0n,
      delta0: 0n,
      delta1: 7n,
    });
  });

  it("decodes live Sepolia take and multi-operation collect setBatch logs", () => {
    // Sepolia block 12317331 logIndex 419 (take on bids)
    const sepoliaTake = parseLimitOrdersLog(
      "0x5587af6850b9c11d6694026db0984fe8f4f442466d8f0cd088f341d7361878fadc870f0d3ee39d6b00000000000000000000000011e1a30000000000000000000002041c43041c1100000000000000000000000011e1a300fffffffffffffff7de4e3c5dbe969b2c",
    );
    expect(sepoliaTake).toEqual({
      kind: "take",
      token0: TOKEN0,
      token1: TOKEN1,
      amount: 300_000_000n,
      consumeAll: true,
      isToken1: false,
      startLevel: 269379,
      limitLevel: 269329,
      bookSideIsToken1: true,
      filledTotal: 150_001_889_365_455_365_332n,
      delta0: 300_000_000n,
      delta1: -150_001_889_365_455_365_332n,
    });

    // Sepolia block 12317344 logIndex 236 (2-operation collect batch)
    const sepoliaCollect = parseLimitOrdersLog(
      "0xdd44796a7334fac01130da54eb436f840f40ec255587af6850b9c11d6694026db0984fe8f4f442466d8f0cd088f341d7361878fadc870f0d3ee39d6bc4f65687b89ab64c2091829346f141c8c9bee332cb43bde575d2f938812b962b000000000000000000000000000001041c43000000000000000000000000000000041c43000000000015af18ff216e5f121e0000000000056bcbd7c180f0ede2c4f65687b89ab64c2091829346f141c8c9bee332cb43bde575d2f938812b962b000000000000000000000000000001041c43000000000015af18ff216e5f121d0100000000000000000000000000000000000000000000000000000000000000fffffffffffffffffffffffff4143e0100000000000000000000000000000000",
    );
    const nftSalt =
      0xc4f65687b89ab64c2091829346f141c8c9bee332cb43bde575d2f938812b962bn;
    expect(sepoliaCollect).toEqual({
      kind: "set_batch",
      owner: OWNER,
      token0: TOKEN0,
      token1: TOKEN1,
      operations: [
        {
          opIndex: 0,
          salt: nftSalt,
          isToken1: true,
          level: 269379,
          size: 0n,
          placed: false,
          previousLevel: 269379,
          removed: 0x15af18ff216e5f121en,
          filled: 0x56bcbd7c180f0ede2n,
        },
        {
          opIndex: 1,
          salt: nftSalt,
          isToken1: true,
          level: 269379,
          size: 0x15af18ff216e5f121dn,
          placed: true,
          previousLevel: 0,
          removed: 0n,
          filled: 0n,
        },
      ],
      levelDeltas: [
        {
          isToken1: true,
          level: 269379,
          depthDelta: -0x15af18ff216e5f121en,
        },
        {
          isToken1: true,
          level: 269379,
          depthDelta: 0x15af18ff216e5f121dn,
        },
      ],
      delta0: -199_999_999n,
      delta1: 0n,
    });
  });

  it("allows unplaced cancel operations with arbitrary int24 target level", () => {
    const cancelBatch = parseLimitOrdersLog(
      encodeLimitOrderSetBatchLog({
        owner: OWNER,
        token0: TOKEN0,
        token1: TOKEN1,
        operations: [
          {
            salt: 1n,
            isToken1: false,
            level: -900_000,
            size: 0n,
            placed: false,
            previousLevel: -196280,
            removed: 500_000n,
            filled: 0n,
          },
        ],
        delta0: -500_000n,
        delta1: 0n,
      }),
    );
    expect(cancelBatch).toMatchObject({
      kind: "set_batch",
      levelDeltas: [{ isToken1: false, level: -196280, depthDelta: -500_000n }],
    });
  });

  it("rejects malformed lengths, unsorted tokens, dirty reserved bits, and out-of-range levels", () => {
    expect(() => parseLimitOrdersLog("0x")).toThrow();
    expect(() => parseLimitOrdersLog("0x1234")).toThrow(
      "Unexpected LimitOrders log byte length",
    );
    expect(() => parseLimitOrdersLog(`0x${"00".repeat(92)}`)).toThrow(
      "Unexpected LimitOrders log byte length",
    );

    // Unsorted tokens
    expect(() =>
      parseLimitOrdersLog(
        encodeLimitOrderTakeLog({
          token0: TOKEN1,
          token1: TOKEN0,
          amount: 100n,
          consumeAll: false,
          isToken1: true,
          startLevel: 0,
          limitLevel: 10,
          delta0: -50n,
          delta1: 100n,
        }),
      ),
    ).toThrow("not strictly sorted");

    // Out-of-range take level
    expect(() =>
      parseLimitOrdersLog(
        encodeLimitOrderTakeLog({
          token0: TOKEN0,
          token1: TOKEN1,
          amount: 100n,
          consumeAll: false,
          isToken1: true,
          startLevel: 0,
          limitLevel: MAX_LIMIT_ORDER_LEVEL + 1,
          delta0: -50n,
          delta1: 100n,
        }),
      ),
    ).toThrow("outside");

    // Dirty reserved bit in TakeParameters (bit 50)
    const validTake = encodeLimitOrderTakeLog({
      token0: TOKEN0,
      token1: TOKEN1,
      amount: 100n,
      consumeAll: false,
      isToken1: true,
      startLevel: 0,
      limitLevel: 10,
      delta0: -50n,
      delta1: 100n,
    });
    const dirtyTakeWord = (
      BigInt(`0x${validTake.slice(2 + 80, 2 + 144)}`) |
      (1n << 50n)
    )
      .toString(16)
      .padStart(64, "0");
    const dirtyTake =
      `0x${validTake.slice(2, 2 + 80)}${dirtyTakeWord}${validTake.slice(2 + 144)}` as const;
    expect(() => parseLimitOrdersLog(dirtyTake)).toThrow("dirty reserved bits");

    // Dirty reserved bit in SetParameters (bit 137)
    const validBatch = encodeLimitOrderSetBatchLog({
      owner: OWNER,
      token0: TOKEN0,
      token1: TOKEN1,
      operations: [
        {
          salt: 1n,
          isToken1: false,
          level: 10,
          size: 100n,
          placed: true,
          previousLevel: 0,
          removed: 0n,
          filled: 0n,
        },
      ],
      delta0: 100n,
      delta1: 0n,
    });
    const dirtySetParamsWord = (
      BigInt(`0x${validBatch.slice(2 + 184, 2 + 248)}`) |
      (1n << 137n)
    )
      .toString(16)
      .padStart(64, "0");
    const dirtyBatch =
      `0x${validBatch.slice(2, 2 + 184)}${dirtySetParamsWord}${validBatch.slice(2 + 248)}` as const;
    expect(() => parseLimitOrdersLog(dirtyBatch)).toThrow(
      "dirty reserved bits",
    );
  });
});
