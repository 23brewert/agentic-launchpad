import { DEFAULT_UPGRADE_POLICY } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { describeField, scopeFromSearch } from "./UpgradePolicyPage.js";

describe("upgrade policy page", () => {
  it("opens the scope named in the address", () => {
    expect(scopeFromSearch("")).toEqual({ kind: "company" });
    expect(scopeFromSearch("?team=t1")).toEqual({ kind: "team", id: "t1" });
    expect(scopeFromSearch("?project=p1")).toEqual({ kind: "project", id: "p1" });
  });

  it("describes inherited values in plain words", () => {
    expect(describeField(DEFAULT_UPGRADE_POLICY, "releaseAgeDays")).toBe("3 days");
    expect(describeField({ ...DEFAULT_UPGRADE_POLICY, releaseAgeDays: 0 }, "releaseAgeDays")).toBe("No hold");
    expect(describeField(DEFAULT_UPGRADE_POLICY, "requiredChecks")).toBe("CI, Promotion gates, Image scan");
    expect(describeField(DEFAULT_UPGRADE_POLICY, "compromisedResponse")).toBe("Fix PR, gates block");
    expect(describeField(DEFAULT_UPGRADE_POLICY, "schedule")).toBe("Mon, Tue, Wed, Thu, 06:00 to 18:00 UTC");
  });
});
