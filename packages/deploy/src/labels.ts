import { environmentName, type RenderContext } from "./context.js";

/** Label and annotation prefix for everything Launchpad renders. */
export const LABEL_PREFIX = "launchpad";

export const LABELS = {
  project: `${LABEL_PREFIX}/project`,
  tier: `${LABEL_PREFIX}/tier`,
  team: `${LABEL_PREFIX}/team`,
  costCenter: `${LABEL_PREFIX}/cost-center`,
  service: `${LABEL_PREFIX}/service`,
  dependency: `${LABEL_PREFIX}/dependency`,
  exposed: `${LABEL_PREFIX}/exposed`,
  generatedSecrets: `${LABEL_PREFIX}/generated-secrets`,
} as const;

/** Kubernetes label values allow 63 characters of [A-Za-z0-9._-]. */
function labelValue(value: string): string {
  return value
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 63)
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
}

export function namespaceName(
  ctx: Pick<RenderContext, "project" | "tier" | "environment">,
): string {
  return `${ctx.project}-${environmentName(ctx)}`;
}

/** Labels on every object, so cost and usage roll up by project, tier, team and cost center. */
export function commonLabels(ctx: RenderContext): Record<string, string> {
  const labels: Record<string, string> = {
    "app.kubernetes.io/part-of": ctx.project,
    "app.kubernetes.io/managed-by": "agentic-launchpad",
    [LABELS.project]: ctx.project,
    [LABELS.tier]: ctx.tier,
  };
  if (ctx.team) labels[LABELS.team] = labelValue(ctx.team);
  if (ctx.costCenter) labels[LABELS.costCenter] = labelValue(ctx.costCenter);
  return labels;
}

/** Turns a dependency name such as "orders-db" into an env var prefix such as ORDERS_DB. */
export function envPrefix(name: string): string {
  return name.toUpperCase().replace(/-/g, "_");
}
