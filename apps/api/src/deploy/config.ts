import { readFileSync } from "node:fs";
import type { IngressTls, RenderContext } from "@launchpad/deploy";
import { z } from "zod";
import { GitHubAppTokenSource } from "./github-app.js";
import { GitHubGitOpsWriter, type GitOpsWriter } from "./gitops.js";

type Env = Record<string, string | undefined>;

/** Builds the GitOps writer from LAUNCHPAD_GITOPS_*; empty when deploys are not configured. */
export function gitopsFromEnv(env: Env): { gitops?: GitOpsWriter } {
  const repository = env.LAUNCHPAD_GITOPS_REPOSITORY;
  if (!repository) return {};
  const token = gitopsToken(env, repository);
  return {
    gitops: new GitHubGitOpsWriter({
      repository,
      branch: env.LAUNCHPAD_GITOPS_BRANCH ?? "main",
      token,
      ...(env.LAUNCHPAD_GITOPS_API_URL ? { apiUrl: env.LAUNCHPAD_GITOPS_API_URL } : {}),
      ...(env.LAUNCHPAD_GITOPS_FLEET_REPO_URL ? { fleetRepoUrl: env.LAUNCHPAD_GITOPS_FLEET_REPO_URL } : {}),
      ...(env.LAUNCHPAD_GITOPS_FLEET_CLIENT_SECRET
        ? { fleetClientSecretName: env.LAUNCHPAD_GITOPS_FLEET_CLIENT_SECRET }
        : {}),
      ...(env.LAUNCHPAD_GITOPS_FLEET_WORKSPACE ? { fleetWorkspace: env.LAUNCHPAD_GITOPS_FLEET_WORKSPACE } : {}),
    }),
  };
}

/**
 * A GitHub App (short-lived installation tokens, not tied to a person) when
 * LAUNCHPAD_GITOPS_APP_ID is set, otherwise a static token.
 */
function gitopsToken(env: Env, repository: string): string | (() => Promise<string>) {
  if (env.LAUNCHPAD_GITOPS_APP_ID) {
    const installationId = env.LAUNCHPAD_GITOPS_APP_INSTALLATION_ID;
    const keyFile = env.LAUNCHPAD_GITOPS_APP_PRIVATE_KEY_FILE;
    if (!installationId || !keyFile) {
      throw new Error("LAUNCHPAD_GITOPS_APP_ID needs LAUNCHPAD_GITOPS_APP_INSTALLATION_ID and LAUNCHPAD_GITOPS_APP_PRIVATE_KEY_FILE");
    }
    const source = new GitHubAppTokenSource({
      appId: env.LAUNCHPAD_GITOPS_APP_ID.trim(),
      installationId: installationId.trim(),
      privateKey: readFileSync(keyFile, "utf8"),
      repository: repository.split("/")[1]!,
      ...(env.LAUNCHPAD_GITOPS_API_URL ? { apiUrl: env.LAUNCHPAD_GITOPS_API_URL } : {}),
    });
    return () => source.token();
  }
  const token = env.LAUNCHPAD_GITOPS_TOKEN_FILE
    ? readFileSync(env.LAUNCHPAD_GITOPS_TOKEN_FILE, "utf8").trim()
    : env.LAUNCHPAD_GITOPS_TOKEN;
  if (!token) {
    throw new Error("LAUNCHPAD_GITOPS_REPOSITORY needs a GitHub App (LAUNCHPAD_GITOPS_APP_ID) or LAUNCHPAD_GITOPS_TOKEN / LAUNCHPAD_GITOPS_TOKEN_FILE");
  }
  return token;
}

const CatalogImages = z.partialRecord(
  z.enum(["postgres", "redis", "redis-sentinel", "bucket"]),
  z.record(z.string(), z.string().min(1)),
);

const K8S_RESOURCE_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/**
 * The install-wide HTTPS default for environment ingresses, used on clusters
 * without their own setting: LAUNCHPAD_TLS_CLUSTER_ISSUER names the
 * cert-manager issuer, LAUNCHPAD_TLS_ISSUER_KIND is ClusterIssuer (default) or
 * Issuer, and LAUNCHPAD_TLS_REDIRECT=true redirects plain HTTP to HTTPS.
 */
export function tlsFromEnv(env: Env): { tls?: IngressTls } {
  const issuer = env.LAUNCHPAD_TLS_CLUSTER_ISSUER?.trim();
  if (!issuer) return {};
  if (!K8S_RESOURCE_NAME.test(issuer)) throw new Error("LAUNCHPAD_TLS_CLUSTER_ISSUER must be a Kubernetes resource name");
  const kind = env.LAUNCHPAD_TLS_ISSUER_KIND?.trim() || "ClusterIssuer";
  if (kind !== "ClusterIssuer" && kind !== "Issuer") throw new Error("LAUNCHPAD_TLS_ISSUER_KIND must be ClusterIssuer or Issuer");
  const redirect = (env.LAUNCHPAD_TLS_REDIRECT ?? "").trim().toLowerCase();
  if (redirect && redirect !== "true" && redirect !== "false") throw new Error("LAUNCHPAD_TLS_REDIRECT must be true or false");
  return { tls: { issuer, issuerKind: kind, redirect: redirect === "true" } };
}

/** A signer the gate worker trusts, as agents see it in get_policy. */
export interface SigningTrust {
  kind: "keyless" | "key";
  identityRegexp?: string;
  issuer?: string;
  issuerRegexp?: string;
  key?: string;
}

/**
 * Reads LAUNCHPAD_SIGNING_TRUST, the gate worker's trusted signers (the chart
 * copies worker.verifierConfig.trust). Invalid JSON is ignored: this only
 * informs agents, the worker enforces its own config.
 */
export function signingTrustFromEnv(env: Env): { signingTrust?: SigningTrust[] } {
  const raw = env.LAUNCHPAD_SIGNING_TRUST?.trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const out = parsed.flatMap((entry): SigningTrust[] => {
      if (!entry || typeof entry !== "object") return [];
      const e = entry as Record<string, unknown>;
      const str = (k: string) => (typeof e[k] === "string" ? { [k]: e[k] as string } : {});
      if (e.kind === "key") return [{ kind: "key", ...str("key") }];
      if (e.kind === "keyless") return [{ kind: "keyless", ...str("identityRegexp"), ...str("issuer"), ...str("issuerRegexp") }];
      return [];
    });
    return out.length ? { signingTrust: out } : {};
  } catch {
    return {};
  }
}

/** Reads LAUNCHPAD_CATALOG_IMAGES, the allowed catalog images as JSON. */
export function catalogImagesFromEnv(env: Env): { catalogImages?: RenderContext["catalogImages"] } {
  const raw = env.LAUNCHPAD_CATALOG_IMAGES;
  if (!raw) return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("LAUNCHPAD_CATALOG_IMAGES is not valid JSON");
  }
  const parsed = CatalogImages.safeParse(json);
  if (!parsed.success) throw new Error(`LAUNCHPAD_CATALOG_IMAGES: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return { catalogImages: parsed.data };
}
