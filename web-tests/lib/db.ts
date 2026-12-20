import pg from "pg";

export type Query = (sql: string, params?: unknown[]) => Promise<any[]>;
export type Db = {
  query: Query;
  /** Runs `fn` in one transaction, one writer at a time, so two agents cannot overwrite each other. */
  tx: <T>(fn: (q: Query) => Promise<T>) => Promise<T>;
};

export const SCHEMA = [
  `create table if not exists doc (key text primary key, value jsonb not null)`,
  `create table if not exists memory (
     id serial primary key, text text not null, topic text not null default '', source text not null default 'agent',
     status text not null default 'unconfirmed', replaces int, created timestamptz not null default now())`,
  `create table if not exists history (
     id serial primary key, at timestamptz not null default now(), op text not null, target text not null, before jsonb)`,
  `create table if not exists vec (hash text primary key, v jsonb not null)`,
  `alter table history add column if not exists what text`,
];

let cached: Db | undefined;

export function db(): Db {
  if (cached) return cached;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  return (cached = {
    query: async (sql, params) => (await pool.query(sql, params)).rows,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(1)");
        const out = await fn(async (sql, params) => (await client.query(sql, params)).rows);
        await client.query("commit");
        return out;
      } catch (e) {
        await client.query("rollback");
        throw e;
      } finally {
        client.release();
      }
    },
  });
}
