import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PAGE_FILE, VALUES_FILE, parseValues, valuesPage } from "./helm-values.mjs";

const values = readFileSync(VALUES_FILE, "utf8");

test("docs/helm-values.md is generated from values.yaml", () => {
  assert.equal(readFileSync(PAGE_FILE, "utf8"), valuesPage(values), "run pnpm --filter @launchpad/docs values");
});

test("every value is explained, on itself or on the map it belongs to", () => {
  const parsed = parseValues(values);
  const byPath = new Map(parsed.map((v) => [v.path, v]));
  const bare = parsed.filter((v) => !v.map && !v.comment && !byPath.get(v.path.split(".").slice(0, -1).join("."))?.comment).map((v) => v.path);
  assert.deepEqual(bare, []);
  for (const path of ["tls.clusterIssuer", "tls.redirect", "secrets.channels.name", "gitops.fleetClientSecretName", "networkPolicy.egress"]) {
    assert.ok(byPath.has(path), path);
  }
});

test("parses maps, lists and inline values", () => {
  const parsed = parseValues("# Top comment\na: 1\n\nb:\n  # Inner\n  c: x\n  d:\n    - one\n    - two\n  e: { f: 1 }\n");
  assert.deepEqual(
    parsed.map((v) => [v.path, v.default, v.comment]),
    [
      ["a", "1", "Top comment"],
      ["b", "", ""],
      ["b.c", "x", "Inner"],
      ["b.d", "a list, see values.yaml", ""],
      ["b.e", "{ f: 1 }", ""],
    ],
  );
});
