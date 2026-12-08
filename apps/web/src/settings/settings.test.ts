import { DEFAULT_BRANDING } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { toOverrides } from "./BrandingPage.js";
import { ruleStatus, splitList } from "./ImagesPage.js";

describe("branding form", () => {
  it("saves only what differs from the defaults", () => {
    const form = {
      productName: "Example Platform",
      shortName: DEFAULT_BRANDING.shortName,
      logoUrl: "",
      logoDarkUrl: "",
      faviconUrl: "",
      supportUrl: "https://help.example.com",
      accentLight: "#1f5fad",
      accentDark: "",
      poweredBy: true,
    };
    expect(toOverrides(form, DEFAULT_BRANDING)).toEqual({
      productName: "Example Platform",
      supportUrl: "https://help.example.com",
      accent: { light: "#1F5FAD" },
      poweredBy: true,
    });
  });
});

describe("image rules", () => {
  it("splits lists and reports expiry", () => {
    expect(splitList("26, 26-*\n\n 24 ")).toEqual(["26", "26-*", "24"]);
    const now = new Date("2026-12-08T00:00:00Z");
    expect(ruleStatus({ expiresAt: null }, now).label).toBe("Approved");
    expect(ruleStatus({ expiresAt: "2026-12-01T00:00:00Z" }, now).label).toBe("Expired");
    expect(ruleStatus({ expiresAt: "2027-01-15T00:00:00Z" }, now).label).toBe("Expiring");
    expect(ruleStatus({ expiresAt: "2027-12-01T00:00:00Z" }, now).label).toBe("Approved");
  });
});
