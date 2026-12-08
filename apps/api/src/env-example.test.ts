import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "node_modules" || name === "dist" ? [] : sourceFiles(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe(".env.example", () => {
  it("lists every environment variable the code reads", () => {
    const dirs = ["apps", "packages"].flatMap((top) =>
      readdirSync(path.join(root, top)).map((name) => path.join(root, top, name, "src")),
    );
    const used = new Set<string>();
    for (const file of dirs.filter((d) => statSync(d, { throwIfNoEntry: false })?.isDirectory()).flatMap(sourceFiles)) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)) used.add(match[1]!);
      for (const match of text.matchAll(/required\("([A-Z][A-Z0-9_]+)"\)/g)) used.add(match[1]!);
    }
    const listed = new Set(
      [...readFileSync(path.join(root, ".env.example"), "utf8").matchAll(/^#? ?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]!),
    );
    const missing = [...used].filter((name) => !listed.has(name)).sort();
    expect(missing).toEqual([]);
  });
});
