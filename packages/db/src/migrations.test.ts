import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Upgrade safety for database migrations (docs/upgrading.md#database-migrations).
 *
 * Migrations run when the new API starts, while pods of the previous version
 * may still be serving. Every migration must therefore keep working for the
 * previous minor release: add, never remove or reshape (expand, then contract
 * one release later). A migration that must break this rule says so with a
 * line `-- launchpad: breaking-migration-approved: <reason>` and an upgrade
 * note in docs/upgrading.md.
 */

const DIR = new URL("../drizzle/", import.meta.url);
const APPROVAL = /^-- launchpad: breaking-migration-approved: \S.+$/m;

const RULES: { pattern: RegExp; why: string }[] = [
  { pattern: /\bDROP\s+(TABLE|COLUMN|TYPE|SCHEMA|VIEW)\b/i, why: "drops something the previous release still reads" },
  { pattern: /\bRENAME\b/i, why: "renames something the previous release still uses" },
  { pattern: /\bALTER\s+COLUMN\s+"?[\w]+"?\s+(SET\s+DATA\s+)?TYPE\b/i, why: "changes a column type under the previous release" },
  { pattern: /\bSET\s+NOT\s+NULL\b/i, why: "makes the previous release's inserts fail" },
  { pattern: /\bADD\s+COLUMN\b(?![^;]*\bDEFAULT\b)[^;]*\bNOT\s+NULL\b/i, why: "adds a required column without a default" },
  // A trigger that blocks TRUNCATE ("BEFORE TRUNCATE") deletes nothing.
  { pattern: /(?<!\bBEFORE\s+)\b(TRUNCATE|DELETE\s+FROM)\b/i, why: "deletes data during an upgrade" },
];

const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();

describe("database migrations", () => {
  it("are numbered in journal order with increasing timestamps", () => {
    const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", DIR), "utf8")) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    expect(journal.entries.map((e) => `${e.tag}.sql`)).toEqual(files);
    for (let i = 1; i < journal.entries.length; i++) {
      expect(journal.entries[i]!.idx).toBeGreaterThan(journal.entries[i - 1]!.idx);
      expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
    }
  });

  it.each(files)("%s stays compatible with the previous release", (file) => {
    const sql = readFileSync(new URL(file, DIR), "utf8");
    if (APPROVAL.test(sql)) return;
    const code = sql.replace(/--.*$/gm, "");
    const problems = RULES.filter((r) => r.pattern.test(code)).map((r) => r.why);
    expect(problems, `${file}: ${problems.join("; ")}. Split it into expand and contract releases, or approve it (see docs/upgrading.md).`).toEqual([]);
  });
});
