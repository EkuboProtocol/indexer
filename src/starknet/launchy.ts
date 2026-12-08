import { keccak256, toHex, type Hex } from "viem";
import type { EventKey } from "../_shared/eventKey";
import type { DAO } from "../_shared/dao";
import type { StarknetRpc, StarknetStreamBlock } from "./eventStream";
import {
  parsePoolInitializedEvent,
  parsePositionUpdatedEvent,
  type PoolKey,
} from "./core";
import type { StarknetStreamEvent, StarknetStreamFilter } from "./eventStream";
import { computeKeyHash } from "./poolKeyHash";

import {
  CORE,
  POSITIONS,
  TOKEN_CLASS,
  deployments,
  factoryByAddress,
  type LaunchyDeployment,
} from "./launchyDeployments";
const QUOTES = new Set([
  0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938dn,
  0x787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135n,
  0x5ce53b9b68fb8e9ecab9283a96d97948914733fd6ed8d9a53a276a419497841n,
]);
const FEE = 3402823669209384634633746074317682114n;
const SPACING = 20_000n;

const selector = (name: string): Hex =>
  toHex(BigInt(keccak256(toHex(name))) & ((1n << 250n) - 1n));

export const launchySelectors = {
  created: selector("MemecoinCreated"),
  launched: selector("MemecoinLaunched"),
  claim: selector("LaunchFeesClaimed"),
  template: selector("MemecoinClassHashUpdated"),
  core: selector("EkuboCoreUpdated"),
  positions: selector("EkuboPositionsUpdated"),
  platform: selector("PlatformConfigUpdated"),
  pause: selector("PauseUpdated"),
  oracle: selector("OracleConfigUpdated"),
  payout: selector("HolderRewardPaid"),
} as const;

const initializationSelector = BigInt(selector("PoolInitialized"));
const positionSelector = BigInt(selector("PositionUpdated"));

export function launchyFilters(firstId: number): StarknetStreamFilter[] {
  const filters: StarknetStreamFilter[] = [
    { id: firstId, keys: [launchySelectors.payout] },
  ];
  for (const { address } of deployments) {
    for (const key of Object.values(launchySelectors)) {
      if (key !== launchySelectors.payout)
        filters.push({
          id: firstId + filters.length,
          fromAddress: address,
          keys: [key],
        });
    }
  }
  return filters;
}

type FactoryKind = Exclude<keyof typeof launchySelectors, "payout">;
const factoryKinds = new Map(
  Object.entries(launchySelectors)
    .filter(([kind]) => kind !== "payout")
    .map(([kind, key]) => [BigInt(key), kind as FactoryKind]),
);
const widths: Record<FactoryKind, number> = {
  created: 6,
  launched: 15,
  claim: 10,
  template: 1,
  core: 1,
  positions: 1,
  platform: 2,
  pause: 1,
  oracle: 3,
};

export interface LaunchyRecord {
  kind: FactoryKind | "payout";
  token: bigint | null;
  fields: Record<string, string>;
}

function fields(values: Record<string, bigint>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, v.toString()]),
  );
}

function u256(low: bigint, high: bigint): bigint {
  if (low >= 1n << 128n || high >= 1n << 128n || low < 0n || high < 0n) {
    throw new Error("Invalid Launchy u256 limbs");
  }
  return low + (high << 128n);
}

function samePool(left: PoolKey, right: PoolKey): boolean {
  return (
    left.token0 === right.token0 &&
    left.token1 === right.token1 &&
    left.fee === right.fee &&
    left.tick_spacing === right.tick_spacing &&
    left.extension === right.extension
  );
}

function onlyMatching<T>(
  events: readonly StarknetStreamEvent[],
  sel: bigint,
  match: (value: T) => boolean,
  parse: (data: readonly Hex[], offset: number) => { value: T },
): StarknetStreamEvent | undefined {
  const matches = events.filter(
    (event) =>
      BigInt(event.address) === BigInt(CORE) &&
      BigInt(event.keys[0] ?? "0x0") === sel &&
      match(parse(event.data, 0).value),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function rewardPool(
  token: bigint,
  quote: bigint,
  fee: bigint,
  spacing: bigint,
  extension: bigint,
): PoolKey {
  return {
    token0: token < quote ? token : quote,
    token1: token > quote ? token : quote,
    fee,
    tick_spacing: spacing,
    extension,
  };
}

function launch(
  dep: LaunchyDeployment,
  d: bigint[],
  earlier: readonly StarknetStreamEvent[],
): LaunchyRecord | null {
  const [
    token,
    quote,
    q0,
    q1,
    lp0,
    lp1,
    duration,
    creatorBuyBps,
    fee,
    spacing,
    startMagnitude,
    startNegative,
    bound,
    core,
    position,
  ] = d;
  const tokenIsToken1 = token > quote;
  const pool = rewardPool(token, quote, fee, spacing, dep.guard);
  if (
    !validLaunch(dep, { token, quote, duration, fee, spacing, core, position })
  )
    return null;
  if (startNegative !== 0n && startNegative !== 1n) return null;
  const tick =
    startMagnitude *
    (startNegative === 1n ? -1n : 1n) *
    (tokenIsToken1 ? -1n : 1n);
  const init = onlyMatching(
    earlier,
    initializationSelector,
    (value) => samePool(value.pool_key, pool) && value.tick === tick,
    parsePoolInitializedEvent,
  );
  const deposit = onlyMatching(
    earlier,
    positionSelector,
    (value) =>
      samePool(value.pool_key, pool) &&
      value.params.salt === position &&
      value.params.liquidity_delta > 0n &&
      value.params.bounds.lower === (tokenIsToken1 ? -bound : tick) &&
      value.params.bounds.upper === (tokenIsToken1 ? tick : bound),
    parsePositionUpdatedEvent,
  );
  if (!init || !deposit || init.eventIndex >= deposit.eventIndex) return null;
  const { locker } = parsePositionUpdatedEvent(deposit.data, 0).value;
  return {
    kind: "launched",
    token,
    fields: fields({
      quote,
      core,
      position,
      fee,
      spacing,
      guard: dep.guard,
      guard_class: dep.guardClass,
      route_model: dep.route ? 1n : 0n,
      quote_amount: u256(q0, q1),
      token0: pool.token0,
      token1: pool.token1,
      pool_id: computeKeyHash(pool),
      duration,
      creator_buy_bps: creatorBuyBps,
      lp_amount: u256(lp0, lp1),
      locker,
      init_index: BigInt(init.eventIndex),
      deposit_index: BigInt(deposit.eventIndex),
    }),
  };
}

function validLaunch(
  dep: LaunchyDeployment,
  p: {
    token: bigint;
    quote: bigint;
    duration: bigint;
    fee: bigint;
    spacing: bigint;
    core: bigint;
    position: bigint;
  },
): boolean {
  if (p.token === p.quote || p.core !== BigInt(CORE) || p.position <= 0n)
    return false;
  return (
    !dep.rewardAbi ||
    (!QUOTES.has(p.token) &&
      QUOTES.has(p.quote) &&
      p.duration === 900n &&
      p.fee === FEE &&
      p.spacing === SPACING)
  );
}

export function decodeLaunchyFactory(
  event: StarknetStreamEvent,
  earlier: readonly StarknetStreamEvent[],
): LaunchyRecord | null {
  const dep = factoryByAddress.get(BigInt(event.address));
  if (!dep) return null;
  const kind = factoryKinds.get(BigInt(event.keys[0] ?? "0x0"));
  if (!kind) return null;
  const width = kind === "claim" && !dep.rewardAbi ? 9 : widths[kind];
  if (event.keys.length !== 1 || event.data.length !== width) {
    throw new Error(`Unexpected Launchy ${kind} event layout`);
  }
  return factoryPayload(dep, kind, event.data.map(BigInt), earlier);
}

function factoryPayload(
  dep: LaunchyDeployment,
  kind: FactoryKind,
  d: bigint[],
  earlier: readonly StarknetStreamEvent[],
): LaunchyRecord | null {
  if (kind === "launched") {
    // Origin is a statement from this factory, not a routing decision. Keep
    // its launch even when the Core/position evidence does not fit our model.
    return (
      launch(dep, d, earlier) ?? {
        kind,
        token: d[0],
        fields: fields({
          quote: d[1],
          quote_amount: u256(d[2], d[3]),
          lp_amount: u256(d[4], d[5]),
          duration: d[6],
          creator_buy_bps: d[7],
          fee: d[8],
          spacing: d[9],
          core: d[13],
          position: d[14],
          route_model: 0n,
          token0: d[0] < d[1] ? d[0] : d[1],
          token1: d[0] > d[1] ? d[0] : d[1],
        }),
      }
    );
  }
  if (kind === "created")
    return {
      kind,
      token: d[5],
      fields: fields({
        owner: d[0],
        name_word: d[1],
        symbol_word: d[2],
        initial_supply: u256(d[3], d[4]),
      }),
    };
  if (kind === "claim")
    return {
      kind,
      token: d[0],
      fields: fields({
        creator: d[1],
        treasury: d[2],
        token0: d[3],
        token1: d[4],
        gross0: d[5],
        gross1: d[6],
        platform0: d[7],
        platform1: d[8],
        ...(dep.rewardAbi ? { holder_quote_funded: d[9] } : {}),
      }),
    };
  const names = {
    template: ["class_hash"],
    core: ["core"],
    positions: ["positions"],
    platform: ["treasury", "fee_token"],
    pause: ["paused"],
    oracle: ["oracle", "target_fee_usd_micro", "max_age_seconds"],
  }[kind];
  return {
    kind,
    token: null,
    fields: fields(Object.fromEntries(names.map((name, i) => [name, d[i]]))),
  };
}

export function decodeLaunchyPayout(event: StarknetStreamEvent): LaunchyRecord {
  if (event.keys.length !== 2 || event.data.length !== 2) {
    throw new Error("Unexpected Launchy HolderRewardPaid event layout");
  }
  return {
    kind: "payout",
    token: BigInt(event.address),
    fields: fields({
      holder: BigInt(event.keys[1]),
      amount: u256(BigInt(event.data[0]), BigInt(event.data[1])),
    }),
  };
}

function pinFor(dep: LaunchyDeployment) {
  return {
    factory: BigInt(dep.address),
    factoryClass: dep.factoryClass,
    tokenClass: dep.tokenClass,
    core: BigInt(CORE),
    positions: POSITIONS,
  };
}

export async function processLaunchyBlock(
  dao: DAO,
  block: StarknetStreamBlock,
  blockNumber: number,
  rpc: StarknetRpc,
): Promise<void> {
  // Lookups are pinned to the accepted block hash, and only made for factory
  // events, never for swaps. Cache within one block, never across a rollback.
  const classes = new Map<bigint, bigint>();
  const classAt = async (address: bigint) => {
    let hash = classes.get(address);
    if (hash === undefined) {
      hash = BigInt(
        await rpc.request<Hex>("starknet_getClassHashAt", [
          { block_hash: block.header.blockHash },
          toHex(address),
        ]),
      );
      classes.set(address, hash);
    }
    return hash;
  };
  let transactionIndex = -1;
  let earlier: StarknetStreamEvent[] = [];
  for (const event of block.logs) {
    if (transactionIndex !== event.transactionIndex) {
      transactionIndex = event.transactionIndex;
      earlier = [];
    }
    await processLaunchyEvent(dao, blockNumber, event, earlier, classAt);
    if (BigInt(event.address) === BigInt(CORE)) earlier.push(event);
  }
}

async function processLaunchyEvent(
  dao: DAO,
  blockNumber: number,
  event: StarknetStreamEvent,
  earlier: StarknetStreamEvent[],
  classAt: (address: bigint) => Promise<bigint>,
) {
  const key = launchyEventKey(blockNumber, event);
  if (BigInt(event.keys[0] ?? "0x0") === BigInt(launchySelectors.payout)) {
    const source = await dao.launchyRewardFactory(key, TOKEN_CLASS);
    const dep = source === null ? undefined : factoryByAddress.get(source);
    if (
      dep?.rewardAbi &&
      (await classAt(BigInt(event.address))) === dep.tokenClass
    ) {
      await dao.insertLaunchyEvent(
        key,
        decodeLaunchyPayout(event),
        pinFor(dep),
      );
    }
    return;
  }
  await processFactoryEvent(dao, blockNumber, event, earlier, classAt, key);
}

async function processFactoryEvent(
  dao: DAO,
  blockNumber: number,
  event: StarknetStreamEvent,
  earlier: StarknetStreamEvent[],
  classAt: (address: bigint) => Promise<bigint>,
  key: EventKey,
) {
  const dep = factoryByAddress.get(BigInt(event.address));
  if (!dep || blockNumber < dep.firstBlock) return;
  if ((await classAt(BigInt(dep.address))) !== dep.factoryClass) return;
  const record = decodeLaunchyFactory(event, earlier);
  if (!record) return;
  if (record.kind === "created" && record.token !== null)
    record.fields.deployed_class = (await classAt(record.token)).toString();
  if (
    record.kind === "launched" &&
    (await classAt(dep.guard)) !== dep.guardClass
  )
    return;
  await dao.insertLaunchyEvent(key, record, pinFor(dep));
}

export function launchyEventKey(
  blockNumber: number,
  event: StarknetStreamEvent,
): EventKey {
  return {
    blockNumber,
    transactionIndex: event.transactionIndex,
    eventIndex: event.eventIndex,
    emitter: event.address,
    transactionHash: event.transactionHash,
  };
}
