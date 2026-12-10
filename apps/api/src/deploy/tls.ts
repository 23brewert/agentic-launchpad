import type { IngressTls } from "@launchpad/deploy";
import type { ClusterTlsSettings } from "@launchpad/db";

/** Where a cluster's HTTPS setting comes from, for the portal and agents. */
export interface EffectiveTls {
  enabled: boolean;
  source: "cluster" | "install" | "none";
  issuer?: string;
  issuerKind?: "ClusterIssuer" | "Issuer";
  redirect?: boolean;
}

/** The cluster's own setting wins; null falls back to the install default from the chart. */
export function effectiveTls(cluster: ClusterTlsSettings | null | undefined, installDefault: IngressTls | undefined): EffectiveTls {
  if (cluster?.mode === "off") return { enabled: false, source: "cluster" };
  if (cluster?.mode === "on") {
    return { enabled: true, source: "cluster", issuer: cluster.issuer, issuerKind: cluster.issuerKind, redirect: cluster.redirect };
  }
  if (installDefault?.issuer) {
    return {
      enabled: true,
      source: "install",
      issuer: installDefault.issuer,
      issuerKind: installDefault.issuerKind ?? "ClusterIssuer",
      redirect: installDefault.redirect ?? false,
    };
  }
  return { enabled: false, source: "none" };
}

/** The render context's tls field for an effective setting. */
export function renderTls(tls: EffectiveTls): IngressTls | undefined {
  return tls.enabled && tls.issuer ? { issuer: tls.issuer, issuerKind: tls.issuerKind ?? "ClusterIssuer", redirect: tls.redirect ?? false } : undefined;
}
