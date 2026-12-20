import type { DAO, DiscoveredAddressSource } from "../_shared/dao";
import type { EventKey } from "../_shared/eventKey";
import { logger } from "../_shared/logger";
import type { LogStreamFilter, StreamBlock } from "./logStream";
import type {
  Abi,
  AbiParameterToPrimitiveType,
  ExtractAbiEvent,
  ExtractAbiEventNames,
} from "abitype";
import {
  type ContractEventName,
  decodeEventLog,
  encodeEventTopics,
} from "viem";

export type ContractEvent<
  abi extends Abi,
  N extends ExtractAbiEventNames<abi>,
> = {
  [
    P in ExtractAbiEvent<abi, N>["inputs"][number] as P extends {
      name: infer N extends string;
    }
      ? N
      : never
  ]: AbiParameterToPrimitiveType<P>;
};

export interface EvmLogProcessor {
  address: `0x${string}`;

  /**
   * When set, the processor handles logs of every contract this source names
   * (`address` is then the naming contract, not an emitter).
   */
  discoveredBy?: DiscoveredAddressSource;

  filter: {
    topics: (`0x${string}` | null)[];
    strict: boolean;
  };

  handler: (
    dao: DAO,
    key: EventKey,
    event: {
      topics: readonly `0x${string}`[];
      data: `0x${string}` | undefined;
    },
  ) => Promise<void>;
}

/** The log stream filters of `processors`; filter id = index + 1. */
export function logStreamFilters(
  processors: EvmLogProcessor[],
): LogStreamFilter[] {
  return processors.map((processor, ix) => ({
    id: ix + 1,
    address: processor.address,
    topics: processor.filter.topics,
    strict: processor.filter.strict,
    ...(processor.discoveredBy ? { discoveredBy: processor.discoveredBy } : {}),
  }));
}

/**
 * Runs a block's logs through the processors their filters matched, in log
 * order. Logs stay sequential so intra-block dependencies see prior writes.
 */
export async function processEvmBlock(
  processors: EvmLogProcessor[],
  block: StreamBlock,
  blockNumber: number,
  dao: DAO,
): Promise<number> {
  let eventsProcessed = 0;

  for (const log of block.logs) {
    const eventKey: EventKey = {
      blockNumber,
      transactionIndex: log.transactionIndex,
      eventIndex: log.logIndex,
      emitter: log.address,
      transactionHash: log.transactionHash,
    };

    await Promise.all(
      log.filterIds.map(async (matchingFilterId: number) => {
        eventsProcessed++;

        await processors[matchingFilterId - 1].handler(dao, eventKey, {
          topics: log.topics,
          data: log.data,
        });
      }),
    );
  }

  return eventsProcessed;
}

export type HandlerMap<T extends Abi> = {
  [eventName in ContractEventName<T>]?: Parameters<
    typeof createContractEventProcessor<T, eventName>
  >[0]["handler"];
};

export type ContractHandlers<T extends Abi> = {
  address: `0x${string}`;
  abi: T;
  handlers?: HandlerMap<T>;
  noTopics?: (
    dao: DAO,
    key: EventKey,
    data: `0x${string}` | undefined,
  ) => Promise<void>;
};

export type ContractHandlerDefinitions = Record<string, ContractHandlers<Abi>>;

type EventTopicsParameters = Parameters<typeof encodeEventTopics>[0];

export function createContractEventProcessor<
  T extends Abi,
  N extends ContractEventName<T>,
>({
  contractName,
  address,
  abi,
  eventName,
  handler: wrappedHandler,
}: {
  contractName: string;
  address: `0x${string}`;
  abi: T;
  eventName: N;
  handler(dao: DAO, key: EventKey, event: ContractEvent<T, N>): Promise<void>;
}): EvmLogProcessor {
  return {
    address,
    filter: {
      topics: encodeEventTopics({
        abi,
        eventName,
      } as EventTopicsParameters) as `0x${string}`[],
      strict: false,
    },
    async handler(dao, key, event) {
      if (event.topics.length === 0)
        throw new Error(`Event matched ${eventName} filter with no topics`);

      const result = decodeEventLog({
        abi,
        eventName: eventName,
        topics: event.topics as [`0x${string}`, ...topics: `0x${string}`[]],
        data: event.data,
        strict: true,
      });

      logger.debug(`Processing ${contractName}.${eventName}`, {
        key,
        event: result.args,
      });
      await wrappedHandler(dao, key, result.args as ContractEvent<T, N>);
    },
  };
}

export function createProcessorsFromHandlers(
  processors: ContractHandlerDefinitions,
): EvmLogProcessor[] {
  return Object.entries(processors).flatMap(
    ([contractName, { address, abi, handlers, noTopics }]) =>
      (noTopics
        ? [
            <EvmLogProcessor>{
              address,
              filter: {
                topics: [],
                strict: true,
              },
              handler(dao, eventKey, log): Promise<void> {
                return noTopics(dao, eventKey, log.data);
              },
            },
          ]
        : []
      ).concat(
        handlers
          ? Object.entries(handlers).map(
              ([eventName, handler]): EvmLogProcessor =>
                createContractEventProcessor({
                  contractName,
                  address,
                  abi,
                  eventName: eventName as ExtractAbiEventNames<typeof abi>,
                  handler: handler as Parameters<
                    typeof createContractEventProcessor<
                      typeof abi,
                      ExtractAbiEventNames<typeof abi>
                    >
                  >[0]["handler"],
                }),
            )
          : [],
      ),
  ) as EvmLogProcessor[];
}
