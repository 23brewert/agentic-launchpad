import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { type Connection, migrationsFolder } from "./client.js";
import * as schema from "./schema.js";

/** An in-process PostgreSQL (PGlite) with migrations applied, for tests. */
export async function createTestDatabase(): Promise<Connection> {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  return { db, close: () => client.close() };
}
