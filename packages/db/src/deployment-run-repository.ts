import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import type { Actor } from "./repository.js";
import { auditEvents, type DeploymentStep, deploymentRuns } from "./schema.js";

export type DeploymentRun = typeof deploymentRuns.$inferSelect;
export type DeploymentRunState = DeploymentRun["state"];

/** Runs still in progress: on the queue page and blocking nothing else. */
export const ACTIVE_RUN_STATES: DeploymentRunState[] = ["running", "waiting_approval", "rolling_out"];

const now = () => new Date().toISOString();

export function createDeploymentRunRepository(db: Database) {
  async function update(id: string, patch: Partial<typeof deploymentRuns.$inferInsert>) {
    const [row] = await db
      .update(deploymentRuns)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(deploymentRuns.id, id))
      .returning();
    return row;
  }

  return {
    async create(input: {
      projectId: string;
      environmentId: string;
      environment: string;
      tier: DeploymentRun["tier"];
      clusterName: string | null;
      actor: Actor;
      kind?: string;
      sourceRunId?: string;
      spec?: string;
      steps: string[];
    }): Promise<DeploymentRun> {
      const [row] = await db
        .insert(deploymentRuns)
        .values({
          projectId: input.projectId,
          environmentId: input.environmentId,
          environment: input.environment,
          tier: input.tier,
          clusterName: input.clusterName,
          requestedBy: input.actor.id,
          actorType: input.actor.type,
          kind: input.kind ?? "deploy",
          ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
          ...(input.spec ? { spec: input.spec } : {}),
          steps: input.steps.map((name) => ({ name, state: "pending" as const })),
        })
        .returning();
      return row!;
    },

    async get(id: string): Promise<DeploymentRun | undefined> {
      const [row] = await db.select().from(deploymentRuns).where(eq(deploymentRuns.id, id));
      return row;
    },

    async byApproval(approvalId: string): Promise<DeploymentRun | undefined> {
      const [row] = await db.select().from(deploymentRuns).where(eq(deploymentRuns.approvalId, approvalId)).orderBy(desc(deploymentRuns.createdAt)).limit(1);
      return row;
    },

    /** Newest first, optionally for some projects only and only active runs. */
    async list(filter: { projectIds?: string[]; active?: boolean; environmentId?: string; limit?: number } = {}): Promise<DeploymentRun[]> {
      if (filter.projectIds && filter.projectIds.length === 0) return [];
      const where = and(
        filter.projectIds ? inArray(deploymentRuns.projectId, filter.projectIds) : undefined,
        filter.active ? inArray(deploymentRuns.state, ACTIVE_RUN_STATES) : undefined,
        filter.environmentId ? eq(deploymentRuns.environmentId, filter.environmentId) : undefined,
      );
      return db
        .select()
        .from(deploymentRuns)
        .where(where)
        .orderBy(desc(deploymentRuns.createdAt))
        .limit(Math.min(filter.limit ?? 100, 500));
    },

    /** The newest run of an environment that rolled out, other than `except`. */
    async lastSucceeded(environmentId: string, except?: string): Promise<DeploymentRun | undefined> {
      const rows = await db
        .select()
        .from(deploymentRuns)
        .where(and(eq(deploymentRuns.environmentId, environmentId), eq(deploymentRuns.state, "succeeded")))
        .orderBy(desc(deploymentRuns.createdAt))
        .limit(2);
      return rows.find((r) => r.id !== except);
    },

    /** Marks steps: finishes the running one, starts `name`. */
    async step(id: string, name: string, message?: string): Promise<void> {
      const run = await this.get(id);
      if (!run) return;
      const at = now();
      const steps = run.steps.map((s): DeploymentStep => {
        if (s.state === "running") return { ...s, state: "done", finishedAt: at };
        if (s.name === name) return { ...s, state: "running", startedAt: at, ...(message ? { message } : {}) };
        return s;
      });
      await update(id, { steps });
    },

    /** Sets a step's outcome directly, for example skipped or done with a message. */
    async setStep(id: string, name: string, state: DeploymentStep["state"], message?: string): Promise<void> {
      const run = await this.get(id);
      if (!run) return;
      const at = now();
      const steps = run.steps.map((s): DeploymentStep =>
        s.name === name
          ? {
              ...s,
              state,
              ...(state === "running" ? { startedAt: s.startedAt ?? at } : { startedAt: s.startedAt ?? at, finishedAt: at }),
              ...(message !== undefined ? { message } : {}),
            }
          : s,
      );
      await update(id, { steps });
    },

    async patch(id: string, patch: Partial<Pick<DeploymentRun, "state" | "approvalId" | "images" | "commitSha" | "commitChanged" | "clusterName" | "namespace" | "error">>) {
      return update(id, patch);
    },

    /** Ends a run: the running step fails (or finishes), the rest are skipped. */
    async finish(id: string, state: Exclude<DeploymentRunState, "running" | "waiting_approval" | "rolling_out">, opts: { error?: string; by?: string } = {}) {
      const run = await this.get(id);
      if (!run) return undefined;
      const at = now();
      const steps = run.steps.map((s): DeploymentStep => {
        if (s.state === "running") {
          return { ...s, state: state === "succeeded" ? "done" : "failed", finishedAt: at, ...(opts.error && state !== "succeeded" ? { message: opts.error } : {}) };
        }
        if (s.state === "pending") return { ...s, state: "skipped" };
        return s;
      });
      return update(id, {
        state,
        steps,
        finishedAt: new Date(),
        ...(opts.error ? { error: opts.error.slice(0, 2000) } : {}),
        ...(opts.by ? { finishedBy: opts.by } : {}),
      });
    },

    /** Older runs of the environment still rolling out are replaced by a newer commit. */
    async supersede(environmentId: string, newer: string): Promise<void> {
      const rows = await db
        .select({ id: deploymentRuns.id })
        .from(deploymentRuns)
        .where(and(eq(deploymentRuns.environmentId, environmentId), eq(deploymentRuns.state, "rolling_out"), sql`${deploymentRuns.id} <> ${newer}`));
      for (const r of rows) await this.finish(r.id, "superseded", { error: "a newer deploy of this environment replaced it" });
    },

    /** Runs a cluster is rolling out, to check against its latest report. */
    async rollingOut(clusterName: string): Promise<DeploymentRun[]> {
      return db
        .select()
        .from(deploymentRuns)
        .where(and(eq(deploymentRuns.clusterName, clusterName), eq(deploymentRuns.state, "rolling_out")));
    },

    /** Runs stuck before the cutoff, for the timeout sweep. */
    async stale(state: DeploymentRunState, before: Date): Promise<DeploymentRun[]> {
      return db
        .select()
        .from(deploymentRuns)
        .where(and(eq(deploymentRuns.state, state), lt(deploymentRuns.updatedAt, before)));
    },

    async audit(actor: Actor, action: string, run: DeploymentRun, detail: Record<string, unknown> = {}) {
      await db.insert(auditEvents).values({
        actorType: actor.type,
        actor: actor.id,
        action,
        resourceType: "project",
        resourceId: run.projectId,
        decision: "allow",
        detail: { runId: run.id, environment: run.environment, ...detail },
      });
    },
  };
}

export type DeploymentRunRepository = ReturnType<typeof createDeploymentRunRepository>;
