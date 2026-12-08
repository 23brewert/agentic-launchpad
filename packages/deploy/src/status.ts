import { z } from "zod";
import { EnvironmentTier } from "@launchpad/core";
import { CatalogKind } from "./spec.js";

/**
 * What the cluster agent posts to POST /api/v1/clusters/:cluster/status every
 * sync. Mirrors Report in agents/cluster-agent/internal/status.
 */
export const ENVIRONMENT_PHASES = ["ready", "progressing", "degraded"] as const;
export const EnvironmentPhase = z.enum(ENVIRONMENT_PHASES);
export type EnvironmentPhase = z.infer<typeof EnvironmentPhase>;

export const ServiceStatus = z.object({
  name: z.string(),
  image: z.string(),
  desiredReplicas: z.number().int().min(0),
  readyReplicas: z.number().int().min(0),
  ready: z.boolean(),
  failed: z.boolean(),
  message: z.string().optional(),
});
export type ServiceStatus = z.infer<typeof ServiceStatus>;

export const DependencyStatus = z.object({
  name: z.string(),
  kind: CatalogKind,
  ready: z.boolean(),
  message: z.string().optional(),
});
export type DependencyStatus = z.infer<typeof DependencyStatus>;

export const EnvironmentStatus = z.object({
  namespace: z.string(),
  project: z.string(),
  tier: EnvironmentTier,
  phase: EnvironmentPhase,
  /** Public URL of each exposed service, read from its Ingress. */
  urls: z.record(z.string(), z.string()),
  services: z.array(ServiceStatus),
  dependencies: z.array(DependencyStatus),
  /**
   * Inbound traffic, when the agent can see it (Hubble flows or ingress
   * metrics). Absent means unknown, never "no traffic": idle teardown only
   * acts on environments that report it.
   */
  traffic: z
    .object({
      /** Where the numbers come from, for example hubble or ingress-nginx. */
      source: z.string().min(1),
      lastRequestAt: z.iso.datetime({ offset: true }).optional(),
      requests24h: z.number().int().min(0).optional(),
    })
    .optional(),
});
export type EnvironmentStatus = z.infer<typeof EnvironmentStatus>;

export const ClusterStatusReport = z.object({
  cluster: z.string().min(1),
  agentVersion: z.string(),
  observedAt: z.iso.datetime({ offset: true }),
  environments: z.array(EnvironmentStatus),
});
export type ClusterStatusReport = z.infer<typeof ClusterStatusReport>;
