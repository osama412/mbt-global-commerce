import type { ConnectionOptions } from "node:tls";
import pg from "pg";

/**
 * Minimal database interface shared by node-postgres (production) and PGlite
 * (local development and tests). Every query is parameterised: callers never
 * interpolate values into SQL.
 */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Tx extends Queryable {
  /** Multi-statement script inside the transaction (migrations only). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  readonly kind: "postgres" | "pglite";
  /** Run a multi-statement script (migrations only; no parameters). */
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// BIGINT (int8) and NUMERIC come back as strings from node-postgres; money values
// are integer cents far below 2^53, so parse them as numbers.
const types = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (oid === 20 || oid === 1700) return (v: string) => Number(v);
    return pg.types.getTypeParser(oid, format as "text");
  },
};

export function postgresDb(connectionString: string, opts: { max?: number; ssl?: boolean | ConnectionOptions } = {}): Db {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    types: types as never,
    ...(opts.ssl === true ? { ssl: { rejectUnauthorized: true } } : typeof opts.ssl === "object" ? { ssl: opts.ssl } : {}),
    statement_timeout: 15_000,
    idleTimeoutMillis: 30_000,
  });
  return {
    kind: "postgres",
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn({
          query: async <R>(s: string, p: unknown[] = []) => (await client.query(s, p)).rows as R[],
          exec: async (s: string) => { await client.query(s); },
        });
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * PGlite: real Postgres compiled to WASM, in-process. Used for tests (in memory)
 * and local development (file-backed under .data/). Never for production.
 */
export async function pgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const { citext } = await import("@electric-sql/pglite/contrib/citext");
  const db = await PGlite.create({ ...(dataDir ? { dataDir } : {}), extensions: { citext } });
  return {
    kind: "pglite",
    async query<T>(sql: string, params: unknown[] = []) {
      return (await db.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await db.exec(sql);
    },
    async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      return db.transaction(async (tx) => fn({
        query: async <R>(s: string, p: unknown[] = []) => (await tx.query(s, p)).rows as R[],
        exec: async (s: string) => { await tx.exec(s); },
      }));
    },
    close: () => db.close(),
  };
}

export interface DbConfig {
  databaseUrl?: string | undefined;
  nodeEnv?: string | undefined;
  pgliteDir?: string | undefined;
  ssl?: boolean;
}

/** DATABASE_URL selects PostgreSQL. Without it, development falls back to a local PGlite directory. */
export async function dbFromEnv(cfg: DbConfig): Promise<Db> {
  if (cfg.databaseUrl) return postgresDb(cfg.databaseUrl, { ssl: cfg.ssl ?? false });
  if (cfg.nodeEnv === "production") throw new Error("DATABASE_URL is required in production");
  return pgliteDb(cfg.pgliteDir ?? ".data/pglite");
}
