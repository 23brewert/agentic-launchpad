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

describe("issues explain how to fix them", () => {
  const head = "apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\n";
  const issues = (text: string) => {
    const result = parseSpec(head + text);
    if (result.ok) throw new Error("expected issues");
    return result.issues;
  };

  it("accepts the full-stack example with a worker and shared host", () => {
    const result = parseSpec(readFileSync(new URL("../examples/fullstack.launchpad.yaml", import.meta.url), "utf8"));
    expect(result.ok ? [] : result.issues).toEqual([]);
  });

  it("names the Launchpad field for fields borrowed from Compose or Kubernetes", () => {
    const found = issues("services:\n  - { name: web, image: x, ports: [8080], depends_on: [api], healthcheck: { path: /h } }\n");
    expect(found.find((i) => i.path === "services[0].ports[0]")?.fix).toMatch(/^use port: <number>/);
    expect(found.find((i) => i.path === "services[0].depends_on")?.fix).toMatch(/http:\/\/<name>/);
    expect(found.find((i) => i.path === "services[0].healthcheck")?.fix).toMatch(/^use healthCheck\. fields here: name, image, port/);
  });

  it("suggests close spellings and lists the allowed fields", () => {
    const found = issues("services:\n  - name: web\n    image: x\n    port: 80\n    ingress: { pth: /app }\n");
    expect(found[0]).toEqual({ path: "services[0].ingress.pth", message: 'unknown field "pth"', fix: "use path. fields here: path, host, stripPath" });
  });

  it("says which keys the platform sets instead of calling them unsupported", () => {
    const found = issues("tls: { clusterIssuer: x }\nservices:\n  - name: web\n    image: x\n    port: 8080\n    ingress: { path: /, tls: true, ingressClassName: nginx }\n");
    expect(found.find((i) => i.path === "tls")).toMatchObject({ message: '"tls" is set by the platform, not in launchpad.yaml', fix: expect.stringMatching(/HTTPS is set by the platform/) });
    expect(found.find((i) => i.path === "services[0].ingress.tls")?.fix).toMatch(/get_policy routing/);
    expect(found.find((i) => i.path === "services[0].ingress.ingressClassName")?.fix).toMatch(/cluster sets the ingress class/);
  });

  it("explains common type mistakes", () => {
    const found = issues("services:\n  - name: web\n    image: x\n    port: 80\n    ingress: true\n    env: [{ name: A, value: b }]\n");
    expect(found.find((i) => i.path === "services[0].ingress")?.fix).toMatch(/ingress: \{ path: \/ \}/);
    expect(found.find((i) => i.path === "services[0].env")?.fix).toMatch(/map, not a list/);
  });

  it("refuses two services on the same host and path", () => {
    const found = issues("services:\n  - { name: web, image: x, port: 80, ingress: { host: app } }\n  - { name: api, image: y, port: 80, ingress: { host: app } }\n");
    expect(found[0]?.message).toMatch(/both claim host "app" path \//);
  });

  it("needs a port for an ingress and keeps the platform's URL variables", () => {
    const found = issues("services:\n  - { name: worker, image: x, ingress: {}, env: { LAUNCHPAD_WORKER_URL: y, LAUNCHPAD_OTHER: z } }\n");
    expect(found.map((i) => i.path)).toEqual(["services[0].ingress", "services[0].env.LAUNCHPAD_WORKER_URL"]);
  });
});
