import { readFileSync } from "node:fs";
import type { RenderContext } from "@launchpad/deploy";
import { z } from "zod";
import { GitHubGitOpsWriter, type GitOpsWriter } from "./gitops.js";

type Env = Record<string, string | undefined>;

/** Builds the GitOps writer from LAUNCHPAD_GITOPS_*; empty when deploys are not configured. */
export function gitopsFromEnv(env: Env): { gitops?: GitOpsWriter } {
  const repository = env.LAUNCHPAD_GITOPS_REPOSITORY;
  if (!repository) return {};
  const token = env.LAUNCHPAD_GITOPS_TOKEN_FILE
    ? readFileSync(env.LAUNCHPAD_GITOPS_TOKEN_FILE, "utf8").trim()
    : env.LAUNCHPAD_GITOPS_TOKEN;
  if (!token) throw new Error("LAUNCHPAD_GITOPS_REPOSITORY needs LAUNCHPAD_GITOPS_TOKEN or LAUNCHPAD_GITOPS_TOKEN_FILE");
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

const CatalogImages = z.partialRecord(
  z.enum(["postgres", "redis", "redis-sentinel", "bucket"]),
  z.record(z.string(), z.string().min(1)),
);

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
