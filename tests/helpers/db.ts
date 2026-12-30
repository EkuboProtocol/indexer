import path from "node:path";
import { promises as fs } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "migrations");

function parseMigrationNumber(name: string) {
  const match = name.match(/^(\d+)/);
  return match ? Number(match[1]) : null;
}

function normalizeSelection(name: string) {
  if (!name) return name;
  let normalized = name.replace(/^migrations\//, "");
  normalized = normalized.replace(/\/index\.(sql|js)$/, "");
  const match = normalized.match(/^(\d+)(_.+)?$/);
  if (!match) {
    return normalized;
  }
  const [, numericPart, rest = ""] = match;
  const padded = numericPart.padStart(5, "0");
  return `${padded}${rest}`;
}

async function loadMigrationDirs(select?: string[]) {
  const entries = await fs.readdir(MIGRATIONS_DIR, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  if (!select || select.length === 0) {
    return directories;
  }

  const normalizedSelect = select.map((name) => ({
    original: name,
    normalized: normalizeSelection(name),
  }));

  const lookup = new Map(
    normalizedSelect.map((item) => [item.normalized, item.original]),
  );

  const picked: string[] = [];
  for (const dir of directories) {
    if (lookup.has(dir)) {
      picked.push(dir);
      lookup.delete(dir);
    }
  }

  if (lookup.size > 0) {
    const missing = Array.from(lookup.values()).join(", ");
    throw new Error(`Missing migration directories: ${missing}`);
  }

  return picked;
}

export async function runMigrationsThrough(
  client: PGlite,
  endMigrationNumber: number,
) {
  const entries = await fs.readdir(MIGRATIONS_DIR, { withFileTypes: true });
  const migrations = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .filter((name) => {
      const migrationNumber = parseMigrationNumber(name);
      return migrationNumber !== null && migrationNumber <= endMigrationNumber;
    });

  await runMigrations(client, { files: migrations });
}

export async function runMigrations(
  client: PGlite,
  options: { files?: string[] } = {},
) {
  const { files } = options;
  const selections = files ? [...files] : undefined;

  const hasBlocks =
    selections?.some(
      (name) => normalizeSelection(name) === "00001_chain_tables",
    ) ?? false;
  if (
    selections &&
    hasBlocks &&
    !selections.includes("00087_blocks_num_events")
  ) {
    selections.push("00087_blocks_num_events");
  }

  const migrations = await loadMigrationDirs(selections);

  for (const file of migrations) {
    const sql = await fs.readFile(
      path.join(MIGRATIONS_DIR, file, "index.sql"),
      "utf8",
    );
    await client.exec(sql);
  }
}

export function createMigrationDatabase(dataDir = "memory://temp") {
  return new PGlite(dataDir, { extensions: { pg_trgm } });
}

// Build one clean template per test process. Only the migrations are shared.
// Each test gets its own database, including its own catalog and sequences.
let migrated: Promise<Blob> | undefined;

async function migrationTemplate() {
  const client = createMigrationDatabase();
  try {
    await runMigrations(client);
    return await client.dumpDataDir("none");
  } finally {
    await client.close();
  }
}

export async function createClient(options: { files?: string[] } = {}) {
  if (!options.files) {
    migrated ??= migrationTemplate();
    return PGlite.create({
      extensions: { pg_trgm },
      loadDataDir: await migrated,
    });
  }

  // Tests that start at an earlier schema still run the requested migrations
  // on an empty database.
  const client = createMigrationDatabase();
  try {
    await runMigrations(client, options);
  } catch (e) {
    console.error("Failed to run migrations", e);
    throw e;
  }
  return client;
}

export async function ensureIndexerCursor(client: PGlite, chainId: number) {
  const now = new Date();
  try {
    await client.query(
      `INSERT INTO indexer_cursor (chain_id, order_key, unique_key, last_updated, fork_counter)
       VALUES ($1, 0, NULL, $2, 0)
       ON CONFLICT (chain_id) DO NOTHING`,
      [chainId, now],
    );
  } catch (error: any) {
    if (error?.code !== "42703") {
      throw error;
    }
    await client.query(
      `INSERT INTO indexer_cursor (chain_id, order_key, unique_key, last_updated)
       VALUES ($1, 0, NULL, $2)
       ON CONFLICT (chain_id) DO NOTHING`,
      [chainId, now],
    );
  }
}
