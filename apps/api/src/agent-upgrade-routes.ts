import { type Action, agentCompatibility, LAUNCHPAD_VERSION, planAgentUpgrade } from "@launchpad/core";
import type { Actor, AgentRequestRepository, AgentRequestRow, AuditRepository, ClusterRepository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

/** Where Launchpad publishes the cluster agent image, signed by its own workflows. */
export const DEFAULT_AGENT_IMAGE_REPOSITORY = "ghcr.io/23brewert/agentic-launchpad/cluster-agent";
/** The workflows that sign Launchpad's images (docs/supply-chain.md). */
export const DEFAULT_AGENT_SIGNER_IDENTITY =
  "^https://github\\.com/23brewert/agentic-launchpad/\\.github/workflows/(images|release)\\.yml@refs/(heads/(main|preview|rc|stable)|tags/v[0-9].*)$";
export const DEFAULT_AGENT_SIGNER_ISSUER = "https://token.actions.githubusercontent.com";

/** An upgrade waits this long for signature checking and for the agent to pick it up. */
const UPGRADE_TTL_MS = 30 * 60_000;

export interface AgentUpgradeRequest {
  /** The version to install. */
  version: string;
  /** The image as requested: repository:version. */
  image: string;
  /** Set by the gate worker once the signature verified: repository@sha256:... */
  pinned?: string;
  /** The signer that verified it. */
  signer?: string;
}

export interface AgentUpgradeRouteDeps {
  clusters: ClusterRepository;
  requests: AgentRequestRepository;
  audit?: AuditRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
  /** LAUNCHPAD_AGENT_IMAGE_REPOSITORY: where agents pull from, a mirror included. */
  imageRepository?: string;
  /** Control plane version; for tests. */
  serverVersion?: string;
}

const UpgradeInput = z
  .object({
    version: z.string().min(1).max(64).optional(),
  })
  .strict();

export type AgentUpgradeState = "verifying" | "waiting_for_agent" | "upgrading" | "done" | "failed" | "expired";

/** What the Clusters page shows for one upgrade. */
export function upgradeView(row: AgentRequestRow, reportedVersion: string | null) {
  const request = row.request as unknown as AgentUpgradeRequest;
  const expired = (row.state === "verifying" || row.state === "pending" || row.state === "claimed") && row.expiresAt.getTime() < Date.now();
  let state: AgentUpgradeState;
  if (expired) state = "expired";
  else if (row.state === "verifying") state = "verifying";
  else if (row.state === "pending") state = "waiting_for_agent";
  else if (row.state === "claimed") state = "upgrading";
  else if (row.state === "failed") state = "failed";
  else state = "done";
  return {
    id: row.id,
    state,
    version: request.version,
    image: request.image,
    pinned: request.pinned ?? null,
    signer: request.signer ?? null,
    error: expired
      ? row.state === "verifying"
        ? "No gate worker checked the image signature in time. Check that the gate worker is running, then try again."
        : "The agent did not pick up the upgrade in time. It may be offline or older than this feature."
      : row.error,
    /** The agent restarted on the new version. */
    running: reportedVersion !== null && reportedVersion.replace(/^v/, "") === request.version,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

/** The kubectl command for agents that cannot upgrade themselves. */
export function manualUpgradeCommand(image: string): string {
  return `kubectl -n launchpad-system set image deployment/cluster-agent agent=${image}`;
}

/**
 * Upgrading a cluster agent from the Clusters page. The control plane picks
 * its own version (never newer), the gate worker checks the image signature
 * and pins the digest, and only then does the agent patch its own
 * Deployment to that digest.
 */
export function registerAgentUpgradeRoutes(app: FastifyInstance, deps: AgentUpgradeRouteDeps) {
  const { clusters, requests, authorize, actorOf } = deps;
  const serverVersion = deps.serverVersion ?? LAUNCHPAD_VERSION;
  const repository = deps.imageRepository ?? DEFAULT_AGENT_IMAGE_REPOSITORY;

  app.get<{ Params: { name: string } }>("/api/v1/clusters/:name/agent/upgrade", async (request, reply) => {
    await authorize(request, "cluster.read", { type: "global" });
    const cluster = await clusters.getCluster(request.params.name);
    if (!cluster) return reply.code(404).send({ error: "not_found" });
    const plan = planAgentUpgrade(cluster.agentVersion, undefined, serverVersion);
    const history = await requests.latest(cluster.name, "upgrade", 5);
    return {
      cluster: cluster.name,
      agentVersion: cluster.agentVersion,
      controlPlaneVersion: serverVersion,
      compatibility: agentCompatibility(cluster.agentVersion, serverVersion),
      repository,
      available: plan.ok ? { version: plan.version, image: `${repository}:${plan.version}` } : null,
      unavailableReason: plan.ok ? null : plan.message,
      manualCommand: manualUpgradeCommand(`${repository}:${plan.ok ? plan.version : serverVersion}`),
      upgrades: history.map((row) => upgradeView(row, cluster.agentVersion)),
    };
  });

  app.post<{ Params: { name: string } }>("/api/v1/clusters/:name/agent/upgrade", async (request, reply) => {
    const parsed = UpgradeInput.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    await authorize(request, "cluster.manage", { type: "global" });
    const cluster = await clusters.getCluster(request.params.name);
    if (!cluster) return reply.code(404).send({ error: "not_found" });
    const plan = planAgentUpgrade(cluster.agentVersion, parsed.data.version, serverVersion);
    if (!plan.ok) return reply.code(409).send({ error: plan.reason, message: plan.message });
    const [last] = await requests.latest(cluster.name, "upgrade");
    if (last) {
      const view = upgradeView(last, cluster.agentVersion);
      if (view.state === "verifying" || view.state === "waiting_for_agent" || view.state === "upgrading") {
        return reply.code(409).send({ error: "upgrade_in_progress", message: `an upgrade to ${view.version} is already ${view.state.replaceAll("_", " ")}`, upgrade: view });
      }
    }
    const actor = actorOf(request);
    const upgrade: AgentUpgradeRequest = { version: plan.version, image: `${repository}:${plan.version}` };
    const row = await requests.create({
      cluster: cluster.name,
      kind: "upgrade",
      request: upgrade as unknown as Record<string, unknown>,
      requestedBy: actor.id,
      ttlMs: UPGRADE_TTL_MS,
      state: "verifying",
    });
    await deps.audit?.record(actor, "cluster.agent_upgrade", "cluster", cluster.name, {
      from: cluster.agentVersion,
      to: plan.version,
      image: upgrade.image,
    });
    return reply.code(202).send({ upgrade: upgradeView(row, cluster.agentVersion) });
  });

  app.post<{ Params: { name: string; id: string } }>("/api/v1/clusters/:name/agent/upgrade/:id/cancel", async (request, reply) => {
    await authorize(request, "cluster.manage", { type: "global" });
    const row = /^[0-9a-f-]{36}$/i.test(request.params.id) ? await requests.get(request.params.id) : undefined;
    if (!row || row.clusterName !== request.params.name || row.kind !== "upgrade") return reply.code(404).send({ error: "not_found" });
    const actor = actorOf(request);
    if (!(await requests.reject(row.id, `cancelled by ${actor.id}`))) {
      return reply.code(409).send({ error: "not_cancellable", message: "the agent already started the upgrade, or it ended" });
    }
    await deps.audit?.record(actor, "cluster.agent_upgrade_cancel", "cluster", row.clusterName, { id: row.id });
    const cluster = await clusters.getCluster(row.clusterName);
    return { upgrade: upgradeView((await requests.get(row.id))!, cluster?.agentVersion ?? null) };
  });
}
