import { describe, expect, it } from "vitest";
import { parseTraits } from "./placement.js";

describe("parseTraits", () => {
  it("splits on commas and spaces, sorts and drops repeats", () => {
    expect(parseTraits("region-eu, gpu  pci,gpu")).toEqual({ traits: ["gpu", "pci", "region-eu"], invalid: [] });
  });

  it("lists words the API would refuse", () => {
    expect(parseTraits("EU West, zone:a")).toEqual({ traits: ["zone:a"], invalid: ["EU", "West"] });
    expect(parseTraits("")).toEqual({ traits: [], invalid: [] });
  });
});
