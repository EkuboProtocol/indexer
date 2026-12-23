/**
 * Exhaustive 15-chain (+ Sepolia) Event Filter Completeness Parity Checker.
 *
 * Compares the exact event subscription filters constructed by TypeScript
 * (`createEvmProcessors()` -> `logStreamFilters()` and `createStarknetProcessors()`)
 * against `ekubo-indexer dump-filters <evm|starknet>` across EVERY production chain
 * in `.do/app.yaml` (`starknet-mainnet` + all 14 EVM mainnet chains + `sepolia`).
 *
 * Any difference in filter count, contract address, event topic/selector, `strict`
 * flag, or `discoveredBy` source fails closed immediately so zero events can ever
 * be silently dropped during or after cutover.
 */
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

interface ChainTarget {
  label: string;
  networkType: "evm" | "starknet";
  network: string;
}

const ALL_CHAINS: ChainTarget[] = [
  { label: "starknet-mainnet", networkType: "starknet", network: "mainnet" },
  { label: "eth-mainnet", networkType: "evm", network: "mainnet" },
  { label: "base-mainnet", networkType: "evm", network: "base-mainnet" },
  { label: "rhc-mainnet", networkType: "evm", network: "rhc-mainnet" },
  { label: "arb-mainnet", networkType: "evm", network: "arb-mainnet" },
  { label: "opt-mainnet", networkType: "evm", network: "opt-mainnet" },
  { label: "bsc-mainnet", networkType: "evm", network: "bsc-mainnet" },
  { label: "gnosis-mainnet", networkType: "evm", network: "gnosis-mainnet" },
  {
    label: "unichain-mainnet",
    networkType: "evm",
    network: "unichain-mainnet",
  },
  { label: "polygon-mainnet", networkType: "evm", network: "polygon-mainnet" },
  { label: "monad-mainnet", networkType: "evm", network: "monad" },
  {
    label: "worldchain-mainnet",
    networkType: "evm",
    network: "worldchain-mainnet",
  },
  { label: "megaeth-mainnet", networkType: "evm", network: "megaeth" },
  { label: "ink-mainnet", networkType: "evm", network: "ink-mainnet" },
  { label: "elysium-mainnet", networkType: "evm", network: "elysium-mainnet" },
  { label: "eth-sepolia", networkType: "evm", network: "sepolia" },
];

function canonHex(
  v: string | null | undefined,
  padBytes?: number,
): string | null {
  if (v === null || v === undefined) return null;
  const bi = BigInt(v);
  const raw = bi.toString(16).toLowerCase();
  if (padBytes !== undefined) {
    return `0x${raw.padStart(padBytes * 2, "0")}`;
  }
  return `0x${raw}`;
}

async function dumpTsFilters(target: ChainTarget): Promise<unknown[]> {
  const script =
    target.networkType === "evm"
      ? `
        import { loadConfig } from "./src/config";
        import { createEvmProcessors } from "./src/evm";
        import { logStreamFilters } from "./src/evm/logProcessorsShared";
        loadConfig("evm");
        const filters = logStreamFilters(createEvmProcessors());
        const out = filters.map((f) => ({
          id: f.id,
          address: f.discoveredBy ? null : f.address.toLowerCase(),
          strict: Boolean(f.strict),
          topics: f.topics.map((t) => (t === null ? null : t.toLowerCase())),
          discoveredBy: f.discoveredBy
            ? {
                address: f.discoveredBy.address.toLowerCase(),
                topic0: f.discoveredBy.topic0.toLowerCase(),
                topicIndex: f.discoveredBy.topicIndex,
              }
            : null,
        }));
        process.stdout.write(JSON.stringify(out));
      `
      : `
        import { loadConfig } from "./src/config";
        import { createStarknetProcessors } from "./src/starknet";
        loadConfig("starknet");
        const procs = createStarknetProcessors();
        const out = procs.map((p, ix) => ({
          id: ix + 1,
          fromAddress: p.filter.fromAddress ? "0x" + BigInt(p.filter.fromAddress).toString(16) : null,
          keys: (p.filter.keys ?? []).map((k) => "0x" + BigInt(k).toString(16)),
        }));
        process.stdout.write(JSON.stringify(out));
      `;

  const proc = Bun.spawn(["bun", "-e", script], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      NODE_ENV: "development",
      LOG_LEVEL: "silent",
      NETWORK: target.network,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(
      `TS filter dump failed for ${target.label} (exit ${code}):\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
  const lines = stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]) as unknown[];
}

async function dumpBloodFilters(
  bloodBin: string,
  target: ChainTarget,
): Promise<unknown[]> {
  const proc = Bun.spawn([bloodBin, "dump-filters", target.networkType], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      NODE_ENV: "development",
      NETWORK: target.network,
      INDEXER_BASE_DIR: ROOT,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(
      `Blood filter dump failed for ${target.label} (exit ${code}):\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
  }
  const raw = JSON.parse(stdout.trim()) as Record<string, unknown>[];
  if (target.networkType === "evm") {
    return raw.map((f) => {
      const db = f.discoveredBy as {
        address: string;
        topic0: string;
        topicIndex: number;
      } | null;
      return {
        id: f.id,
        address: db ? null : canonHex(f.address as string | null, 20),
        strict: Boolean(f.strict),
        topics: (f.topics as (string | null)[]).map((t) => canonHex(t, 32)),
        discoveredBy: db
          ? {
              address: canonHex(db.address, 20),
              topic0: canonHex(db.topic0, 32),
              topicIndex: db.topicIndex,
            }
          : null,
      };
    });
  }
  return raw.map((f) => ({
    id: f.id,
    fromAddress: canonHex(f.fromAddress as string | null),
    keys: (f.keys as string[]).map((k) => canonHex(k)),
  }));
}

async function main() {
  const bloodBin = process.argv[2] ?? resolve(ROOT, "blood/bin/ekubo-indexer");
  console.log(
    `Verifying 16-network event filter parity against ${bloodBin}...\n`,
  );

  let failures = 0;
  let totalFilters = 0;
  for (const target of ALL_CHAINS) {
    const [tsFilters, bloodFilters] = await Promise.all([
      dumpTsFilters(target),
      dumpBloodFilters(bloodBin, target),
    ]);
    const tsJson = JSON.stringify(tsFilters);
    const bloodJson = JSON.stringify(bloodFilters);
    if (tsJson === bloodJson) {
      totalFilters += tsFilters.length;
      console.log(
        `[PASS] ${target.label.padEnd(20)} (${target.networkType.padEnd(8)} NETWORK=${target.network.padEnd(18)}) -> ${tsFilters.length} filters 100% identical`,
      );
    } else {
      failures++;
      console.error(
        `[FAIL] ${target.label} (TS=${tsFilters.length} filters vs Blood=${bloodFilters.length} filters)`,
      );
      const maxLen = Math.max(tsFilters.length, bloodFilters.length);
      for (let i = 0; i < maxLen; i++) {
        const a = JSON.stringify(tsFilters[i]);
        const b = JSON.stringify(bloodFilters[i]);
        if (a !== b) {
          console.error(
            `  Filter #${i + 1}:\n    TS:    ${a}\n    Blood: ${b}`,
          );
        }
      }
    }
  }

  console.log(
    `\nSummary: ${ALL_CHAINS.length - failures}/${ALL_CHAINS.length} networks matched (${totalFilters} total event filters verified).`,
  );
  if (failures > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
