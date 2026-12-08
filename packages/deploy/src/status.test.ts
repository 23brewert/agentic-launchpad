import { describe, expect, it } from "vitest";
import { ClusterStatusReport } from "./status.js";

describe("ClusterStatusReport", () => {
  it("accepts the JSON the Go cluster agent sends", () => {
    // Shape copied from `cluster-agent --once --print`.
    const report = {
      cluster: "rke2-dev",
      agentVersion: "dev",
      observedAt: "2026-12-08T04:00:00Z",
      environments: [
        {
          namespace: "shop-dev",
          project: "shop",
          tier: "dev",
          phase: "ready",
          urls: { web: "https://web-shop-dev.apps.example.internal/" },
          services: [
            { name: "web", image: "ghcr.io/example/web@sha256:abc", desiredReplicas: 1, readyReplicas: 1, ready: true, failed: false },
          ],
          dependencies: [{ name: "db", kind: "postgres", ready: true, message: "Cluster in healthy state" }],
        },
      ],
    };
    expect(ClusterStatusReport.parse(report)).toEqual(report);
  });

  it("rejects an unknown phase", () => {
    const bad = { cluster: "c", agentVersion: "v", observedAt: "2026-12-08T04:00:00Z", environments: [{ namespace: "a", project: "a", tier: "dev", phase: "great", urls: {}, services: [], dependencies: [] }] };
    expect(ClusterStatusReport.safeParse(bad).success).toBe(false);
  });
});
