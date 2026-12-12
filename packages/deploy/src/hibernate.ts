import { parseAllDocuments, stringify } from "yaml";
import type { K8sObject } from "./context.js";

const HEADER =
  "# Rendered by Agentic Launchpad and hibernated by auto-teardown. Data is kept; deploy, wake or renew to restore.\n";

/** Annotation CloudNativePG reads to hibernate a cluster: pods stop, volumes stay. */
export const CNPG_HIBERNATION = "cnpg.io/hibernation";

/**
 * Turns an environment's rendered objects into their hibernated form:
 * Deployments scale to zero, Ingresses are dropped so nothing is exposed, and
 * PostgreSQL clusters are hibernated. Volumes, secrets, Redis and object
 * storage are kept, so waking up is redeploying the original objects.
 */
export function hibernateObjects(objects: K8sObject[]): K8sObject[] {
  const out: K8sObject[] = [];
  for (const object of objects) {
    if (object.kind === "Ingress") continue;
    const copy = structuredClone(object) as K8sObject & { spec?: Record<string, unknown> };
    if ((copy.kind === "Deployment" || copy.kind === "StatefulSet" || copy.kind === "Rollout") && copy.spec) copy.spec.replicas = 0;
    if (copy.kind === "Cluster" && copy.apiVersion.startsWith("postgresql.cnpg.io/")) {
      copy.metadata = { ...copy.metadata, annotations: { ...(copy.metadata.annotations ?? {}), [CNPG_HIBERNATION]: "on" } };
    }
    copy.metadata = {
      ...copy.metadata,
      annotations: { ...(copy.metadata.annotations ?? {}), "launchpad/hibernated": "true" },
    };
    out.push(copy);
  }
  return out;
}

/** The same transform on a manifests.yaml file as committed to the GitOps repository. */
export function hibernateManifests(text: string): string {
  const objects = parseAllDocuments(text)
    .map((doc) => doc.toJS() as K8sObject | null)
    .filter((o): o is K8sObject => !!o && typeof o === "object" && "kind" in o);
  return HEADER + hibernateObjects(objects).map((o) => stringify(o, { lineWidth: 0, version: "1.1" })).join("---\n");
}

/** Rewrites the manifests.yaml files of a rendered Fleet bundle; fleet.yaml and the GitRepo stay as they are. */
export function hibernateFiles(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([path, content]) => [path, path.endsWith("/manifests.yaml") ? hibernateManifests(content) : content]),
  );
}
