import type { LoadStoredBlocks, StreamMessage } from "./_shared/blockStream";
import type {
  DAO,
  DiscoveredAddressSource,
  IndexerCursor,
} from "./_shared/dao";

export type NetworkType = "evm" | "starknet";

export function isNetworkTypeValid(
  networkType: string | undefined,
): networkType is NetworkType {
  return Boolean(networkType && ["starknet", "evm"].includes(networkType));
}

export interface StreamOptions {
  startingCursor: IndexerCursor;
  loadPreviousCursor?: (before: number) => Promise<IndexerCursor | null>;
  loadStoredBlocks?: LoadStoredBlocks;
  /** Contracts an EVM stream already follows (see LogStreamFilter.discoveredBy). */
  loadDiscoveredAddresses?: (
    source: DiscoveredAddressSource,
  ) => Promise<`0x${string}`[]>;
}

export interface PrepareStartupOptions {
  initializedFreshCursor?: boolean;
}

export interface NetworkEntrypoint<TBlock> {
  prepareStartup?(
    dao: DAO,
    cursor: IndexerCursor,
    options?: PrepareStartupOptions,
  ): Promise<void>;
  createStream(
    streamOptions: StreamOptions,
  ): AsyncIterable<StreamMessage<unknown>>;
  getPlannedEvents(block: TBlock): number;
  processBlock(params: {
    previousCursor?: IndexerCursor;
    block: TBlock;
    blockNumber: number;
    dao: DAO;
  }): Promise<number>;
}
