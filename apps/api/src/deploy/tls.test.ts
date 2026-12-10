import { describe, expect, it } from "vitest";
import { tlsFromEnv } from "./config.js";
import { effectiveTls, renderTls } from "./tls.js";

describe("HTTPS settings", () => {
  it("reads the install default from the environment", () => {
    expect(tlsFromEnv({})).toEqual({});
    expect(tlsFromEnv({ LAUNCHPAD_TLS_CLUSTER_ISSUER: "corp-ca" })).toEqual({ tls: { issuer: "corp-ca", issuerKind: "ClusterIssuer", redirect: false } });
    expect(tlsFromEnv({ LAUNCHPAD_TLS_CLUSTER_ISSUER: "corp-ca", LAUNCHPAD_TLS_ISSUER_KIND: "Issuer", LAUNCHPAD_TLS_REDIRECT: "true" })).toEqual({
      tls: { issuer: "corp-ca", issuerKind: "Issuer", redirect: true },
    });
    expect(() => tlsFromEnv({ LAUNCHPAD_TLS_CLUSTER_ISSUER: "Corp CA" })).toThrow(/resource name/);
    expect(() => tlsFromEnv({ LAUNCHPAD_TLS_CLUSTER_ISSUER: "corp-ca", LAUNCHPAD_TLS_ISSUER_KIND: "Certificate" })).toThrow(/ClusterIssuer or Issuer/);
    expect(() => tlsFromEnv({ LAUNCHPAD_TLS_CLUSTER_ISSUER: "corp-ca", LAUNCHPAD_TLS_REDIRECT: "yes" })).toThrow(/true or false/);
  });

  it("lets a cluster's own setting win over the install default", () => {
    const install = { issuer: "corp-ca", issuerKind: "ClusterIssuer" as const, redirect: false };
    expect(effectiveTls(null, undefined)).toEqual({ enabled: false, source: "none" });
    expect(effectiveTls(null, install)).toEqual({ enabled: true, source: "install", issuer: "corp-ca", issuerKind: "ClusterIssuer", redirect: false });
    expect(effectiveTls({ mode: "off" }, install)).toEqual({ enabled: false, source: "cluster" });
    const own = effectiveTls({ mode: "on", issuer: "vault-issuer", issuerKind: "ClusterIssuer", redirect: true }, install);
    expect(renderTls(own)).toEqual({ issuer: "vault-issuer", issuerKind: "ClusterIssuer", redirect: true });
    expect(renderTls(effectiveTls({ mode: "off" }, install))).toBeUndefined();
  });
});
