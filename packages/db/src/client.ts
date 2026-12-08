import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema.js";

export type Schema = typeof schema;
export type Database = PgDatabase<PgQueryResultHKT, Schema>;

export const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

export interface Connection {
  db: Database;
  close(): Promise<void>;
}

// Any fixed 64-bit key works; it only has to be the same for every process.
const MIGRATION_LOCK = "7286400196251135305";

/**
 * Connects to PostgreSQL and applies pending migrations. API replicas and gate
 * workers often start together, so migrations run under an advisory lock: one
 * process migrates, the others wait and then find nothing left to apply.
 */
export async function connect(databaseUrl: string): Promise<Connection> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  const db = drizzle(pool, { schema });
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await migrate(db, { migrationsFolder });
  } finally {
    await lock.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => undefined);
    lock.release();
  }
  return { db, close: () => pool.end() };
}
