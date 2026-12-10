import { describe, expect, it } from "vitest";
import { describeTls, tlsSetting } from "./TlsPanel.js";

describe("cluster HTTPS form", () => {
  it("sends null for the install default and trims the issuer", () => {
    expect(tlsSetting("inherit", "x", "ClusterIssuer", true)).toBeNull();
    expect(tlsSetting("off", "x", "ClusterIssuer", true)).toEqual({ mode: "off" });
    expect(tlsSetting("on", " vault-issuer ", "Issuer", false)).toEqual({ mode: "on", issuer: "vault-issuer", issuerKind: "Issuer", redirect: false });
  });

  it("says what environments get and where it comes from", () => {
    expect(describeTls({ enabled: false, source: "none" })).toMatch(/no issuer is set/);
    expect(describeTls({ enabled: false, source: "cluster" })).toMatch(/turned off/);
    expect(describeTls({ enabled: true, source: "install", issuer: "corp-ca", issuerKind: "ClusterIssuer", redirect: true })).toBe(
      "HTTPS with ClusterIssuer corp-ca, from the install default, plain HTTP redirects to HTTPS.",
    );
  });
});
