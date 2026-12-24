import {
  readSnapshot,
  requireHeader,
  sameHash,
} from "../_shared/blockSnapshot";
import { createStarknetAdapter, type StarknetRpc } from "./eventStream";
import { launchyFilters } from "./launchy";
import { CORE, LAUNCHY_CHAIN, LAUNCHY_START } from "./launchyDeployments";
import { keccak256, toHex } from "viem";

const coreFilters = ["PoolInitialized", "PositionUpdated"].map((name, id) => ({
  id: id + 1,
  fromAddress: toHex(BigInt(CORE)),
  keys: [toHex(BigInt(keccak256(toHex(name))) & ((1n << 250n) - 1n))],
}));

export interface LaunchyCaptureBoundary {
  number: number;
  hash: string;
}

// Capture is independent of the shared indexer cursor. The caller persists the
// returned range before advancing its own boundary; a failure returns no range.
export async function captureLaunchyForward(
  rpc: StarknetRpc,
  boundary: LaunchyCaptureBoundary,
  through: LaunchyCaptureBoundary,
) {
  if (
    !Number.isSafeInteger(boundary.number) ||
    !Number.isSafeInteger(through.number) ||
    boundary.number < LAUNCHY_START ||
    through.number <= boundary.number ||
    through.number - boundary.number > 500
  )
    throw new Error("Invalid Launchy capture range");
  if (
    BigInt(await rpc.request<string>("starknet_chainId", [])) !== LAUNCHY_CHAIN
  )
    throw new Error("Unexpected Launchy capture chain");
  const adapter = createStarknetAdapter({
    rpc,
    filters: [...coreFilters, ...launchyFilters(coreFilters.length + 1)],
  });
  const head = requireHeader(
    await adapter.fetchBlock(through.number),
    through.number,
  );
  if (!sameHash(through.hash, head.hash))
    throw new Error("Launchy capture end changed");
  const snapshot = await readSnapshot(
    adapter,
    { from: boundary.number + 1, to: through.number, head },
    boundary,
  );
  if (snapshot.cursorChanged)
    throw new Error("Launchy capture boundary changed");
  return {
    through: { ...through, time: head.timestamp.getTime() / 1000 },
    blocks: snapshot.blocks.filter((block) =>
      block.logs.some((event) =>
        event.filterIds.some((id) => id > coreFilters.length),
      ),
    ),
  };
}
