import { describe, expect, it } from "vitest";
import { CreateRegistryMirrorInput, DEFAULT_UPGRADE_POLICY, UpgradePolicy } from "./settings.js";

describe("upgrade policy", () => {
  it("accepts the default", () => {
    expect(UpgradePolicy.parse(DEFAULT_UPGRADE_POLICY)).toEqual(DEFAULT_UPGRADE_POLICY);
  });

  it("refuses auto-merge without CI and a window that ends before it starts", () => {
    const noCi = { ...DEFAULT_UPGRADE_POLICY, requiredChecks: { ci: false, gates: true, imageScan: true } };
    expect(UpgradePolicy.safeParse(noCi).success).toBe(false);
    expect(UpgradePolicy.safeParse({ ...noCi, autoMerge: "off" }).success).toBe(true);
    const window = { ...DEFAULT_UPGRADE_POLICY.schedule, startHour: 18, endHour: 6 };
    expect(UpgradePolicy.safeParse({ ...DEFAULT_UPGRADE_POLICY, schedule: window }).success).toBe(false);
  });
});

describe("registry mirror", () => {
  it("takes a host with a path and refuses a URL with a scheme", () => {
    const base = { name: "Docker Hub", kind: "artifactory", upstream: "docker.io" } as const;
    expect(CreateRegistryMirrorInput.safeParse({ ...base, endpoint: "registry.example.com/dockerhub" }).success).toBe(true);
    expect(CreateRegistryMirrorInput.safeParse({ ...base, endpoint: "https://registry.example.com" }).success).toBe(false);
  });
});
