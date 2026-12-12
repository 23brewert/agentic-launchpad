import { describe, expect, it } from "vitest";
import { rolloutSummary } from "./rollout.js";

const base = { phase: "Paused", step: 1, steps: 4, weight: 20, paused: true, aborted: false } as const;

describe("rolloutSummary", () => {
  it("names the canary weight and step", () => {
    expect(rolloutSummary({ ...base, strategy: "canary" })).toBe("20% on the new version, step 2 of 4, paused");
    expect(rolloutSummary({ ...base, strategy: "canary", phase: "Healthy", step: 4, weight: 100, paused: false })).toBe("Fully promoted");
  });

  it("describes blue-green and aborted releases", () => {
    expect(rolloutSummary({ ...base, strategy: "blueGreen" })).toBe("New version ready beside the old one, waiting to switch");
    expect(rolloutSummary({ ...base, strategy: "blueGreen", phase: "Healthy", paused: false })).toBe("Live");
    expect(rolloutSummary({ ...base, strategy: "canary", aborted: true })).toBe("Aborted, all traffic on the stable version");
  });
});
