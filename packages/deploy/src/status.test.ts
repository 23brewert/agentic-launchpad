import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ClusterStatusReport } from "./status.js";

// Written by the Go agent's TestReportJSONFixture, so both sides share one shape.
const agentFixture = new URL("../../../agents/cluster-agent/internal/status/testdata/report.json", import.meta.url);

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

  it("accepts the Go agent's report with traffic and runtime findings", () => {
    const report = JSON.parse(readFileSync(agentFixture, "utf8"));
    const parsed = ClusterStatusReport.parse(report);
    expect(parsed).toEqual(report);
    const env = parsed.environments[0]!;
    expect(env.traffic?.requests24h).toBe(1234);
    expect(env.runtime?.findings?.high).toBe(2);
    expect(env.runtime?.policyDrops?.egress).toBe(3);
    expect(env.services[0]?.runningSince).toBe("2026-12-06T10:00:00Z");
    expect(parsed.capacity?.pools[0]?.largestNode.cpu).toBe(7800);
    expect(parsed.capacity?.storageClasses[0]?.backendSource).toBe("longhorn");
    expect(parsed.components?.distribution).toBe("rke2");
    expect(env.secrets?.map((x) => `${x.name}:${x.ready}`)).toEqual(["db-credentials:true", "stripe:false"]);
    expect(env.connections?.items.map((c) => `${c.from.name}->${c.to.name}:${c.port}`)).toEqual(["traefik->web:8080", "web->api.payments.example:443"]);
  });

  it("rejects an unknown finding severity", () => {
    const report = JSON.parse(readFileSync(agentFixture, "utf8"));
    report.environments[0].runtime.findings.rules[0].severity = "urgent";
    expect(ClusterStatusReport.safeParse(report).success).toBe(false);
  });

  it("rejects an unknown phase", () => {
    const bad = { cluster: "c", agentVersion: "v", observedAt: "2026-12-08T04:00:00Z", environments: [{ namespace: "a", project: "a", tier: "dev", phase: "great", urls: {}, services: [], dependencies: [] }] };
    expect(ClusterStatusReport.safeParse(bad).success).toBe(false);
  });
});
