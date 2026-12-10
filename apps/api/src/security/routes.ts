import { Readable } from "node:stream";
import { type Action, AgentPolicy, resolveEnvironment } from "@launchpad/core";
import type { Actor, AuditRepository, AuditRow, GuardrailsRepository, OAuthRepository, RbacRepository, Repository, Resource, SettingsRepository, DeploymentRunRepository } from "@launchpad/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DeployRunner } from "../deploy/routes.js";
import { AGENT_POLICY_KEY, type AgentPolicySource } from "./guardrails.js";

export interface SecurityRouteDeps {
  repo: Repository;
  rbac: RbacRepository;
  audit: AuditRepository;
  guardrails: GuardrailsRepository;
  settings: SettingsRepository;
  oauthRepo: OAuthRepository;
  policy: AgentPolicySource;
  runDeploy: DeployRunner;
  /** Ends the deployment run that waited on a rejected approval. */
  runs?: DeploymentRunRepository;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INPUT_NAME = /^[a-z][a-z0-9-]{0,62}$/;

const ExportQuery = z.object({
  format: z.enum(["jsonl", "csv"]).default("jsonl"),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

const Decision = z.object({ reason: z.string().max(1000).optional() }).strict();
const InputValues = z.object({ values: z.record(z.string().regex(INPUT_NAME), z.string().max(4096).nullable()) }).strict();
// Checked as a whole after merging with the current policy.
const PolicyUpdate = z.record(z.string(), z.unknown());

const CSV_COLUMNS = ["id", "chain_seq", "at", "actor_type", "actor", "action", "resource_type", "resource_id", "decision", "detail", "prev_hash", "hash"] as const;

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
  // Quote everything, and stop spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

function exportRow(row: AuditRow) {
  return {
    id: row.id,
    chain_seq: row.chainSeq,
    at: row.at.toISOString(),
    actor_type: row.actorType,
    actor: row.actor,
    action: row.action,
    resource_type: row.resourceType,
    resource_id: row.resourceId,
    decision: row.decision,
    detail: row.detail,
    prev_hash: row.prevHash,
    hash: row.hash,
  };
}

/**
 * Audit export and chain check, the AI agent policy (kill switch, limits,
 * approval tiers), approvals of agent requests, and environment inputs.
 */
export function registerSecurityRoutes(app: FastifyInstance, deps: SecurityRouteDeps): void {
  const { repo, rbac, audit, guardrails, authorize, actorOf } = deps;

  async function companyScope(): Promise<Resource> {
    const company = await repo.getCompany();
    return company ? { type: "org_unit", id: company.id } : { type: "global" };
  }

  // Streams every audit event in order, for a SIEM or an auditor.
  app.get("/api/v1/audit/export", async (request, reply) => {
    await authorize(request, "audit.read", await companyScope());
    const query = ExportQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_request", issues: query.error.issues });
    const { format, from, to } = query.data;
    await audit.record(actorOf(request), "audit.export", "audit", null, { format, ...(from ? { from } : {}), ...(to ? { to } : {}) });
    async function* lines() {
      if (format === "csv") yield `${CSV_COLUMNS.join(",")}\n`;
      let afterId: number | undefined;
      for (;;) {
        const page = await audit.page({ ...(from ? { from: new Date(from) } : {}), ...(to ? { to: new Date(to) } : {}), ...(afterId !== undefined ? { afterId } : {}), limit: 1000 });
        for (const row of page) {
          const out = exportRow(row);
          yield format === "csv" ? `${CSV_COLUMNS.map((c) => csvCell(out[c])).join(",")}\n` : `${JSON.stringify(out)}\n`;
        }
        if (page.length < 1000) return;
        afterId = page[page.length - 1]!.id;
      }
    }
    const stamp = new Date().toISOString().slice(0, 10);
    return reply
      .header("content-type", format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson")
      .header("content-disposition", `attachment; filename="launchpad-audit-${stamp}.${format}"`)
      .send(Readable.from(lines()));
  });

  // Recomputes the hash chain: any edited, removed or reordered event shows up here.
  app.get("/api/v1/audit/verify", async (request) => {
    await authorize(request, "audit.read", await companyScope());
    const result = await audit.verifyChain();
    await audit.record(actorOf(request), "audit.verify", "audit", null, { ok: result.ok, checked: result.checked }, "allow");
    return result;
  });

  app.get("/api/v1/admin/agent-policy", async (request) => {
    await authorize(request, "agent.manage", { type: "global" });
    const stored = await deps.settings.getSetting(AGENT_POLICY_KEY);
    return {
      policy: await deps.policy.get(),
      ...(stored ? { updatedBy: stored.updatedBy, updatedAt: stored.updatedAt.toISOString() } : {}),
    };
  });

  app.put("/api/v1/admin/agent-policy", async (request, reply) => {
    await authorize(request, "agent.manage", { type: "global" });
    const update = PolicyUpdate.safeParse(request.body);
    if (!update.success) return reply.code(400).send({ error: "invalid_request", issues: update.error.issues });
    const current = await deps.policy.get();
    const merged = AgentPolicy.safeParse({ ...current, ...update.data });
    if (!merged.success) return reply.code(400).send({ error: "invalid_request", issues: merged.error.issues });
    const next = merged.data;
    if (next.enabled) delete next.pausedReason;
    await deps.settings.putSetting(actorOf(request), AGENT_POLICY_KEY, next);
    if (current.enabled !== next.enabled) {
      await audit.record(actorOf(request), next.enabled ? "agents.resume" : "agents.pause", "agent_policy", null, next.pausedReason ? { reason: next.pausedReason } : {});
    }
    deps.policy.clear();
    return { policy: next };
  });

  // Ends every agent's access: each user must approve their agents again.
  app.post("/api/v1/admin/agent-tokens/revoke-all", async (request) => {
    await authorize(request, "agent.manage", { type: "global" });
    const revoked = await deps.oauthRepo.revokeAllGrants();
    await audit.record(actorOf(request), "agents.revoke_all", "oauth_grant", null, { revoked });
    return { revoked };
  });

  async function readableProjectIds(request: FastifyRequest): Promise<"all" | string[]> {
    const p = request.principal!;
    return rbac.readableProjects({ userId: p.userId, groups: p.groups });
  }

  function approvalView(row: Awaited<ReturnType<GuardrailsRepository["getApproval"]>> & object, project?: { name: string; slug: string }) {
    return {
      id: row.id,
      action: row.action,
      projectId: row.projectId,
      ...(project ? { project } : {}),
      tier: row.tier,
      environment:
        typeof row.request.environment === "string"
          ? row.request.environment
          : row.tier,
      requestedBy: row.requestedBy,
      clientId: row.clientId,
      summary: row.summary,
      request: row.request,
      state: row.state,
      decidedBy: row.decidedBy,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      reason: row.reason,
      result: row.result,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  app.get<{ Querystring: { state?: string } }>("/api/v1/agent-approvals", async (request, reply) => {
    await guardrails.expire();
    const states = request.query.state ? request.query.state.split(",") : undefined;
    const known = ["pending", "approved", "rejected", "expired", "executed", "failed"] as const;
    if (states && !states.every((s) => (known as readonly string[]).includes(s))) return reply.code(400).send({ error: "invalid_request" });
    const readable = await readableProjectIds(request);
    if (readable !== "all" && readable.length === 0) return { items: [] };
    const rows = await guardrails.listApprovals({
      ...(states ? { states: states as (typeof known)[number][] } : {}),
      ...(readable !== "all" ? { projectIds: readable } : {}),
    });
    const projects = new Map((await repo.listProjects()).map((p) => [p.id, { name: p.name, slug: p.slug }]));
    return { items: rows.map((r) => approvalView(r, projects.get(r.projectId))) };
  });

  async function loadApproval(request: FastifyRequest, id: string) {
    if (!UUID.test(id)) return undefined;
    await guardrails.expire();
    const row = await guardrails.getApproval(id);
    if (!row) return undefined;
    await authorize(request, "project.read", { type: "project", id: row.projectId });
    return row;
  }

  app.get<{ Params: { id: string } }>("/api/v1/agent-approvals/:id", async (request, reply) => {
    const row = await loadApproval(request, request.params.id);
    if (!row) return reply.code(404).send({ error: "not_found" });
    const project = await repo.getProject(row.projectId);
    return approvalView(row, project ? { name: project.name, slug: project.slug } : undefined);
  });

  function humanOnly(request: FastifyRequest): boolean {
    return request.principal?.via === "agent";
  }
  const HUMAN_ONLY = { error: "human_only", message: "Only a person can do this, in the portal." };

  // Approving runs the deploy right away, as the person who approved it.
  app.post<{ Params: { id: string } }>(
    "/api/v1/agent-approvals/:id/approve",
    async (request, reply) => {
      if (humanOnly(request)) return reply.code(403).send(HUMAN_ONLY);
      const body = Decision.safeParse(request.body ?? {});
      if (!body.success)
        return reply
          .code(400)
          .send({ error: "invalid_request", issues: body.error.issues });
      const row = await loadApproval(request, request.params.id);
      if (!row) return reply.code(404).send({ error: "not_found" });
      await authorize(request, "project.deploy", {
        type: "project",
        id: row.projectId,
      });
      const policy = await deps.policy.get();
      await guardrails.decide(
        actorOf(request),
        row.id,
        "approved",
        body.data.reason ?? null,
        { separateApprover: policy.separateApprover },
      );
      try {
        // Approvals made since environments have names carry the environment; older ones go by level.
        const { environment: named, ...body } = row.request;
        const environment = typeof named === "string" ? named : row.tier;
        await deps.runDeploy(request, reply, {
          projectId: row.projectId,
          tier: environment,
          body,
          approvalId: row.id,
        });
        const status = reply.statusCode;
        await guardrails.finish(row.id, status < 300 ? "executed" : "failed", {
          status,
        });
        return reply;
      } catch (error) {
        await guardrails.finish(row.id, "failed", {
          error: error instanceof Error ? error.message.slice(0, 500) : "error",
        });
        throw error;
      }
    },
  );

  app.post<{ Params: { id: string } }>("/api/v1/agent-approvals/:id/reject", async (request, reply) => {
    if (humanOnly(request)) return reply.code(403).send(HUMAN_ONLY);
    const body = Decision.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "invalid_request", issues: body.error.issues });
    const row = await loadApproval(request, request.params.id);
    if (!row) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.deploy", { type: "project", id: row.projectId });
    const updated = await guardrails.decide(actorOf(request), row.id, "rejected", body.data.reason ?? null);
    const waiting = await deps.runs?.byApproval(row.id);
    if (waiting && waiting.state === "waiting_approval") {
      await deps.runs!.finish(waiting.id, "aborted", { error: `approval rejected${body.data.reason ? `: ${body.data.reason}` : ""}`, by: actorOf(request).id });
    }
    return approvalView(updated);
  });

  async function envOf(projectId: string, tierName: string) {
    const project = UUID.test(projectId) ? await repo.getProject(projectId) : undefined;
    const env = project ? resolveEnvironment(project.environments, tierName) : undefined;
    return project && env ? { project, env } : undefined;
  }

  // Inputs are plain settings a person provides (never credentials, which live in a secret store).
  app.get<{ Params: { id: string; tier: string } }>("/api/v1/projects/:id/environments/:tier/inputs", async (request, reply) => {
    const found = await envOf(request.params.id, request.params.tier);
    if (!found) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: found.project.id });
    const rows = await guardrails.listInputs(found.env.id);
    return {
      items: rows.map((r) => ({
        name: r.name,
        description: r.description,
        example: r.example,
        value: r.value,
        set: r.value !== null,
        setBy: r.setBy,
        setAt: r.setAt?.toISOString() ?? null,
      })),
    };
  });

  app.put<{ Params: { id: string; tier: string } }>("/api/v1/projects/:id/environments/:tier/inputs", async (request, reply) => {
    if (humanOnly(request)) return reply.code(403).send({ error: "human_only", message: "A person sets environment inputs, in the portal. Ask the user to fill them in." });
    const found = await envOf(request.params.id, request.params.tier);
    if (!found) return reply.code(404).send({ error: "not_found" });
    const body = InputValues.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request", issues: body.error.issues });
    await authorize(request, "project.deploy", { type: "project", id: found.project.id });
    const known = new Set((await guardrails.listInputs(found.env.id)).map((r) => r.name));
    const unknown = Object.keys(body.data.values).filter((n) => !known.has(n));
    if (unknown.length) return reply.code(400).send({ error: "unknown_inputs", message: `not requested by this environment: ${unknown.join(", ")}` });
    await guardrails.setInputs(actorOf(request), found.env.id, body.data.values);
    return reply.code(204).send();
  });
}
