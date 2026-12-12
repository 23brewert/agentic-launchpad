import { describe, expect, it } from "vitest";
import { repoAccessBadge, repoAccessNeedsAttention, repoAccessVia } from "./repoAccess.js";

const at = "2026-12-12T00:00:00Z";

describe("repository access badge", () => {
  it("labels each result", () => {
    expect(repoAccessBadge(undefined)).toEqual({ tone: "neutral", label: "Not checked" });
    expect(repoAccessBadge({ status: "accessible", checkedAt: at, message: "", visibility: "private" })).toEqual({ tone: "ok", label: "Readable, private" });
    expect(repoAccessBadge({ status: "changed", checkedAt: at, message: "" }).tone).toBe("error");
    expect(repoAccessBadge({ status: "unsupported_host", checkedAt: at, message: "" }).label).toBe("Host not checked");
  });

  it("draws attention only to results that can block", () => {
    expect(repoAccessNeedsAttention({ status: "not_found", checkedAt: at, message: "" })).toBe(true);
    expect(repoAccessNeedsAttention({ status: "unsupported_host", checkedAt: at, message: "" })).toBe(false);
    expect(repoAccessNeedsAttention(null)).toBe(false);
  });

  it("says how it was read", () => {
    expect(repoAccessVia({ status: "not_found", checkedAt: at, message: "", via: "anonymous" })).toMatch(/private repositories look missing/);
  });
});
