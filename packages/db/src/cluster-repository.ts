import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { type ClusterCostRates, type ClusterTlsSettings, auditEvents, clusters, environmentStatus, environments } from "./schema.js";

export type { ClusterCostRates, ClusterTlsSettings };

export type ClusterRow = typeof clusters.$inferSelect;
/** A cluster as shown to people: never includes the token hash. */
export type Cluster = Omit<ClusterRow, "tokenHash">;

/** Namespaces a cluster's environments let in; null means the default (kube-system for ingress, none for monitoring). */
export interface ClusterNetworkSettings {
  ingressNamespaces: string[] | null;
  monitoringNamespaces: string[] | null;
  /** The IngressClass environments render; left out keeps the current one, null uses the cluster's default class. */
  ingressClassName?: string | null;
  /** Let apps expose TCP and UDP ports through LoadBalancer Services; left out keeps the current setting. */
  loadBalancers?: boolean;
}
export interface ClusterFleetSettings {
  mode: ClusterRow["fleetMode"];
  clusterName: string | null;
  workspace: string | null;
  clientSecretName: string | null;
}
export type EnvironmentStatusRow = typeof environmentStatus.$inferSelect;

/** One environment's entry in an agent report, already validated by the API. */
export interface ReportedEnvironment {
  namespace: string;
  phase: "ready" | "progressing" | "degraded";
  [field: string]: unknown;
}

const CLUSTER_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

function publicView(row: ClusterRow): Cluster {
  const view: Partial<ClusterRow> = { ...row };
  delete view.tokenHash;
  return view as Cluster;
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

export function createClusterRepository(db: Database) {
  async function audit(tx: Database, actor: Actor, action: string, resourceId: string, detail: Record<string, unknown> = {}) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: "cluster",
      resourceId,
      decision: "allow",
      detail,
    });
  }

  return {
    /** Registers a cluster. The caller generates the agent token and passes only its hash. */
    async createCluster(
      actor: Actor,
      input: {
        name: string;
        baseDomain: string;
        ingressClassName?: string | null;
        tokenHash: string;
        fleet?: Partial<ClusterFleetSettings>;
        network?: Partial<ClusterNetworkSettings>;
        tls?: ClusterTlsSettings | null;
      },
    ): Promise<Cluster> {
      if (!CLUSTER_NAME.test(input.name)) throw new DomainError("invalid", "cluster names are DNS labels");
      const { fleet, network, tls, ...rest } = input;
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(clusters)
            .values({
              ...rest,
              ingressClassName: input.ingressClassName ?? null,
              fleetMode: fleet?.mode ?? "central",
              fleetClusterName: fleet?.clusterName ?? null,
              fleetWorkspace: fleet?.workspace ?? null,
              fleetClientSecretName: fleet?.clientSecretName ?? null,
              ingressNamespaces: network?.ingressNamespaces ?? null,
              monitoringNamespaces: network?.monitoringNamespaces ?? null,
              tls: tls ?? null,
              createdBy: actor.id,
            })
            .returning();
          await audit(tx as unknown as Database, actor, "cluster.create", input.name, { baseDomain: input.baseDomain, fleetMode: row!.fleetMode });
          return publicView(row!);
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new DomainError("conflict", `cluster ${input.name} already exists`);
        throw error;
      }
    },

    /** Changes how Fleet reaches the cluster. Takes effect on each environment's next deploy. */
    async setFleet(actor: Actor, name: string, fleet: ClusterFleetSettings): Promise<Cluster> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(clusters)
          .set({ fleetMode: fleet.mode, fleetClusterName: fleet.clusterName, fleetWorkspace: fleet.workspace, fleetClientSecretName: fleet.clientSecretName })
          .where(eq(clusters.name, name))
          .returning();
        if (!row) throw new DomainError("not_found", `cluster ${name} not found`);
        await audit(tx as unknown as Database, actor, "cluster.fleet.update", name, { ...fleet });
        return publicView(row);
      });
    },

    /** Which namespaces each environment's network policy lets in. Takes effect on each environment's next deploy. */
    async setNetwork(actor: Actor, name: string, network: ClusterNetworkSettings): Promise<Cluster> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .update(clusters)
          .set({
            ingressNamespaces: network.ingressNamespaces,
            monitoringNamespaces: network.monitoringNamespaces,
            ...(network.ingressClassName !== undefined ? { ingressClassName: network.ingressClassName } : {}),
            ...(network.loadBalancers !== undefined ? { loadBalancers: network.loadBalancers } : {}),
          })
          .where(eq(clusters.name, name))
          .returning();
        if (!row) throw new DomainError("not_found", `cluster ${name} not found`);
        await audit(tx as unknown as Database, actor, "cluster.network.update", name, { ...network });
        return publicView(row);
      });
    },

    /** HTTPS for the cluster's environment ingresses; null uses the install default. Takes effect on each environment's next deploy. */
    async setTls(actor: Actor, name: string, tls: ClusterTlsSettings | null): Promise<Cluster> {
      return db.transaction(async (tx) => {
        const [row] = await tx.update(clusters).set({ tls }).where(eq(clusters.name, name)).returning();
        if (!row) throw new DomainError("not_found", `cluster ${name} not found`);
        await audit(tx as unknown as Database, actor, "cluster.tls.update", name, { tls });
        return publicView(row);
      });
    },

    /** Prices and traits for cost-aware placement. Null rates use the company's estimate rates. */
    async setPlacement(actor: Actor, name: string, placement: { costRates: ClusterCostRates | null; traits: string[] | null }): Promise<Cluster> {
      return db.transaction(async (tx) => {
        const [row] = await tx.update(clusters).set({ costRates: placement.costRates, traits: placement.traits }).where(eq(clusters.name, name)).returning();
        if (!row) throw new DomainError("not_found", `cluster ${name} not found`);
        await audit(tx as unknown as Database, actor, "cluster.placement.update", name, { ...placement });
        return publicView(row);
      });
    },

    async listClusters(): Promise<Cluster[]> {
      const rows = await db.select().from(clusters).orderBy(clusters.name);
      return rows.map(publicView);
    },

    async getCluster(name: string): Promise<Cluster | undefined> {
      const [row] = await db.select().from(clusters).where(eq(clusters.name, name));
      return row ? publicView(row) : undefined;
    },

    /** Replaces the agent token, for rotation or after a leak. */
    async rotateToken(actor: Actor, name: string, tokenHash: string): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx.update(clusters).set({ tokenHash }).where(eq(clusters.name, name)).returning();
        if (!updated.length) throw new DomainError("not_found", `cluster ${name} not found`);
        await audit(tx as unknown as Database, actor, "cluster.rotate_token", name);
      });
    },

    async findByTokenHash(tokenHash: string): Promise<Cluster | undefined> {
      const [row] = await db.select().from(clusters).where(eq(clusters.tokenHash, tokenHash));
      return row ? publicView(row) : undefined;
    },

    /** Places an environment on a cluster. Its old status is dropped. */
    async placeEnvironment(actor: Actor, environmentId: string, clusterName: string | null): Promise<void> {
      await db.transaction(async (tx) => {
        if (clusterName) {
          const [found] = await tx.select({ name: clusters.name }).from(clusters).where(eq(clusters.name, clusterName));
          if (!found) throw new DomainError("not_found", `cluster ${clusterName} not found`);
        }
        const updated = await tx
          .update(environments)
          .set({ clusterId: clusterName })
          .where(eq(environments.id, environmentId))
          .returning();
        if (!updated.length) throw new DomainError("not_found", "environment not found");
        await tx.delete(environmentStatus).where(eq(environmentStatus.environmentId, environmentId));
        await tx.insert(auditEvents).values({
          actorType: actor.type,
          actor: actor.id,
          action: "environment.place",
          resourceType: "environment",
          resourceId: environmentId,
          decision: "allow",
          detail: { cluster: clusterName },
        });
      });
    },

    /**
     * Stores the latest status of each reported environment. A cluster can
     * only report on environments placed on it; other namespaces are ignored.
     * Returns how many entries were stored and which namespaces were ignored.
     */
    async recordReport(
      clusterName: string,
      report: { agentVersion: string; observedAt: Date; environments: ReportedEnvironment[] },
    ): Promise<{ stored: number; ignored: string[] }> {
      return db.transaction(async (tx) => {
        await tx
          .update(clusters)
          .set({ agentVersion: report.agentVersion, lastReportAt: new Date() })
          .where(eq(clusters.name, clusterName));
        const namespaces = report.environments.map((e) => e.namespace);
        const placed = namespaces.length
          ? await tx
              .select({ id: environments.id, namespace: environments.namespace })
              .from(environments)
              .where(and(eq(environments.clusterId, clusterName), inArray(environments.namespace, namespaces)))
          : [];
        const byNamespace = new Map(placed.map((p) => [p.namespace, p.id]));
        const ignored: string[] = [];
        let stored = 0;
        for (const env of report.environments) {
          const environmentId = byNamespace.get(env.namespace);
          if (!environmentId) {
            ignored.push(env.namespace);
            continue;
          }
          const values = { clusterName, phase: env.phase, report: env, observedAt: report.observedAt, receivedAt: new Date() };
          // Keep the newest observation if reports arrive out of order.
          await tx
            .insert(environmentStatus)
            .values({ environmentId, ...values })
            .onConflictDoUpdate({
              target: environmentStatus.environmentId,
              set: values,
              setWhere: or(
                isNull(environmentStatus.observedAt),
                sql`${environmentStatus.observedAt} <= ${report.observedAt.toISOString()}`,
              ),
            });
          stored++;
        }
        return { stored, ignored };
      });
    },

    /** The latest status of every environment on one cluster. */
    async statusForCluster(clusterName: string): Promise<EnvironmentStatusRow[]> {
      return db
        .select({
          environmentId: environmentStatus.environmentId,
          clusterName: environmentStatus.clusterName,
          phase: environmentStatus.phase,
          report: environmentStatus.report,
          observedAt: environmentStatus.observedAt,
          receivedAt: environmentStatus.receivedAt,
        })
        .from(environmentStatus)
        .where(eq(environmentStatus.clusterName, clusterName));
    },

    async statusForProject(projectId: string): Promise<EnvironmentStatusRow[]> {
      return db
        .select({
          environmentId: environmentStatus.environmentId,
          clusterName: environmentStatus.clusterName,
          phase: environmentStatus.phase,
          report: environmentStatus.report,
          observedAt: environmentStatus.observedAt,
          receivedAt: environmentStatus.receivedAt,
        })
        .from(environmentStatus)
        .innerJoin(environments, eq(environments.id, environmentStatus.environmentId))
        .where(eq(environments.projectId, projectId));
    },
  };
}

export type ClusterRepository = ReturnType<typeof createClusterRepository>;
