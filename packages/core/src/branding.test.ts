import { describe, expect, it } from "vitest";
import { brandingFromEnv, DEFAULT_BRANDING, resolveBranding } from "./branding.js";

describe("branding", () => {
  it("defaults to Agentic Launchpad", () => {
    expect(brandingFromEnv({})).toEqual(DEFAULT_BRANDING);
  });

  it("applies white-label overrides from env", () => {
    const branding = brandingFromEnv({
      LAUNCHPAD_BRAND_NAME: "Acme Deploy",
      LAUNCHPAD_BRAND_LOGO_URL: "https://cdn.example.com/acme.svg",
      LAUNCHPAD_BRAND_ACCENT: "#0F766E",
    });
    expect(branding).toMatchObject({
      productName: "Acme Deploy",
      logoUrl: "https://cdn.example.com/acme.svg",
      accent: { light: "#0F766E" },
      poweredBy: true,
    });
  });

  it("lets admins hide the powered-by line", () => {
    const branding = brandingFromEnv({ LAUNCHPAD_BRAND_NAME: "Acme", LAUNCHPAD_BRAND_POWERED_BY: "false" });
    expect(branding.poweredBy).toBe(false);
  });

  it("refuses accents under 4.5:1 in either theme", () => {
    expect(() => resolveBranding({ accent: { light: "#7DD3FC" } })).toThrow(/light accent/);
    expect(() => resolveBranding({ accent: { dark: "#1E3A8A" } })).toThrow(/dark accent/);
    expect(resolveBranding({ accent: { light: "#2952CC", dark: "#7C9CFF" } }).accent).toEqual({
      light: "#2952CC",
      dark: "#7C9CFF",
    });
  });

  it("rejects unsafe colors and URLs", () => {
    expect(() => resolveBranding({ accent: { light: "red;}body{display:none" } })).toThrow();
    expect(() => resolveBranding({ logoUrl: "javascript:alert(1)" })).toThrow();
    expect(() => resolveBranding({ logoUrl: "http://insecure.example.com/logo.png" })).toThrow();
  });
});
