import { describe, expect, it, mock } from "bun:test";
import { checksumAddress, encodeAbiParameters, encodeEventTopics } from "viem";
import { limitOrdersConfig } from "../evm";
import { CORE_ABI, VE33_ABI } from "./abis_v3";
import {
  createLogProcessorsV3,
  type LogProcessorConfigV3,
} from "./logProcessorsV3";
import { ANCHOR_GATE_FAILED_TOPIC } from "./mevCaptureV21";
import { parseV2PoolKeyConfig, toPoolId } from "./poolKey";
import { parseSwapEventV3 } from "./swapEvent";

const config: Omit<LogProcessorConfigV3, "twammAddresses" | "ordersAddresses"> =
  {
    mevCaptureAddress: "0x0000000000000000000000000000000000000001",
    boostedFeesConcentratedAddress:
      "0x0000000000000000000000000000000000000002",
    boostedFeesStableswapAddress: "0x0000000000000000000000000000000000000003",
    coreAddress: "0x0000000000000000000000000000000000000004",
    oracleAddress: "0x0000000000000000000000000000000000000005",
    incentivesAddress: "0x0000000000000000000000000000000000000006",
    tokenWrapperFactoryAddress: "0x0000000000000000000000000000000000000007",
    auctionsAddress: "0x0000000000000000000000000000000000000008",
    positionsContracts: [],
  };

describe("createLogProcessorsV3", () => {
  it("creates identical TWAMM and Orders processors for current and legacy addresses", () => {
    const twammAddress = "0x0000000000000000000000000000000000000010";
    const legacyTwammAddress = "0x0000000000000000000000000000000000000011";
    const ordersAddress = "0x0000000000000000000000000000000000000012";
    const legacyOrdersAddress = "0x0000000000000000000000000000000000000013";
    const recompiledOrdersAddress =
      "0x0000000000000000000000000000000000000014";

    const processors = createLogProcessorsV3({
      ...config,
      twammAddresses: [twammAddress, legacyTwammAddress],
      ordersAddresses: [
        ordersAddress,
        legacyOrdersAddress,
        recompiledOrdersAddress,
      ],
    });

    expect(processors.filter((p) => p.address === twammAddress)).toHaveLength(
      3,
    );
    expect(
      processors.filter((p) => p.address === legacyTwammAddress),
    ).toHaveLength(3);
    expect(processors.filter((p) => p.address === ordersAddress)).toHaveLength(
      1,
    );
    expect(
      processors.filter((p) => p.address === legacyOrdersAddress),
    ).toHaveLength(1);
    expect(
      processors.filter((p) => p.address === recompiledOrdersAddress),
    ).toHaveLength(1);
  });

  it("watches an address named twice only once", () => {
    // A chain pinning ORDERS_V3_ADDRESS to the recompiled Orders also inherits
    // it as RECOMPILED_ORDERS_V3_ADDRESS from .env.evm, in another case.
    const recompiledOrders = "0x9bB520B6192F71ec3D015C8a74F914f9c94bF794";
    const twamm = "0x0000000000000000000000000000000000000010";
    const positions = "0xA2971E0C37cFdb13aE8440A0C94Ef1A1af39e326";
    const fees = { swapProtocolFee: 0n, withdrawalProtocolFeeDivisor: 0n };

    const processors = createLogProcessorsV3({
      ...config,
      twammAddresses: [twamm, twamm],
      ordersAddresses: [
        recompiledOrders,
        recompiledOrders.toLowerCase() as `0x${string}`,
      ],
      positionsContracts: [
        { address: positions, ...fees },
        { address: positions.toLowerCase() as `0x${string}`, ...fees },
      ],
    });
    const at = (address: string) =>
      processors.filter((p) => BigInt(p.address) === BigInt(address));

    expect(at(recompiledOrders)).toHaveLength(1);
    expect(at(twamm)).toHaveLength(3);
    expect(at(positions)).toHaveLength(1);
  });

  it("adds Ve33 event and NFT transfer processors when Ve33 addresses are configured", () => {
    const ve33Address = "0x0000000000000000000000000000000000000020";
    const veTokenAddress = "0x0000000000000000000000000000000000000021";
    const ve33PositionsAddress = "0x0000000000000000000000000000000000000022";

    const processors = createLogProcessorsV3({
      ...config,
      twammAddresses: ["0x0000000000000000000000000000000000000010"],
      ordersAddresses: ["0x0000000000000000000000000000000000000012"],
      ve33Address,
      veTokenAddress,
      ve33PositionsAddress,
    });

    expect(processors.filter((p) => p.address === ve33Address)).toHaveLength(7);
    expect(processors.filter((p) => p.address === veTokenAddress)).toHaveLength(
      1,
    );
    expect(
      processors.filter((p) => p.address === ve33PositionsAddress),
    ).toHaveLength(1);
  });

  it("deduplicates Ve33 positions transfers from protocol fee config", () => {
    const ve33PositionsAddress = "0x0000000000000000000000000000000000000022";

    const processors = createLogProcessorsV3({
      ...config,
      twammAddresses: ["0x0000000000000000000000000000000000000010"],
      ordersAddresses: ["0x0000000000000000000000000000000000000012"],
      ve33PositionsAddress,
      positionsContracts: [
        {
          address: ve33PositionsAddress,
          swapProtocolFee: 0n,
          withdrawalProtocolFeeDivisor: 0n,
        },
      ],
    });

    expect(
      processors.filter((p) => p.address === ve33PositionsAddress),
    ).toHaveLength(1);
  });

  describe("FYND BNB pool", () => {
    const core = "0x00000000000014aA86C5d3c41765bb24e11bd701";
    const extension = "0x550CFe1292d0D9c0d28f232b3F42Edb4439B1D09";
    const poolId =
      "0x942e8f465b349913a0a115c8f346028f549129748184d8eac4fafc7b88c863a9";
    const poolKey = {
      token0: "0x4902c5ebc598265ed2212b559b042de8a5eeec3f",
      token1: "0x55d398326f99059ff775485246999027b3197955",
      config:
        "0x550cfe1292d0d9c0d28f232b3f42edb4439b1d09000000000000000080000400",
    } as const;

    it("preserves the real custom pool identity and zero base fee", () => {
      // Live chain-56 poolKeys fixture, independently matched to core storage
      // at block 130481860. Zero base fee is not the signed per-swap fee.
      expect(toPoolId(poolKey)).toBe(poolId);
      expect(parseV2PoolKeyConfig(poolKey.config)).toEqual({
        extension,
        fee: 0n,
        tickSpacing: 1024,
      });
    });

    it("indexes the real initialization with the full custom pool config", async () => {
      // BNB block 130064169, transaction
      // 0x0c64bd21c3f486ace292bdde37a4cd65e4aede95f4dd72a6f0fa7aed68483ae0.
      const topics = encodeEventTopics({
        abi: CORE_ABI,
        eventName: "PoolInitialized",
      });
      const processor = createLogProcessorsV3({
        ...config,
        coreAddress: core,
        twammAddresses: [],
        ordersAddresses: [],
      }).find((p) => p.address === core && p.filter.topics[0] === topics[0])!;
      const dao = { insertPoolInitializedEvent: mock(async () => {}) };
      const key = {
        blockNumber: 130064169,
        transactionIndex: 44,
        eventIndex: 207,
        emitter: core,
        transactionHash:
          "0x0c64bd21c3f486ace292bdde37a4cd65e4aede95f4dd72a6f0fa7aed68483ae0",
      } as const;
      await processor.handler(dao as never, key, {
        topics: topics as `0x${string}`[],
        data: "0x942e8f465b349913a0a115c8f346028f549129748184d8eac4fafc7b88c863a90000000000000000000000004902c5ebc598265ed2212b559b042de8a5eeec3f00000000000000000000000055d398326f99059ff775485246999027b3197955550cfe1292d0d9c0d28f232b3f42edb4439b1d0900000000000000008000040000000000000000000000000000000000000000000000000000000000001980c5000000000000000000000000000000000000000080000000939bd6c809252982",
      });
      expect(dao.insertPoolInitializedEvent).toHaveBeenCalledWith(
        {
          feeDenominator: 1n << 64n,
          poolKey: {
            token0: checksumAddress(poolKey.token0),
            token1: checksumAddress(poolKey.token1),
            fee: 0n,
            tickSpacing: 1024,
            extension,
            poolConfig: BigInt(poolKey.config),
            poolConfigType: "concentrated",
            stableswapCenterTick: null,
            stableswapAmplification: null,
          },
          poolId,
          tick: 1671365,
          sqrtRatio: 784822710710294029073761929393950687232n,
        },
        key,
      );
    });

    it("indexes the forwarded swap and its separately accumulated LP fees", async () => {
      // Raw core logs from successful BNB transaction
      // 0xc6860fc3cd218943cc9ab1d8fd3a0df70434eef6d78b7f0066100d23fb7adb53,
      // block 130477192, log indices 170 (fees) and 172 (swap).
      const swap = parseSwapEventV3(
        "0x550cfe1292d0d9c0d28f232b3f42edb4439b1d09942e8f465b349913a0a115c8f346028f549129748184d8eac4fafc7b88c863a900000000000000002cdad56b9ef3d3a7ffffffffffffffff0b273b56bc7845348000000095828b349abf5cfc0019e4c0000000000000069c12b850fbff87e293",
      );
      expect(swap).toEqual({
        locker: extension,
        poolId,
        delta0: 3232130340796748711n,
        delta1: -17643067771485403852n,
        liquidityAfter: 31213239889848212906643n,
        sqrtRatioAfter: 794931173545013545714560661499743830016n,
        tickAfter: 1696960,
      });

      const processors = createLogProcessorsV3({
        ...config,
        coreAddress: core,
        twammAddresses: [],
        ordersAddresses: [],
      });
      const topics = encodeEventTopics({
        abi: CORE_ABI,
        eventName: "FeesAccumulated",
      });
      const processor = processors.find(
        (p) => p.address === core && p.filter.topics[0] === topics[0],
      )!;
      const dao = { insertFeesAccumulatedEvent: mock(async () => {}) };
      const key = {
        blockNumber: 130477192,
        transactionIndex: 29,
        eventIndex: 170,
        emitter: core,
        transactionHash:
          "0xc6860fc3cd218943cc9ab1d8fd3a0df70434eef6d78b7f0066100d23fb7adb53",
      } as const;
      await processor.handler(dao as never, key, {
        topics: topics as `0x${string}`[],
        data: "0x942e8f465b349913a0a115c8f346028f549129748184d8eac4fafc7b88c863a9000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000e8d88d528dbf6c",
      });
      expect(dao.insertFeesAccumulatedEvent).toHaveBeenCalledWith(
        { poolId, amount0: 0n, amount1: 65540296083881836n },
        key,
      );
    });
  });

  describe("MEVCapture v2.1", () => {
    const mevCaptureV21Address = "0x0000000000000000000000000000000000021000";

    async function initialize(extension: `0x${string}`, v21?: `0x${string}`) {
      const processors = createLogProcessorsV3({
        ...config,
        twammAddresses: [],
        ordersAddresses: [],
        mevCaptureV21Address: v21,
      });
      const topics = encodeEventTopics({
        abi: CORE_ABI,
        eventName: "PoolInitialized",
      });
      const processor = processors.find(
        (p) =>
          p.address === config.coreAddress && p.filter.topics[0] === topics[0],
      )!;
      const dao = {
        insertPoolInitializedEvent: mock(async () => {}),
        insertMEVCapturePoolKey: mock(async () => {}),
        insertMEVCaptureV21Pool: mock(async () => {}),
      };
      const poolConfig = `0x${(
        (BigInt(extension) << 96n) |
        (100n << 32n) |
        0x80000001n
      )
        .toString(16)
        .padStart(64, "0")}` as const;
      await processor.handler(
        dao as never,
        {
          blockNumber: 1,
          transactionIndex: 0,
          eventIndex: 0,
          emitter: config.coreAddress,
          transactionHash: `0x${"50".padStart(64, "0")}`,
        },
        {
          topics: topics as `0x${string}`[],
          data: encodeAbiParameters(
            CORE_ABI.find(
              (x) => x.type === "event" && x.name === "PoolInitialized",
            )!.inputs as never,
            [
              `0x${"77".padStart(64, "0")}`,
              {
                token0: "0x0000000000000000000000000000000000000100",
                token1: "0x0000000000000000000000000000000000000200",
                config: poolConfig,
              },
              0,
              1n << 95n,
            ] as never,
          ),
        },
      );
      return { processors, dao };
    }

    it("adds only the gate processor, on the v2.1 address, when configured", () => {
      const base = createLogProcessorsV3({
        ...config,
        twammAddresses: [],
        ordersAddresses: [],
      });
      const withV21 = createLogProcessorsV3({
        ...config,
        twammAddresses: [],
        ordersAddresses: [],
        mevCaptureV21Address,
      });
      expect(
        withV21.slice(0, base.length).map((p) => [p.address, p.filter]),
      ).toEqual(base.map((p) => [p.address, p.filter]));
      expect(
        withV21.slice(base.length).map((p) => [p.address, p.filter.topics]),
      ).toEqual([[mevCaptureV21Address, [ANCHOR_GATE_FAILED_TOPIC]]]);
    });

    it("selects the version by extension address, never by the v1 flag", async () => {
      const v21 = await initialize(mevCaptureV21Address, mevCaptureV21Address);
      expect(v21.dao.insertMEVCaptureV21Pool).toHaveBeenCalledTimes(1);
      expect(v21.dao.insertMEVCapturePoolKey).not.toHaveBeenCalled();

      const v1 = await initialize(
        config.mevCaptureAddress,
        mevCaptureV21Address,
      );
      expect(v1.dao.insertMEVCapturePoolKey).toHaveBeenCalledTimes(1);
      expect(v1.dao.insertMEVCaptureV21Pool).not.toHaveBeenCalled();

      const unset = await initialize(mevCaptureV21Address);
      expect(unset.dao.insertMEVCaptureV21Pool).not.toHaveBeenCalled();
      expect(unset.dao.insertMEVCapturePoolKey).not.toHaveBeenCalled();
    });
  });

  it("indexes both the voted and effective swap fees", async () => {
    const ve33Address = "0x0000000000000000000000000000000000000020";
    const processors = createLogProcessorsV3({
      ...config,
      twammAddresses: [],
      ordersAddresses: [],
      ve33Address,
    });
    const topics = encodeEventTopics({
      abi: VE33_ABI,
      eventName: "VoteWeightApplied",
    });
    const processor = processors.find(
      (candidate) =>
        candidate.address === ve33Address &&
        candidate.filter.topics[0] === topics[0],
    );
    expect(processor).toBeDefined();

    const insertVe33VoteWeightAppliedEvent = mock(async () => {});
    const owner = "0x0000000000000000000000000000000000000030";
    const stakeId =
      `0x${((12n << 64n) | 1_800_000_000n).toString(16).padStart(64, "0")}` as const;
    const poolId = `0x${"40".padStart(64, "0")}` as const;

    await processor!.handler(
      { insertVe33VoteWeightAppliedEvent } as never,
      {
        blockNumber: 1,
        transactionIndex: 2,
        eventIndex: 3,
        emitter: ve33Address,
        transactionHash: `0x${"50".padStart(64, "0")}`,
      },
      {
        topics: [topics[0]],
        data: encodeAbiParameters(
          [
            { type: "address" },
            { type: "bytes32" },
            { type: "bytes32" },
            { type: "uint128" },
            { type: "uint64" },
            { type: "uint64" },
          ],
          [owner, stakeId, poolId, 123n, 17n, 45n],
        ),
      },
    );

    expect(insertVe33VoteWeightAppliedEvent).toHaveBeenCalledWith(
      expect.anything(),
      {
        coreAddress: config.coreAddress,
        poolId,
        owner,
        stake: { id: stakeId, salt: 12n, endTime: 1_800_000_000n },
        weight: 123n,
        votedSwapFee: 17n,
        swapFee: 45n,
      },
    );
  });

  describe("LimitOrders", () => {
    const limitOrdersAddress = "0x4595274Bb18Aaa81FEFCF9e4dbCB018dd0D4b05A";
    const limitOrdersManagerAddress =
      "0xdd44796A7334fac01130DA54eb436F840f40Ec25";

    it("adds zero extra processors when limit order addresses are unset", () => {
      const base = createLogProcessorsV3({
        ...config,
        twammAddresses: [],
        ordersAddresses: [],
      });
      const explicitUnset = createLogProcessorsV3({
        ...config,
        twammAddresses: [],
        ordersAddresses: [],
        limitOrdersAddress: undefined,
        limitOrdersManagerAddress: undefined,
      });
      expect(explicitUnset.map((p) => [p.address, p.filter])).toEqual(
        base.map((p) => [p.address, p.filter]),
      );
    });

    it("registers strict topicless LimitOrders and ERC-721 Transfer LimitOrdersManager filters", () => {
      const base = createLogProcessorsV3({
        ...config,
        twammAddresses: [],
        ordersAddresses: [],
      });
      const withLimitOrders = createLogProcessorsV3({
        ...config,
        twammAddresses: [],
        ordersAddresses: [],
        limitOrdersAddress,
        limitOrdersManagerAddress,
      });

      const added = withLimitOrders.slice(base.length);
      expect(added).toHaveLength(2);
      expect(added[0].address).toBe(limitOrdersAddress);
      expect(added[0].filter).toEqual({ topics: [], strict: true });
      expect(added[1].address).toBe(limitOrdersManagerAddress);
      expect(added[1].filter.strict).toBe(false);
      expect(added[1].filter.topics).toHaveLength(1);
    });

    it("rejects identical LimitOrders and LimitOrdersManager addresses", () => {
      expect(() =>
        createLogProcessorsV3({
          ...config,
          twammAddresses: [],
          ordersAddresses: [],
          limitOrdersAddress,
          limitOrdersManagerAddress: limitOrdersAddress,
        }),
      ).toThrow("cannot share address");
    });

    it("loads optional env vars cleanly and requires V3 core when configured", () => {
      const prevLo = process.env.LIMIT_ORDERS_V3_ADDRESS;
      const prevMgr = process.env.LIMIT_ORDERS_MANAGER_V3_ADDRESS;
      try {
        delete process.env.LIMIT_ORDERS_V3_ADDRESS;
        delete process.env.LIMIT_ORDERS_MANAGER_V3_ADDRESS;
        expect(limitOrdersConfig(undefined)).toEqual({});

        process.env.LIMIT_ORDERS_V3_ADDRESS = limitOrdersAddress;
        process.env.LIMIT_ORDERS_MANAGER_V3_ADDRESS = limitOrdersManagerAddress;
        expect(() => limitOrdersConfig(undefined)).toThrow(
          "need the V3 contracts to be configured",
        );
        expect(limitOrdersConfig({ coreAddress: config.coreAddress })).toEqual({
          limitOrdersAddress,
          limitOrdersManagerAddress,
        });
      } finally {
        if (prevLo === undefined) delete process.env.LIMIT_ORDERS_V3_ADDRESS;
        else process.env.LIMIT_ORDERS_V3_ADDRESS = prevLo;
        if (prevMgr === undefined)
          delete process.env.LIMIT_ORDERS_MANAGER_V3_ADDRESS;
        else process.env.LIMIT_ORDERS_MANAGER_V3_ADDRESS = prevMgr;
      }
    });
  });
});
