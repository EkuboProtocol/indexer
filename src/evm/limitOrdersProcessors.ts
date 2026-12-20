import type { DAO } from "../_shared/dao";
import type { EventKey } from "../_shared/eventKey";
import { parseLimitOrdersLog } from "./limitOrdersEvent";
import {
  createContractEventProcessor,
  type EvmLogProcessor,
} from "./logProcessorsShared";

export const LIMIT_ORDERS_MANAGER_ABI = [
  {
    type: "event",
    name: "Transfer",
    inputs: [
      {
        name: "from",
        type: "address",
        indexed: true,
        internalType: "address",
      },
      {
        name: "to",
        type: "address",
        indexed: true,
        internalType: "address",
      },
      {
        name: "id",
        type: "uint256",
        indexed: true,
        internalType: "uint256",
      },
    ],
    anonymous: false,
  },
] as const;

export interface LimitOrdersProcessorConfig {
  limitOrdersAddress?: `0x${string}`;
  limitOrdersManagerAddress?: `0x${string}`;
}

export function createLimitOrdersProcessors({
  limitOrdersAddress,
  limitOrdersManagerAddress,
}: LimitOrdersProcessorConfig): EvmLogProcessor[] {
  if (
    limitOrdersAddress &&
    limitOrdersManagerAddress &&
    BigInt(limitOrdersAddress) === BigInt(limitOrdersManagerAddress)
  ) {
    throw new Error(
      `LIMIT_ORDERS_V3_ADDRESS and LIMIT_ORDERS_MANAGER_V3_ADDRESS cannot share address ${limitOrdersAddress}`,
    );
  }

  const processors: EvmLogProcessor[] = [];

  if (limitOrdersAddress) {
    processors.push({
      address: limitOrdersAddress,
      filter: {
        topics: [],
        strict: true,
      },
      async handler(dao: DAO, key: EventKey, event) {
        if (!event.data || event.data === "0x") {
          throw new Error("Event with no data from LimitOrders");
        }
        const parsed = parseLimitOrdersLog(event.data);
        if (parsed.kind === "take") {
          await dao.insertLimitOrderTakeEvent(parsed, key);
        } else {
          await dao.insertLimitOrderSetBatchEvent(parsed, key);
        }
      },
    });
  }

  if (limitOrdersManagerAddress) {
    processors.push(
      createContractEventProcessor({
        contractName: "LimitOrdersManager",
        address: limitOrdersManagerAddress,
        abi: LIMIT_ORDERS_MANAGER_ABI,
        eventName: "Transfer",
        async handler(dao, key, event) {
          await dao.insertNonfungibleTokenTransferEvent(event, key);
        },
      }),
    );
  }

  return processors;
}
