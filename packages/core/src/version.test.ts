import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentCompatibility, compareReleaseVersions, LAUNCHPAD_VERSION, parseReleaseVersion, planAgentUpgrade } from "./version.js";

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

describe("agent upgrades from the Clusters page", () => {
  it("installs the control plane's version, never newer and never older", () => {
    expect(planAgentUpgrade("0.1.0", undefined, "0.2.0")).toEqual({ ok: true, version: "0.2.0" });
    expect(planAgentUpgrade("dev", undefined, "0.2.0")).toEqual({ ok: true, version: "0.2.0" });
    expect(planAgentUpgrade("0.1.0", "v0.1.5", "0.2.0")).toEqual({ ok: true, version: "0.1.5" });
    expect(planAgentUpgrade("0.1.0", "0.3.0", "0.2.0")).toMatchObject({ ok: false, reason: "ahead_of_control_plane" });
    expect(planAgentUpgrade("0.2.0", undefined, "0.2.0")).toMatchObject({ ok: false, reason: "not_newer" });
    expect(planAgentUpgrade("0.2.1", undefined, "0.2.0")).toMatchObject({ ok: false, reason: "not_newer" });
    expect(planAgentUpgrade("0.1.0", "main", "0.2.0")).toMatchObject({ ok: false, reason: "not_a_release" });
    expect(planAgentUpgrade("0.2.0-rc.1", undefined, "0.2.0")).toEqual({ ok: true, version: "0.2.0" });
  });

  it("orders release versions", () => {
    expect(compareReleaseVersions("0.1.0", "0.2.0")).toBe(-1);
    expect(compareReleaseVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareReleaseVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareReleaseVersions("dev", "1.0.0")).toBeUndefined();
  });
});
