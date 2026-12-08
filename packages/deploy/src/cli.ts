#!/usr/bin/env node
/**
 * Renders a launchpad.yaml into Kubernetes manifests or a Fleet bundle.
 *
 *   launchpad-render --spec launchpad.yaml --project shop --tier dev \
 *     --base-domain apps.example.internal --image web=ghcr.io/acme/web@sha256:... \
 *     [--catalog-image redis=quay.io/opstree/redis:v8.2] [--fleet-out dir --cluster c --repo url]
 *
 * Without --fleet-out it prints the manifests to stdout.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { EnvironmentTier } from "@launchpad/core";
import { RenderError, type RenderContext } from "./context.js";
import { renderFleet } from "./fleet.js";
import { renderEnvironment, toYaml } from "./render.js";
import { parseSpec, type CatalogKind } from "./spec.js";

function pairs(values: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values ?? []) {
    const at = v.indexOf("=");
    if (at < 1) throw new RenderError(`expected name=value, got "${v}"`);
    out[v.slice(0, at)] = v.slice(at + 1);
  }
  return out;
}

function main(): number {
  const { values } = parseArgs({
    options: {
      spec: { type: "string", default: "launchpad.yaml" },
      project: { type: "string" },
      tier: { type: "string", default: "dev" },
      "base-domain": { type: "string", default: "apps.example.internal" },
      "ingress-class": { type: "string" },
      image: { type: "string", multiple: true },
      "catalog-image": { type: "string", multiple: true },
      "fleet-out": { type: "string" },
      cluster: { type: "string" },
      repo: { type: "string" },
    },
  });
  const parsed = parseSpec(readFileSync(values.spec!, "utf8"));
  if (!parsed.ok) {
    for (const issue of parsed.issues) console.error(`${values.spec}: ${issue.path}: ${issue.message}`);
    return 1;
  }
  const catalogImages: RenderContext["catalogImages"] = {};
  for (const [kind, image] of Object.entries(pairs(values["catalog-image"]))) {
    catalogImages[kind as CatalogKind] = { default: image };
  }
  const ctx: RenderContext = {
    project: values.project ?? parsed.spec.metadata.name,
    tier: EnvironmentTier.parse(values.tier),
    images: pairs(values.image),
    baseDomain: values["base-domain"]!,
    ...(values["ingress-class"] ? { ingressClassName: values["ingress-class"] } : {}),
    catalogImages,
  };
  const rendered = renderEnvironment(parsed.spec, ctx);
  if (!values["fleet-out"]) {
    process.stdout.write(toYaml(rendered.objects));
    return 0;
  }
  if (!values.cluster || !values.repo) throw new RenderError("--fleet-out needs --cluster and --repo");
  const fleet = renderFleet(rendered, ctx, { clusterName: values.cluster, repo: values.repo });
  for (const [path, content] of Object.entries(fleet.files)) {
    const full = join(values["fleet-out"], path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    console.log(full);
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  if (err instanceof RenderError) {
    console.error(`launchpad-render: ${err.message}`);
    process.exitCode = 1;
  } else {
    throw err;
  }
}
