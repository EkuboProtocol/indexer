import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import postgres, { type Sql } from "postgres";
import shift from "postgres-shift";
import { type Hex, toHex } from "viem";
import { DAO } from "../src/_shared/dao";
import {
  CORE,
  FACTORY,
  GUARD,
  LAUNCHY_CHAIN,
  LAUNCHY_START,
  TOKEN_CLASS,
  deployments,
} from "../src/starknet/launchyDeployments";
import {
  decodeLaunchyFactory,
  decodeLaunchyPayout,
  launchySelectors,
  processLaunchyBlock,
} from "../src/starknet/launchy";
import type {
  StarknetRpc,
  StarknetStreamBlock,
} from "../src/starknet/eventStream";
import receipts from "./fixtures/launchy/mainnet.json";
import otherMarkets from "./fixtures/launchy/other-markets.json";

function block(r: (typeof receipts)[number]): StarknetStreamBlock {
  return {
    header: {
      blockNumber: BigInt(r.number),
      blockHash: r.hash as Hex,
      timestamp: new Date(r.time * 1000),
      baseFeePerGas: null,
    },
    logs: r.events.map((event, i) => ({
      address: event.from_address as Hex,
      keys: event.keys as Hex[],
      data: event.data as Hex[],
      eventIndex: i,
      transactionIndex: r.transactionIndex,
      transactionHash: r.transactionHash as Hex,
      filterIds: [],
    })),
  };
}
const first = block(receipts.find((r) => r.number === 19173103)!);
const paid = block(receipts.find((r) => r.number === 19173914)!);
const created = first.logs.find((e) => e.keys[0] === launchySelectors.created)!;
const payout = paid.logs.find((e) => e.keys[0] === launchySelectors.payout)!;
const token = BigInt(created.data[5]).toString();
const chain = LAUNCHY_CHAIN.toString();
const hashes = new Map<bigint, bigint>();
for (const dep of deployments) {
  hashes.set(BigInt(dep.address), dep.factoryClass);
  hashes.set(dep.guard, dep.guardClass);
  for (const r of [...receipts, ...otherMarkets]) {
    const e = r.events.find(
      (e) =>
        e.keys[0] === launchySelectors.created &&
        BigInt(e.from_address) === BigInt(dep.address),
    );
    if (e) hashes.set(BigInt(e.data[5]), dep.tokenClass);
  }
}
const rpc: StarknetRpc = {
  request<T>(method: string, params: unknown) {
    expect(method).toBe("starknet_getClassHashAt");
    const [anchor, address] = params as [{ block_hash: Hex }, Hex];
    expect(anchor.block_hash).toMatch(/^0x/);
    return Promise.resolve(toHex(hashes.get(BigInt(address))!) as T);
  },
};

test("mainnet signed bounds, both token orders, full-width words and legacy claim ABI", () => {
  for (const r of [...receipts, ...otherMarkets]) {
    const b = block(r);
    for (const e of b.logs.filter(
      (e) => e.keys[0] === launchySelectors.launched,
    )) {
      const parsed = decodeLaunchyFactory(e, b.logs.slice(0, e.eventIndex));
      expect(parsed?.fields.position).toBe(BigInt(e.data[14]).toString());
      expect(parsed?.fields.route_model).toBe(
        e.address === FACTORY ? "1" : "0",
      );
      expect(decodeLaunchyFactory(e, [])?.fields.route_model).toBe("0");
    }
  }
  const fake = { ...created, data: [...created.data] };
  fake.data[4] = "0x1";
  expect(decodeLaunchyFactory(fake, [])?.fields.initial_supply).toBe(
    (BigInt(created.data[3]) + (1n << 128n)).toString(),
  );
  expect(
    decodeLaunchyPayout({ ...payout, data: ["0x1", "0x1"] }).fields.amount,
  ).toBe(((1n << 128n) + 1n).toString());
  const claim = paid.logs.find((e) => e.keys[0] === launchySelectors.claim)!;
  const legacy = {
    ...claim,
    address: deployments[2].address,
    data: claim.data.slice(0, 9),
  };
  expect(
    decodeLaunchyFactory(legacy, [])?.fields.holder_quote_funded,
  ).toBeUndefined();
  expect(() =>
    decodeLaunchyFactory({ ...legacy, address: FACTORY }, []),
  ).toThrow();
  expect(decodeLaunchyFactory({ ...created, address: "0x1" }, [])).toBeNull();
});

const server = process.env.TEST_PG_CONNECTION_STRING;
describe.skipIf(!server)(
  "Launchy canonical PostgreSQL writer and consumer reads",
  () => {
    let admin: Sql, sql: Sql, dao: DAO;
    const name = `launchy_${process.pid}_${Date.now()}`;
    beforeAll(async () => {
      admin = postgres(server!, { max: 1, onnotice: () => {} });
      await admin.unsafe(`CREATE DATABASE ${name}`);
      const url = new URL(server!);
      url.pathname = `/${name}`;
      sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
      dao = DAO.create(url.toString(), LAUNCHY_CHAIN);
      await shift({ sql, path: resolve("migrations"), before: () => {} });
      await sql`INSERT INTO indexer_cursor (chain_id,order_key,last_updated) VALUES (${chain},0,now())`;
    }, 120000);
    afterAll(async () => {
      await dao?.end();
      await sql?.end();
      await admin?.unsafe(`DROP DATABASE IF EXISTS ${name}`);
      await admin?.end();
    });
    async function ingest(b: StarknetStreamBlock, replay = false) {
      await dao.begin(async (tx) => {
        if (!replay)
          await tx.insertBlock({
            number: Number(b.header.blockNumber),
            hash: BigInt(b.header.blockHash),
            time: new Date(b.header.timestamp),
            baseFeePerGas: null,
            numEvents: b.logs.length,
          });
        await processLaunchyBlock(tx, b, Number(b.header.blockNumber), rpc);
      });
    }
    test("overlap, separate transactions, unknown classes, canonical cascade and readiness", async () => {
      // Synthesized early creation and a later launch tx with exactly the canonical Core evidence.
      const early = {
        ...first,
        header: {
          ...first.header,
          blockNumber: first.header.blockNumber - 1n,
          blockHash: "0x111" as Hex,
        },
        logs: [{ ...created, transactionHash: "0x123" as Hex }],
      };
      const separated = {
        ...first,
        logs: first.logs.filter((e) => e !== created),
      };
      const curatedAddress = BigInt(
        otherMarkets[0].events.find(
          (e) => e.keys[0] === launchySelectors.created,
        )!.data[5],
      ).toString();
      const hiddenAddress = BigInt(
        otherMarkets[1].events.find(
          (e) => e.keys[0] === launchySelectors.created,
        )!.data[5],
      ).toString();
      await sql`INSERT INTO erc20_tokens (chain_id, token_address, token_symbol, token_name, token_decimals, visibility_priority, sort_order)
        VALUES (${chain}, ${curatedAddress}, 'CURATED', 'Curated', 18, 2, 0),
               (${chain}, ${hiddenAddress}, 'HIDDEN', 'Hidden', 18, -2, 0)`;
      const readTokenMetadata = () =>
        sql`SELECT * FROM erc20_tokens WHERE chain_id=${chain} ORDER BY token_address`;
      const originalMetadata = await readTokenMetadata();
      await ingest(early);
      await ingest(separated);
      expect(await readTokenMetadata()).toEqual(originalMetadata);
      await ingest(separated, true);
      const origin =
        await sql`SELECT * FROM starknet_launchy_origin_v1 WHERE chain_id=${chain} AND token_address=${token}`;
      expect(origin).toHaveLength(1);
      expect(origin[0].initial_supply).toBe("1000000000000000000000000000");
      expect(origin[0].creation_transaction_hash).toBe("291");
      const p =
        await sql`SELECT * FROM starknet_launchy_pools_v1 WHERE chain_id=${chain} AND token_address=${token}`;
      expect(p[0].ready).toBe(false);
      expect(p[0].token_is_token1).toBe(true);
      expect(BigInt(p[0].protection_expiry) - BigInt(p[0].launch_start)).toBe(
        900n,
      );
      await ingest({
        ...paid,
        logs: [
          {
            ...payout,
            address: "0x1",
            keys: [launchySelectors.payout],
            data: [],
          },
          ...paid.logs,
        ],
      });
      await ingest(paid, true);
      const ledger =
        await sql`SELECT kind, fields FROM starknet_launchy_events WHERE token=${token} AND kind IN ('claim','payout') ORDER BY event_id`;
      expect(ledger.map((r) => r.kind)).toEqual(["claim", "payout"]);
      expect(ledger[0].fields.holder_quote_funded).toBe(
        BigInt("0x642864e5e75d8f9").toString(),
      );
      expect(ledger[1].fields.holder).toBe(BigInt(payout.keys[1]).toString());
      expect(ledger[1].fields.amount).toBe(
        BigInt("0x3fceba15093186d").toString(),
      );
      await verifyCoverage();
      await dao.deleteOldBlockNumbers(Number(first.header.blockNumber));
      expect(await sql`SELECT * FROM starknet_launchy_origin_v1`).toHaveLength(
        0,
      );
      expect(
        await sql`SELECT * FROM starknet_launchy_events WHERE kind='created'`,
      ).toHaveLength(1);
      await dao.deleteOldBlockNumbers(Number(early.header.blockNumber));
      const change = {
        ...created,
        keys: [launchySelectors.template],
        data: ["0x999" as Hex],
        eventIndex: 0,
      };
      await ingest({ ...first, logs: [change, ...first.logs] });
      expect(await sql`SELECT * FROM starknet_launchy_pools_v1`).toHaveLength(
        0,
      );
      await ingest(paid);
      expect(
        await sql`SELECT * FROM starknet_launchy_events WHERE kind='payout'`,
      ).toHaveLength(0);
      await dao.deleteOldBlockNumbers(Number(first.header.blockNumber));
      await ingest(first);
      for (const r of otherMarkets) {
        await ingest(block(r));
        await ingest(block(r), true);
      }
      expect(await readTokenMetadata()).toEqual(originalMetadata);
      expect(await sql`SELECT * FROM starknet_launchy_origin_v1`).toHaveLength(
        4,
      );
      expect(await sql`SELECT * FROM starknet_launchy_pools_v1`).toHaveLength(
        2,
      );
      expect(
        (
          await sql`SELECT * FROM starknet_launchy_pools_v1 WHERE token_is_token1=false`
        )[0].position_id,
      ).toBe(BigInt("0x22f92d").toString());
    });
    test("incremental reads and point lookups use indexes at 20,000 launches", async () => {
      // A separate fixture chain keeps the query plans independent of the mainnet examples.
      await sql.begin(async (tx) => {
        await tx`INSERT INTO indexer_cursor(chain_id,order_key,last_updated) VALUES (1,1,now())`;
        await tx`INSERT INTO blocks(chain_id,block_number,block_hash,block_time,num_events) VALUES(1,1,1,now(),1)`;
        await tx`INSERT INTO starknet_launchy_events(chain_id,block_number,transaction_index,event_index,transaction_hash,emitter,factory,factory_class,kind,token,token_class,fields)
          SELECT 1,1,t,k,123,123,123,456,CASE k WHEN 1 THEN 'created' ELSE 'launched' END,t,7,
             CASE k WHEN 1 THEN '{}'::jsonb ELSE jsonb_build_object('pool_id',t::text,'core','10','route_model','1') END
          FROM generate_series(1,20000) t CROSS JOIN generate_series(1,2) k`;
        await tx`ANALYZE starknet_launchy_events`;
        for (const query of [
          "SELECT * FROM starknet_launchy_origin_v1 WHERE chain_id=1 AND token_address=19999",
          "SELECT * FROM starknet_launchy_pools_v1 WHERE chain_id=1 AND core_address=10 AND pool_id=19999",
          "SELECT event_id FROM starknet_launchy_events WHERE chain_id=1 AND event_id>compute_event_id(1,19997,2) ORDER BY event_id LIMIT 100",
        ]) {
          const plan = await tx.unsafe(`EXPLAIN (ANALYZE, COSTS OFF) ${query}`);
          const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
          expect(text).toMatch(
            /Index (Only )?Scan using starknet_launchy_events/,
          );
          expect(text).not.toContain("Seq Scan on starknet_launchy_events");
        }
      });
    });

    async function verifyCoverage() {
      const n = first.header.blockNumber.toString(),
        h = BigInt(first.header.blockHash).toString();
      const core = BigInt(CORE).toString(),
        guard = GUARD.toString();
      await sql`INSERT INTO starknet_launchy_coverage VALUES (${chain},${core},${LAUNCHY_START},${n},${n},${h})`;
      await sql`UPDATE indexer_cursor SET order_key=${n},unique_key=${h},head_block_number=${n},head_block_hash=${h} WHERE chain_id=${chain}`;
      await sql`INSERT INTO starknet_extension_call_points (chain_id,block_number,transaction_index,event_index,transaction_hash,emitter,pool_extension,call_points) VALUES (${chain},${n},0,0,1,${core},${guard},49)`;
      const ready = async () =>
        (
          await sql`SELECT ready FROM starknet_launchy_pools_v1 WHERE token_address=${token}`
        )[0]?.ready;
      expect(await ready()).toBe(true);
      const { blockNumber, blockHash } = paid.header;
      await dao.advanceLaunchyCoverage(
        { orderKey: BigInt(n), uniqueKey: first.header.blockHash },
        Number(blockNumber),
        BigInt(blockHash),
      );
      expect(await ready()).toBe(false);
      await sql`UPDATE indexer_cursor SET order_key=${blockNumber.toString()},unique_key=${BigInt(blockHash).toString()},head_block_number=${blockNumber.toString()},head_block_hash=${BigInt(blockHash).toString()} WHERE chain_id=${chain}`;
      expect(await ready()).toBe(true);
      await sql`INSERT INTO starknet_extension_call_points (chain_id,block_number,transaction_index,event_index,transaction_hash,emitter,pool_extension,call_points) VALUES (${chain},${blockNumber.toString()},0,0,2,${core},${guard},17)`;
      expect(await ready()).toBe(false);
      await sql`DELETE FROM blocks WHERE chain_id=${chain} AND block_number=${blockNumber.toString()}`;
      await sql`UPDATE indexer_cursor SET order_key=${n},unique_key=${h},head_block_number=${n},head_block_hash=${h} WHERE chain_id=${chain}`;
      expect(await ready()).toBe(true);
    }
  },
);
