import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentCompatibility, LAUNCHPAD_VERSION, parseReleaseVersion } from "./version.js";

describe("LAUNCHPAD_VERSION", () => {
  it("matches the root package.json and the chart", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string };
    const chart = readFileSync(new URL("../../../deploy/helm/launchpad/Chart.yaml", import.meta.url), "utf8");
    expect(LAUNCHPAD_VERSION).toBe(pkg.version);
    expect(chart).toMatch(new RegExp(`^appVersion: "?${LAUNCHPAD_VERSION.replace(/\./g, "\\.")}"?$`, "m"));
    const agent = readFileSync(new URL("../../../deploy/cluster-agent/agent.yaml", import.meta.url), "utf8");
    expect(agent).toContain(`/cluster-agent:${LAUNCHPAD_VERSION}\n`);
  });
});

describe("agentCompatibility", () => {
  it("parses release versions only", () => {
    expect(parseReleaseVersion("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseReleaseVersion("1.2.3-rc.1")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseReleaseVersion("dev")).toBeUndefined();
    expect(parseReleaseVersion("main-0123456789ab")).toBeUndefined();
  });
  it("allows agents one minor behind and never ahead", () => {
    expect(agentCompatibility("1.4.0", "1.4.2")).toBe("supported");
    expect(agentCompatibility("v1.3.9", "1.4.0")).toBe("supported");
    expect(agentCompatibility("1.2.5", "1.4.0")).toBe("outdated");
    expect(agentCompatibility("0.9.0", "1.0.0")).toBe("outdated");
    expect(agentCompatibility("1.5.0-rc.1", "1.4.0")).toBe("ahead");
    expect(agentCompatibility("2.0.0", "1.9.0")).toBe("ahead");
  });
  it("does not judge development builds", () => {
    expect(agentCompatibility("dev", "1.4.0")).toBe("unknown");
    expect(agentCompatibility(null, "1.4.0")).toBe("unknown");
    expect(agentCompatibility("1.4.0", "dev")).toBe("unknown");
  });
});
