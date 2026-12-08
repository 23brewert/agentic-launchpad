/* eslint-disable @typescript-eslint/no-explicit-any -- tests read deep into untyped Kubernetes objects */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { renderFleet } from "./fleet.js";
import { CNPG_HIBERNATION, hibernateFiles, hibernateObjects } from "./hibernate.js";
import { renderEnvironment } from "./render.js";
import { parseSpec } from "./spec.js";

const DIGEST = "sha256:" + "a".repeat(64);
const parsed = parseSpec(readFileSync(new URL("../examples/shop.launchpad.yaml", import.meta.url), "utf8"));
if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
const ctx = {
  project: "shop",
  tier: "dev" as const,
  images: { web: `ghcr.io/example/shop-web@${DIGEST}`, api: `ghcr.io/example/shop-api@${DIGEST}` },
  baseDomain: "apps.example.internal",
  catalogImages: { redis: { default: "registry.example.com/redis:8" }, "redis-sentinel": { default: "registry.example.com/redis-sentinel:8" } },
};
const rendered = renderEnvironment(parsed.spec, ctx);

describe("hibernate", () => {
  const objects = hibernateObjects(rendered.objects) as any[];

  it("scales every Deployment to zero and stops exposing the apps", () => {
    const deployments = objects.filter((o) => o.kind === "Deployment");
    expect(deployments.length).toBeGreaterThan(0);
    for (const d of deployments) expect(d.spec.replicas).toBe(0);
    expect(objects.some((o) => o.kind === "Ingress")).toBe(false);
  });

  it("hibernates PostgreSQL and keeps every data service and secret list", () => {
    const pg = objects.filter((o) => o.kind === "Cluster");
    expect(pg.length).toBeGreaterThan(0);
    for (const c of pg) expect(c.metadata.annotations[CNPG_HIBERNATION]).toBe("on");
    for (const kind of ["Tenant", "ConfigMap", "Namespace", "NetworkPolicy"]) {
      expect(objects.filter((o) => o.kind === kind).length, kind).toBe(rendered.objects.filter((o) => o.kind === kind).length);
    }
  });

  it("does not change the original objects", () => {
    expect(rendered.objects.some((o) => o.kind === "Ingress")).toBe(true);
    expect((rendered.objects.find((o) => o.kind === "Deployment") as any).spec.replicas).not.toBe(0);
  });

  it("rewrites only manifests.yaml in a Fleet bundle", () => {
    const fleet = renderFleet(rendered, ctx, { clusterName: "rke2-dev", repo: "https://git.example.com/platform/deployments.git" });
    const files = hibernateFiles(fleet.files);
    expect(files["projects/shop/dev/fleet.yaml"]).toBe(fleet.files["projects/shop/dev/fleet.yaml"]);
    expect(files["fleet/gitrepos/shop-dev.yaml"]).toBe(fleet.files["fleet/gitrepos/shop-dev.yaml"]);
    const docs = parseAllDocuments(files["projects/shop/dev/manifests.yaml"]!).map((d) => d.toJS() as any);
    expect(docs.filter((d) => d.kind === "Deployment").every((d) => d.spec.replicas === 0)).toBe(true);
    expect(docs.length).toBe(objects.length);
  });
});
