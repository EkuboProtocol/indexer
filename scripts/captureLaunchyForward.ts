import { link, open, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createStarknetRpc } from "../src/starknet/eventStream";
import { captureLaunchyForward } from "../src/starknet/launchyForwardCapture";

async function saveCapture(output: string, contents: string) {
  const temporary = `${output}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    // Publish only a complete capture, without replacing another checkpoint.
    await link(temporary, output);
  } finally {
    await unlink(temporary);
  }
}

async function main() {
  const [from, fromHash, to, toHash, output] = Bun.argv.slice(2);
  const url = process.env.STARKNET_RPC_URL;
  if (
    !url ||
    !output ||
    !/^0x[0-9a-f]+$/i.test(fromHash ?? "") ||
    !/^0x[0-9a-f]+$/i.test(toHash ?? "")
  ) {
    throw new Error(
      "Expected FROM FROM_HASH TO TO_HASH OUTPUT and STARKNET_RPC_URL",
    );
  }
  const boundary = { number: Number(from), hash: fromHash };
  const capture = await captureLaunchyForward(
    createStarknetRpc(url),
    boundary,
    {
      number: Number(to),
      hash: toHash,
    },
  );
  const blocks = capture.blocks.map(({ header, logs }) => ({
    number: Number(header.blockNumber),
    hash: header.blockHash,
    time: header.timestamp.getTime() / 1000,
    logs,
  }));
  await saveCapture(
    output,
    JSON.stringify({ boundary, through: capture.through, blocks }) + "\n",
  );
  console.log(
    `Captured ${blocks.length} candidate blocks through ${capture.through.number}`,
  );
}

try {
  await main();
} catch {
  // RPC errors may include provider details. Do not print them here.
  console.error(
    "Launchy capture failed. Check the endpoint, boundaries and output path; do not advance the checkpoint.",
  );
  process.exitCode = 1;
}
