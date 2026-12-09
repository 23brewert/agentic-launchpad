import { describe, expect, it } from "vitest";
import { specWarnings } from "./advice.js";
import { BUILTIN_CATALOG_IMAGES, catalogImageIssues } from "./catalog.js";
import { parseSpec } from "./spec.js";

function warnings(text: string) {
  const result = parseSpec("apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\n" + text);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return specWarnings(result.spec);
}

describe("specWarnings", () => {
  it("warns when nothing is exposed", () => {
    expect(warnings("services:\n  - { name: api, image: x, port: 80 }\n").map((w) => w.rule)).toEqual(["config.exposed"]);
  });

  it("catches the usual service-to-service URL mistakes", () => {
    const found = warnings(`services:
  - name: web
    image: x
    port: 8080
    ingress: {}
    env:
      A: http://localhost:9000
      B: http://api:9000/v1
      C: http://backend
      D: http://api
      E: https://partner.example.com
  - { name: api, image: y, port: 9000 }
`);
    expect(found.map((w) => w.path)).toEqual(["services[0].env.A", "services[0].env.B", "services[0].env.C"]);
    expect(found[1]!.fix).toMatch(/http:\/\/api .*LAUNCHPAD_API_URL/);
    expect(found[2]!.fix).toMatch(/Use one of: web, api/);
  });

  it("warns when a sub-path service does not share a host with the service on /", () => {
    const found = warnings(`services:
  - { name: frontend, image: x, port: 8080, ingress: { path: / } }
  - { name: backend, image: y, port: 9000, ingress: { path: /api } }
`).filter((w) => w.rule === "config.ingress_host");
    expect(found).toHaveLength(1);
    expect(found[0]!.path).toBe("services[1].ingress");
    expect(found[0]!.message).toContain("host defaults to the service name");
    expect(found[0]!.fix).toContain("host: frontend");
    const shared = warnings(`services:
  - { name: frontend, image: x, port: 8080, ingress: { path: /, host: app } }
  - { name: backend, image: y, port: 9000, ingress: { path: /api, host: app } }
`);
    expect(shared.map((w) => w.rule)).not.toContain("config.ingress_host");
  });

  it("accepts a build context for a service", () => {
    expect(() => warnings("services:\n  - { name: api, image: x, port: 80, ingress: {}, build: { context: api, dockerfile: api/Dockerfile } }\n")).not.toThrow();
  });
});

describe("catalogImageIssues", () => {
  const spec = (deps: string) => {
    const result = parseSpec(`apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\nservices:\n  - { name: api, image: x, port: 80, ingress: {} }\ndependencies:\n${deps}`);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    return result.spec;
  };

  it("finds a Redis dependency with no image before anything is built", () => {
    const issues = catalogImageIssues(spec("  - { name: cache, kind: redis }\n"), {});
    expect(issues.map((i) => i.severity)).toEqual(["error", "warning"]);
    expect(issues[0]!.message).toContain("Admin > Images and mirrors > Catalog service images");
  });

  it("accepts the built-in images", () => {
    expect(catalogImageIssues(spec("  - { name: cache, kind: redis }\n  - { name: db, kind: postgres, version: \"18\" }\n"), BUILTIN_CATALOG_IMAGES as never)).toEqual([]);
  });
});
