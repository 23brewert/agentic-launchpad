import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuditRepository } from "./audit-repository.js";
import type { Connection } from "./client.js";
import { createTestDatabase } from "./testing.js";

let conn: Connection;

beforeEach(async () => {
  conn = await createTestDatabase();
});

afterEach(async () => {
  await conn.close();
});

const actor = { type: "user" as const, id: "u1" };

describe("audit hash chain", () => {
  it("chains new events and verifies them", async () => {
    const audit = createAuditRepository(conn.db);
    for (let i = 0; i < 5; i++) await audit.record(actor, "test.event", "project", `p${i}`, { i });
    const rows = await audit.page({ limit: 100 });
    expect(rows.map((r) => r.chainSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(rows[1]!.prevHash).toBe(rows[0]!.hash);
    expect(await audit.verifyChain()).toMatchObject({ ok: true, checked: 5, problems: [] });
  });

  it("detects a removed row even when the append-only trigger is bypassed", async () => {
    const audit = createAuditRepository(conn.db);
    for (let i = 0; i < 4; i++) await audit.record(actor, "test.event", "project", `p${i}`);
    // Simulate an attacker with table-owner rights who disables the triggers.
    await conn.db.execute(sql`alter table audit_events disable trigger user`);
    await conn.db.execute(sql`delete from audit_events where chain_seq = 2`);
    await conn.db.execute(sql`update audit_events set actor = 'someone-else' where chain_seq = 4`);
    await conn.db.execute(sql`alter table audit_events enable trigger user`);
    const result = await audit.verifyChain();
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => [p.chainSeq, p.problem])).toEqual([
      [3, "gap"],
      [4, "hash_mismatch"],
    ]);
  });

  it("refuses truncate", async () => {
    await expect(conn.db.execute(sql`truncate audit_events`)).rejects.toThrow();
  });
});
