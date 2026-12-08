import { describe, expect, it } from "vitest";
import { nextTier } from "./environments.js";

describe("nextTier", () => {
  it("walks dev to prod in order", () => {
    expect(nextTier("dev")).toBe("test");
    expect(nextTier("test")).toBe("stage");
    expect(nextTier("stage")).toBe("prod");
    expect(nextTier("prod")).toBeUndefined();
  });
});
