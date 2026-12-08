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
  /** When the current version's ReplicaSet was created; runtime soak counts from here. */
  runningSince: z.iso.datetime({ offset: true }).optional(),
});
export type ServiceStatus = z.infer<typeof ServiceStatus>;

export const DependencyStatus = z.object({
  name: z.string(),
  kind: CatalogKind,
  ready: z.boolean(),
  message: z.string().optional(),
});
export type DependencyStatus = z.infer<typeof DependencyStatus>;

export const RUNTIME_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export const RuntimeSeverity = z.enum(RUNTIME_SEVERITIES);
export type RuntimeSeverity = z.infer<typeof RuntimeSeverity>;

/** Tetragon TracingPolicy events in one environment, by severity and rule. */
export const RuntimeFindings = z.object({
  source: z.string().min(1),
  /**
   * Hours of the window the sensor actually watched. Less than the window
   * after an agent restart or an outage: counts are then a lower bound.
   */
  coverageHours: z.number().min(0),
  critical: z.number().int().min(0),
  high: z.number().int().min(0),
  medium: z.number().int().min(0),
  low: z.number().int().min(0),
  rules: z
    .array(
      z.object({
        policy: z.string().min(1).max(253),
        severity: RuntimeSeverity,
        count: z.number().int().min(0),
        lastSeenAt: z.iso.datetime({ offset: true }).optional(),
      }),
    )
    .max(50),
});
export type RuntimeFindings = z.infer<typeof RuntimeFindings>;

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
  /**
   * Runtime monitoring over the last `windowHours`, when the agent reads it:
   * Tetragon findings and Hubble network policy drops. A missing part means
   * the sensor is not configured or could not be read, never "clean".
   */
  runtime: z
    .object({
      windowHours: z.number().positive(),
      findings: RuntimeFindings.optional(),
      policyDrops: z
        .object({
          source: z.string().min(1),
          coverageHours: z.number().min(0),
          ingress: z.number().int().min(0),
          egress: z.number().int().min(0),
        })
        .optional(),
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
