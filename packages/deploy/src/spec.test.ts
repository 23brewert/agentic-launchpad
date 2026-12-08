import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { forTier, parseSpec } from "./spec.js";

const example = readFileSync(new URL("../examples/shop.launchpad.yaml", import.meta.url), "utf8");

describe("parseSpec", () => {
  it("accepts the example and fills defaults", () => {
    const result = parseSpec(example);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const web = result.spec.services[0]!;
    expect(web.resources).toEqual({ cpu: "250m", memory: "256Mi" });
    expect(web.healthCheck?.path).toBe("/healthz");
    expect(result.spec.dependencies.map((d) => d.kind)).toEqual(["postgres", "redis", "bucket"]);
  });

  it("returns readable issues with paths an agent can fix", () => {
    const result = parseSpec(`
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: Shop }
services:
  - name: web
    image: ghcr.io/example/web
    port: 70000
    uses: [db]
  - name: web
    image: ghcr.io/example/web2
    port: 80
dependencies:
  - name: b
    kind: bucket
`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const paths = result.issues.map((i) => i.path);
    expect(paths).toContain("metadata.name");
    expect(paths).toContain("services[0].port");
    expect(paths).toContain("services[1].name");
    expect(paths).toContain("services[0].uses[0]");
    expect(paths).toContain("dependencies[0].name");
    expect(result.issues.find((i) => i.path === "services[0].uses[0]")?.message).toMatch(/not declared/);
  });

  it("rejects unknown fields so typos do not pass silently", () => {
    const result = parseSpec(`
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - { name: web, image: x, port: 80, replica: 2 }
`);
    expect(result.ok).toBe(false);
  });

  it("reports YAML syntax errors as issues", () => {
    const result = parseSpec("services: [");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]!.message).toMatch(/not valid YAML/);
  });
});

describe("forTier", () => {
  it("resolves scalar and per-tier values", () => {
    expect(forTier(3, "prod", 1)).toBe(3);
    expect(forTier({ prod: 3 }, "prod", 1)).toBe(3);
    expect(forTier({ prod: 3 }, "dev", 1)).toBe(1);
    expect(forTier(undefined, "dev", 1)).toBe(1);
  });
});
