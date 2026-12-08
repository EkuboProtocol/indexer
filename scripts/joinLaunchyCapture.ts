import { DAO } from "../src/_shared/dao";
import { postgresTls } from "../src/_shared/pgTls";
import { LAUNCHY_CHAIN } from "../src/starknet/launchyDeployments";
import { readLaunchyStartupPlan } from "../src/starknet/launchyStartup";

function target() {
  const url = process.env.PG_CONNECTION_STRING;
  if (!url) throw new Error("Missing PG_CONNECTION_STRING");
  const host = new URL(url).hostname;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(host) && !postgresTls())
    throw new Error("A remote join requires a trusted database CA");
  return url;
}

async function main() {
  const [path, sha, mode = "join"] = Bun.argv.slice(2);
  if (mode !== "join" && mode !== "stage")
    throw new Error("Expected stage or join");
  if (!path || !/^[a-f0-9]{64}$/.test(sha ?? ""))
    throw new Error("Expected plan and file SHA-256");
  const url = target();
  const plan = await readLaunchyStartupPlan(path, sha);
  const dao = DAO.create(url, LAUNCHY_CHAIN);
  try {
    if (mode === "stage") {
      for (const batch of plan.batches) {
        if (batch.number > plan.cutoff.number)
          throw new Error("Batch beyond the verified cutoff");
        await dao.stageLaunchyBatch(batch, plan.fork);
        await Bun.sleep(25);
      }
      console.log(
        `Staged ${plan.batches.length} batches without publishing readiness.`,
      );
      return;
    }
    await dao.joinLaunchyCapture(plan);
    console.log(
      `Launchy history reconciled through ${plan.cutoff.number}; verify live coverage before enabling readers.`,
    );
  } finally {
    await dao.end();
  }
}

try {
  await main();
} catch {
  console.error(
    "Launchy join declined. Check the target, pinned artifact, staged rows, and live capture before retrying.",
  );
  process.exitCode = 1;
}
