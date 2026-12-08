import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BaseImageRule } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { checkCompliance } from "./check.js";

// Launchpad's own images follow the rules it applies to the apps it hosts.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

// The bases Launchpad's own images are built on, as an org would allow them.
const RULES: BaseImageRule[] = [
  { id: "node-26", repository: "docker.io/library/node", tags: ["26-alpine*"], digests: [], mirrors: [], tiers: [] },
  { id: "nginx-unprivileged", repository: "docker.io/nginxinc/nginx-unprivileged", tags: ["1.*-alpine*"], digests: [], mirrors: [], tiers: [] },
  { id: "distroless", repository: "gcr.io/distroless/*", tags: [], digests: [], mirrors: [], tiers: [] },
];

const IMAGES = [
  { dockerfile: "apps/api/Dockerfile", dockerignore: ".dockerignore" },
  { dockerfile: "apps/api/worker.Dockerfile", dockerignore: ".dockerignore" },
  { dockerfile: "apps/mcp-server/Dockerfile", dockerignore: ".dockerignore" },
  { dockerfile: "apps/web/Dockerfile", dockerignore: ".dockerignore" },
  { dockerfile: "agents/cluster-agent/Dockerfile", dockerignore: "agents/cluster-agent/.dockerignore" },
];

describe("Launchpad's own Dockerfiles", () => {
  it.each(IMAGES)("$dockerfile passes the container rules", ({ dockerfile, dockerignore }) => {
    const report = checkCompliance({
      files: { [dockerfile]: read(dockerfile), [dockerignore]: read(dockerignore) },
      baseImageRules: RULES,
    });
    // launchpad.yaml rules are for hosted apps; Launchpad ships with a Helm chart instead.
    const findings = report.findings.filter((f) => !f.rule.startsWith("config."));
    expect(findings).toEqual([]);
    expect(report.baseImages).toHaveLength(1);
    expect(report.baseImages[0]!.allowedTiers).toEqual(["dev", "test", "stage", "prod"]);
  });
});
