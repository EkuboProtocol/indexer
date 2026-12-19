import type { PGlite, Transaction } from "@electric-sql/pglite";
import { DAO } from "../../src/_shared/dao";

// Adapter over PGlite implementing postgres.js's tagged-template `sql`,
// `sql.typed`, `sql.end` and transactional `sql.begin` via `client.transaction`.
function toParam(value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

type Queryable = Pick<PGlite | Transaction, "query">;

function createQueryableSql(target: Queryable) {
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce(
      (acc, part, i) => acc + (i === 0 ? "" : `$${i}`) + part,
      "",
    );
    const result = await target.query(text, values.map(toParam));
    return Object.assign([...result.rows], {
      count: result.affectedRows ?? result.rows.length,
    });
  };
  sql.typed = (value: unknown) => value;
  return sql;
}

export function createPgliteDao(client: PGlite, chainId: bigint): DAO {
  const sql = Object.assign(createQueryableSql(client), {
    end: async () => {},
    begin: async <T>(cb: (txSql: unknown) => Promise<T> | T): Promise<T> =>
      client.transaction(async (tx) => cb(createQueryableSql(tx))),
  });
  return new (DAO as unknown as new (sql: unknown, chainId: bigint) => DAO)(
    sql,
    chainId,
  );
}
