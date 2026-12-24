import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import {
  CORE as LAUNCHY_CORE,
  FACTORY as LAUNCHY_FACTORY,
  FACTORY_CLASS,
  GUARD,
  GUARD_CLASS,
  LAUNCHY_CHAIN,
  TOKEN_CLASS,
  deployments as LAUNCHY_DEPLOYMENTS,
} from "../../src/starknet/launchyDeployments";
import { launchySelectors } from "../../src/starknet/launchy";

export const STARKNET_CHAIN_ID = LAUNCHY_CHAIN; // 0x534e5f4d41494e
export const STARKNET_START_CURSOR = 19_173_102;

export const STARKNET_ADDR = {
  nft: "0x0111111111111111111111111111111111111111111111111111111111111101" as Hex,
  core: LAUNCHY_CORE as Hex,
  positions:
    "0x2e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067" as Hex,
  tokenRegistry:
    "0x0111111111111111111111111111111111111111111111111111111111111102" as Hex,
  tokenRegistryV2:
    "0x0111111111111111111111111111111111111111111111111111111111111103" as Hex,
  tokenRegistryV3:
    "0x0111111111111111111111111111111111111111111111111111111111111104" as Hex,
  twamm:
    "0x0111111111111111111111111111111111111111111111111111111111111105" as Hex,
  staker:
    "0x0111111111111111111111111111111111111111111111111111111111111106" as Hex,
  governor:
    "0x0111111111111111111111111111111111111111111111111111111111111107" as Hex,
  oracle:
    "0x0111111111111111111111111111111111111111111111111111111111111108" as Hex,
  limitOrders:
    "0x0111111111111111111111111111111111111111111111111111111111111109" as Hex,
  spline:
    "0x011111111111111111111111111111111111111111111111111111111111110a" as Hex,
  token0: "0x0100" as Hex,
  token1: "0x0200" as Hex,
  actor1: "0x0abc1" as Hex,
  actor2: "0x0abc2" as Hex,
};

const SELECTOR = {
  extensionCallPointsSet:
    "0x38a9213201ed0d67771d34d45fd58a5f718fcaf84ec8f5bcca5b8a4874fd104" as Hex,
  nftTransfer:
    "0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9" as Hex,
  positionUpdated:
    "0x03a7adca3546c213ce791fabf3b04090c163e419c808c9830fb343a4a395946e" as Hex,
  positionFeesCollected:
    "0x96982abd597114bdaa4a60612f87fabfcc7206aa12d61c50e7ba1e6c291100" as Hex,
  swapped:
    "0x157717768aca88da4ac4279765f09f4d0151823d573537fbbeb950cdbd9a870" as Hex,
  poolInitialized:
    "0x025ccf80ee62b2ca9b97c76ccea317c7f450fd6efb6ed6ea56da21d7bb9da5f1" as Hex,
  protocolFeesWithdrawn:
    "0x291697c8230383d5c3cc8dc39443356a7da6b0735605fb0ee0f7bfbb7b824a" as Hex,
  protocolFeesPaid:
    "0x5dacf59794364ad1555bb3c9b2346afa81e57e5c19bb6bae0d22721c96c4e5" as Hex,
  savedBalance:
    "0x0048796a25e5ceac9caf95a4618ebfd1516b51e5d994a49d28e22f09c64ad2ee" as Hex,
  feesAccumulated:
    "0x0237e5e0677822acfc9117ed0f7ba4810b2c6b539a2359e8d73f9025d56957aa" as Hex,
  registration:
    "0x3ea44da5af08f985c5ac763fa2573381d77aeee47d9a845f0c6764cb805d74" as Hex,
  orderUpdated:
    "0xb670ed7b7ee8ccb350963a7dea39493daff6e7a43ab021a0e4ac2d652d359e" as Hex,
  orderProceedsWithdrawn:
    "0x3e074150c5906b2e323cea942b41f67f3639fcae5dc1fe4cf19c6801dff89b5" as Hex,
  virtualOrdersExecuted:
    "0x29416aa69fb4a5270dd3c2b3e6d05f457dc0dbf96f423db1f86c5b7b2e6840f" as Hex,
  staked:
    "0x024fdaadc324c3bb8e59febfb2e8a399331e58193489e54ac40fec46745a9ebe" as Hex,
  withdrawn:
    "0x036a4d15ab9e146faab90d4abc1c0cad17c4ded24551c781ba100392b5a70248" as Hex,
  proposed:
    "0x02a98c37f5b13fe14803e72b284c81be9ebbedc6cf74ed8d1489ed74951cba3f" as Hex,
  canceled:
    "0xad1f80a0e6ac2d42f6ce99670de84817aef2368cd22a19f85fcb721f689192" as Hex,
  voted:
    "0x5c9afac1c510b50d3e0004024ba7b8e190864f1543dd8025d08f88410fb162" as Hex,
  executed:
    "0x01f4317aae43f6c24b2b85c6d8b21d5fa0a28cee0476cd52ca5d60d4787aab78" as Hex,
  described:
    "0x8643a1c8a461189d5b77de7576b06aa9148c9127101228f02816d13768e7a9" as Hex,
  reconfigured:
    "0x02b9973fd701ab68169e139e241db74576eca4e885bad73d016982a59f1ac9fb" as Hex,
  snapshot:
    "0x0385e1b60fdfb8aeee9212a69cdb72415cef7b24ec07a60cdd65b65d0582238b" as Hex,
  orderPlaced:
    "0x03b935dbbdb7f463a394fc8729e7e26e30edebbc3bd5617bf1d7cf9e1ce6f7cb" as Hex,
  orderClosed:
    "0x0196e77c6eab92283e3fc303198bb0a523c0c7d93b4de1d8bf636eab7517c4ae" as Hex,
  liquidityUpdated:
    "0x0203c047cc01ab425e271dd20fc0651f0e3ed06fb6545850508001db3c822b5d" as Hex,
};

function h(v: bigint | number): Hex {
  return `0x${BigInt(v).toString(16)}`;
}

function i129(v: bigint | number): Hex[] {
  const b = BigInt(v);
  return b < 0n ? [h(-b), "0x1"] : [h(b), "0x0"];
}

function u256(v: bigint | number): Hex[] {
  const b = BigInt(v);
  const mask = (1n << 128n) - 1n;
  return [h(b & mask), h(b >> 128n)];
}

function shortString(s: string): Hex {
  return `0x${Buffer.from(s, "ascii").toString("hex")}`;
}

function byteArray(s: string): Hex[] {
  const buf = Buffer.from(s, "utf8");
  const fullWords: Hex[] = [];
  let i = 0;
  for (; i + 31 <= buf.length; i += 31) {
    fullWords.push(`0x${buf.subarray(i, i + 31).toString("hex")}`);
  }
  const rem = buf.subarray(i);
  return [
    h(fullWords.length),
    ...fullWords,
    rem.length > 0 ? `0x${rem.toString("hex")}` : "0x0",
    h(rem.length),
  ];
}

export interface StarknetEmittedEvent {
  from_address: Hex;
  keys: Hex[];
  data: Hex[];
  block_hash: Hex;
  block_number: number;
  transaction_hash: Hex;
  transaction_index?: number;
  event_index?: number;
}

export interface StarknetBlockHeader {
  block_hash: Hex;
  block_number: number;
  parent_hash: Hex;
  timestamp: number;
  l2_gas_price: { price_in_fri: Hex };
}

export interface StarknetFixture {
  chainId: bigint;
  startingCursor: number;
  blocks: Map<number, StarknetBlockHeader>;
  finalizedBlock: number;
  /** Split into two pages to exercise continuation_token pagination. */
  eventPages: StarknetEmittedEvent[][];
  classHashes: Map<string, Hex>;
  env: Record<string, string>;
}

const PROTOCOL_FEES_SALT = 0x50524f544f434f4c5f46454553n;
const ROOT = resolve(import.meta.dir, "../..");

interface LaunchyFixtureBlock {
  number: number;
  hash: Hex;
  time: number;
  transactionIndex: number;
  transactionHash: Hex;
  events: { from_address: Hex; keys: Hex[]; data: Hex[] }[];
}

function recordLaunchyCreatedTokenClasses(
  classHashes: Map<string, Hex>,
  launchyBlocks: LaunchyFixtureBlock[],
): void {
  for (const dep of LAUNCHY_DEPLOYMENTS) {
    for (const r of launchyBlocks) {
      for (const e of r.events) {
        if (
          BigInt(e.keys[0] ?? "0x0") === BigInt(launchySelectors.created) &&
          BigInt(e.from_address) === BigInt(dep.address) &&
          e.data[5]
        ) {
          classHashes.set(BigInt(e.data[5]).toString(), h(dep.tokenClass));
        }
      }
    }
  }
}

function appendLaunchyConfigEvents(
  page1: StarknetEmittedEvent[],
  classHashes: Map<string, Hex>,
  lb: LaunchyFixtureBlock,
  hash1: Hex,
): void {
  let evIdx = 0;
  for (const e of lb.events) {
    // Also record class hash for any launched token mentioned in Launchy fixture
    if (
      BigInt(e.from_address) !== BigInt(LAUNCHY_CORE) &&
      BigInt(e.from_address) !== BigInt(STARKNET_ADDR.positions) &&
      !classHashes.has(BigInt(e.from_address).toString())
    ) {
      classHashes.set(BigInt(e.from_address).toString(), h(TOKEN_CLASS));
    }
    page1.push({
      from_address: e.from_address,
      keys: e.keys,
      data: e.data,
      block_hash: hash1,
      block_number: lb.number,
      transaction_hash: lb.transactionHash,
      transaction_index: lb.transactionIndex,
      event_index: evIdx++,
    });
  }
}

function appendLaunchySimpleEvents(
  target: StarknetEmittedEvent[],
  events: LaunchyFixtureBlock["events"],
  blockHash: Hex,
  blockNumber: number,
  txHash: Hex,
  txIndex: number,
): void {
  let idx = 0;
  for (const e of events) {
    target.push({
      from_address: e.from_address,
      keys: e.keys,
      data: e.data,
      block_hash: blockHash,
      block_number: blockNumber,
      transaction_hash: txHash,
      transaction_index: txIndex,
      event_index: idx++,
    });
  }
}

export function buildStarknetScenarioDFixture(): StarknetFixture {
  const blocks = new Map<number, StarknetBlockHeader>();
  const classHashes = new Map<string, Hex>();

  classHashes.set(BigInt(LAUNCHY_FACTORY).toString(), h(FACTORY_CLASS));
  classHashes.set(GUARD.toString(), h(GUARD_CLASS));
  for (const dep of LAUNCHY_DEPLOYMENTS) {
    classHashes.set(BigInt(dep.address).toString(), h(dep.factoryClass));
    classHashes.set(dep.guard.toString(), h(dep.guardClass));
  }

  // Load real Launchy mainnet fixture blocks (config + created/launched + claim/payout)
  const launchyBlocks = JSON.parse(
    readFileSync(resolve(ROOT, "tests/fixtures/launchy/mainnet.json"), "utf8"),
  ) as LaunchyFixtureBlock[];
  recordLaunchyCreatedTokenClasses(classHashes, launchyBlocks);
  const lb0 = launchyBlocks.find((r) => r.number === 19_172_556)!;
  const lbCreated = launchyBlocks.find((r) => r.number === 19_173_103)!;
  const lbPaid = launchyBlocks.find((r) => r.number === 19_173_914)!;
  const lb = { ...lbCreated, events: lb0.events }; // block 19173103 (>= FACTORY firstBlock 19172558)

  // Intentionally strip leading zeros (<64 hex chars) to verify canonicalFelt!
  const hash1: Hex =
    "0x23fe89331f92ebf5594e7808a4bc7ec33966d8bd975e20e8cf215118297695c";
  const hash2 = "0xabc1234567890" as Hex;

  blocks.set(lb.number - 1, {
    block_hash: "0x19172555",
    block_number: lb.number - 1,
    parent_hash: "0x19172554",
    timestamp: lb.time - 30,
    l2_gas_price: { price_in_fri: "0x1000" },
  });
  blocks.set(lb.number, {
    block_hash: hash1,
    block_number: lb.number,
    parent_hash: "0x19172555",
    timestamp: lb.time,
    l2_gas_price: { price_in_fri: "0x1000" },
  });
  blocks.set(lb.number + 1, {
    block_hash: hash2,
    block_number: lb.number + 1,
    parent_hash: hash1,
    timestamp: lb.time + 30,
    l2_gas_price: { price_in_fri: "0x1200" },
  });

  const poolKeyData: Hex[] = [
    STARKNET_ADDR.token0,
    STARKNET_ADDR.token1,
    h(1000n),
    h(60n),
    "0x0",
  ];

  // Page 1: Launchy block + core/NFT/token registry events in block lb.number
  const page1: StarknetEmittedEvent[] = [];
  appendLaunchyConfigEvents(page1, classHashes, lb, hash1);
  appendLaunchySimpleEvents(
    page1,
    lbCreated.events,
    hash1,
    lb.number,
    lbCreated.transactionHash,
    50,
  );

  const tx2 = "0x99900001" as Hex;
  const addEv = (
    target: StarknetEmittedEvent[],
    blockNumber: number,
    blockHash: Hex,
    txHash: Hex,
    txIndex: number,
    idx: number,
    fromAddress: Hex,
    key: Hex,
    data: Hex[],
  ) => {
    target.push({
      from_address: fromAddress,
      keys: [key],
      data,
      block_hash: blockHash,
      block_number: blockNumber,
      transaction_hash: txHash,
      transaction_index: txIndex,
      event_index: idx,
    });
  };

  let idx = 0;
  // Core ExtensionCallPointsSet
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.extensionCallPointsSet,
    [
      STARKNET_ADDR.twamm,
      "0x1",
      "0x0",
      "0x1",
      "0x1",
      "0x0",
      "0x0",
      "0x0",
      "0x0",
    ],
  );
  // NFT Transfer
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.nft,
    SELECTOR.nftTransfer,
    ["0x0", STARKNET_ADDR.actor1, ...u256(1n)],
  );
  // Core PoolInitialized
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.poolInitialized,
    [...poolKeyData, ...i129(120), ...u256(1n << 128n)],
  );
  // Core PositionUpdated
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.positionUpdated,
    [
      STARKNET_ADDR.positions,
      ...poolKeyData,
      "0x1",
      ...i129(-600),
      ...i129(600),
      ...i129(1_000_000n),
      ...i129(50_000n),
      ...i129(25_000n),
    ],
  );
  // Core Swapped
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.swapped,
    [
      STARKNET_ADDR.actor1,
      ...poolKeyData,
      ...i129(10_000n),
      "0x0",
      ...u256(1n << 128n),
      "0x0",
      ...i129(10_000n),
      ...i129(-4_900n),
      ...u256(1n << 128n),
      ...i129(118),
      h(1_000_000n),
    ],
  );
  // Core PositionFeesCollected + SavedBalance (protocol fee withholding!)
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.positionFeesCollected,
    [
      ...poolKeyData,
      "0x1",
      STARKNET_ADDR.positions,
      ...i129(-600),
      ...i129(600),
      ...i129(-100n),
      ...i129(-50n),
    ],
  );
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.savedBalance,
    [
      STARKNET_ADDR.positions,
      STARKNET_ADDR.token0,
      h(PROTOCOL_FEES_SALT),
      h(10n),
    ],
  );
  // Core ProtocolFeesPaid, ProtocolFeesWithdrawn, FeesAccumulated
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.protocolFeesPaid,
    [
      ...poolKeyData,
      "0x1",
      STARKNET_ADDR.positions,
      ...i129(-600),
      ...i129(600),
      ...i129(5n),
      ...i129(2n),
    ],
  );
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.protocolFeesWithdrawn,
    [STARKNET_ADDR.actor2, STARKNET_ADDR.token0, h(5n)],
  );
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.feesAccumulated,
    [...poolKeyData, h(40n), h(20n)],
  );

  // Also initialize TWAMM, LimitOrders, and Spline pools so pool_key_id foreign keys resolve cleanly
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.poolInitialized,
    [
      STARKNET_ADDR.token0,
      STARKNET_ADDR.token1,
      h(1000n),
      h(354892n),
      STARKNET_ADDR.twamm,
      ...i129(0),
      ...u256(1n << 128n),
    ],
  );
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.poolInitialized,
    [
      STARKNET_ADDR.token0,
      STARKNET_ADDR.token1,
      h(0n),
      h(128n),
      STARKNET_ADDR.limitOrders,
      ...i129(0),
      ...u256(1n << 128n),
    ],
  );
  addEv(
    page1,
    lb.number,
    hash1,
    tx2,
    2,
    idx++,
    STARKNET_ADDR.core,
    SELECTOR.poolInitialized,
    [
      STARKNET_ADDR.token0,
      STARKNET_ADDR.token1,
      h(0n),
      h(354892n),
      STARKNET_ADDR.oracle,
      ...i129(0),
      ...u256(1n << 128n),
    ],
  );

  // Page 2: Launchy claim+payout + TokenRegistry V1/V2/V3, TWAMM, Oracle, LimitOrders, Spline, Staker, Governor in block lb.number+1
  const page2: StarknetEmittedEvent[] = [];
  const bn2 = lb.number + 1;
  const tx3 = "0x99900002" as Hex;
  appendLaunchySimpleEvents(
    page2,
    lbPaid.events,
    hash2,
    bn2,
    lbPaid.transactionHash,
    50,
  );
  let idx2 = 0;

  // TokenRegistry V1, V2, V3 (Cairo ByteArray)
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.tokenRegistry,
    SELECTOR.registration,
    [
      "0x0301",
      shortString("Token One"),
      shortString("TK1"),
      h(18),
      h(1_000_000n),
    ],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.tokenRegistryV2,
    SELECTOR.registration,
    ["0x0302", shortString("Token Two"), shortString("TK2"), h(6), h(500_000n)],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.tokenRegistryV3,
    SELECTOR.registration,
    [
      "0x0303",
      ...byteArray("Token Three Long Name From V3 Registry"),
      ...byteArray("TK3"),
      h(18),
      h(2_000_000n),
    ],
  );
  // TWAMM OrderUpdated, VirtualOrdersExecuted, OrderProceedsWithdrawn
  const orderKeyData: Hex[] = [
    STARKNET_ADDR.token0,
    STARKNET_ADDR.token1,
    h(1000n),
    h(lb.time),
    h(lb.time + 3600),
  ];
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.twamm,
    SELECTOR.orderUpdated,
    [STARKNET_ADDR.actor1, "0x11", ...orderKeyData, ...i129(123_456n)],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.twamm,
    SELECTOR.virtualOrdersExecuted,
    [
      STARKNET_ADDR.token0,
      STARKNET_ADDR.token1,
      h(1000n),
      h(123_456n),
      h(0n),
      ...i129(100n),
      ...i129(-50n),
    ],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.twamm,
    SELECTOR.orderProceedsWithdrawn,
    [STARKNET_ADDR.actor1, "0x11", ...orderKeyData, h(777n)],
  );
  // Oracle Snapshot
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.oracle,
    SELECTOR.snapshot,
    [
      STARKNET_ADDR.token0,
      STARKNET_ADDR.token1,
      h(1),
      h(lb.time + 30),
      ...i129(-12345),
    ],
  );
  // LimitOrders OrderPlaced + OrderClosed
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.limitOrders,
    SELECTOR.orderPlaced,
    [
      STARKNET_ADDR.actor1,
      "0x22",
      STARKNET_ADDR.token0,
      STARKNET_ADDR.token1,
      ...i129(128),
      h(500_000n),
      h(10_000n),
    ],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.limitOrders,
    SELECTOR.orderClosed,
    [
      STARKNET_ADDR.actor1,
      "0x22",
      STARKNET_ADDR.token0,
      STARKNET_ADDR.token1,
      ...i129(128),
      h(1_000n),
      h(9_000n),
    ],
  );
  // Spline LiquidityUpdated
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.spline,
    SELECTOR.liquidityUpdated,
    [
      ...poolKeyData,
      STARKNET_ADDR.actor1,
      ...i129(10_000n),
      ...u256(5_000n),
      ...i129(2_000n),
      ...i129(1_000n),
      h(20n),
      h(10n),
    ],
  );
  // Staker Staked + Withdrawn
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.staker,
    SELECTOR.staked,
    [STARKNET_ADDR.actor1, h(1_000_000n), STARKNET_ADDR.actor2],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.staker,
    SELECTOR.withdrawn,
    [
      STARKNET_ADDR.actor1,
      STARKNET_ADDR.actor2,
      STARKNET_ADDR.actor1,
      h(250_000n),
    ],
  );
  // Governor Reconfigured, Proposed (with call), Voted, Executed (with results), Described, Canceled
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.governor,
    SELECTOR.reconfigured,
    [h(100), h(600), h(300), h(10_000n), h(1_000n), h(50), h(500), h(1)],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.governor,
    SELECTOR.proposed,
    [
      "0x1",
      STARKNET_ADDR.actor1,
      h(1), // 1 call
      "0xdead",
      "0xbeef",
      h(2),
      "0x1",
      "0x2",
      h(1), // config_version
    ],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.governor,
    SELECTOR.voted,
    ["0x1", STARKNET_ADDR.actor2, h(50_000n), "0x1"],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.governor,
    SELECTOR.executed,
    ["0x1", h(1), h(1), "0x42"],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.governor,
    SELECTOR.described,
    ["0x1", ...byteArray("Parity test proposal description")],
  );
  addEv(
    page2,
    bn2,
    hash2,
    tx3,
    0,
    idx2++,
    STARKNET_ADDR.governor,
    SELECTOR.canceled,
    ["0x1"],
  );

  const env: Record<string, string> = {
    NETWORK: "parity-d1",
    CHAIN_ID: String(STARKNET_CHAIN_ID),
    STARTING_CURSOR_BLOCK_NUMBER: String(STARKNET_START_CURSOR),
    NFT_ADDRESS: STARKNET_ADDR.nft,
    CORE_ADDRESS: STARKNET_ADDR.core,
    POSITIONS_ADDRESS: STARKNET_ADDR.positions,
    TOKEN_REGISTRY_ADDRESS: STARKNET_ADDR.tokenRegistry,
    TOKEN_REGISTRY_V2_ADDRESS: STARKNET_ADDR.tokenRegistryV2,
    TOKEN_REGISTRY_V3_ADDRESS: STARKNET_ADDR.tokenRegistryV3,
    TWAMM_ADDRESS: STARKNET_ADDR.twamm,
    STAKER_ADDRESS: STARKNET_ADDR.staker,
    GOVERNOR_ADDRESS: STARKNET_ADDR.governor,
    ORACLE_ADDRESS: STARKNET_ADDR.oracle,
    LIMIT_ORDERS_ADDRESS: STARKNET_ADDR.limitOrders,
    SPLINE_LIQUIDITY_PROVIDER_ADDRESS: STARKNET_ADDR.spline,
    GET_LOGS_RANGE_SIZE: "50",
    POLL_INTERVAL_MS: "100",
    MAX_POLL_INTERVAL_MS: "200",
    QUIET_POLLS_BEFORE_BACKOFF: "100",
    NO_BLOCKS_TIMEOUT_MS: "0",
    LOG_LEVEL: "error",
  };

  return {
    chainId: STARKNET_CHAIN_ID,
    startingCursor: STARKNET_START_CURSOR,
    blocks,
    finalizedBlock: bn2,
    eventPages: [page1, page2],
    classHashes,
    env,
  };
}
