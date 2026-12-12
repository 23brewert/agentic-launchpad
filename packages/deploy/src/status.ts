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
  /** Why pods are not ready: unschedulable, image pull, crash loop, failing health check. Reported by agents from this release. */
  podProblem: z.string().max(500).optional(),
  /** When the current version's ReplicaSet was created; runtime soak counts from here. */
  runningSince: z.iso.datetime({ offset: true }).optional(),
  /** Canary or blue-green progress, for services released with Argo Rollouts. Reported by agents from this release. */
  rollout: z
    .object({
      strategy: z.enum(["canary", "blueGreen"]),
      phase: z.string().max(40),
      message: z.string().max(500).optional(),
      step: z.number().int().min(0),
      steps: z.number().int().min(0),
      weight: z.number().int().min(0).max(100),
      paused: z.boolean(),
      aborted: z.boolean(),
      stableImage: z.string().optional(),
    })
    .optional(),
});
export type ServiceStatus = z.infer<typeof ServiceStatus>;

export const DependencyStatus = z.object({
  name: z.string(),
  kind: CatalogKind,
  ready: z.boolean(),
  message: z.string().optional(),
  /** Why the instance's pods are not ready. */
  podProblem: z.string().max(500).optional(),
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

/** One end of a connection, as Cilium identifies it. */
export const ConnectionPeer = z.object({
  /** workload: a pod's controller in any namespace; external: outside the cluster; cluster: node, API server and other reserved identities. */
  kind: z.enum(["workload", "external", "cluster"]),
  namespace: z.string().max(63).optional(),
  name: z.string().min(1).max(253),
  ip: z.string().max(45).optional(),
  /** DNS names Cilium saw for an external address. */
  names: z.array(z.string().max(253)).max(5).optional(),
});
export type ConnectionPeer = z.infer<typeof ConnectionPeer>;

/** Traffic from one peer to another on one port over the last 24 hours. */
export const Connection = z.object({
  from: ConnectionPeer,
  to: ConnectionPeer,
  protocol: z.enum(["TCP", "UDP", "SCTP", "ICMP"]),
  port: z.number().int().min(0).max(65535),
  /** Set when Cilium's proxy parsed the traffic. */
  l7: z.enum(["http", "dns"]).optional(),
  flows: z.number().int().min(0),
  /** Flows network policy denied. */
  dropped: z.number().int().min(0),
  http: z
    .object({
      requests: z.number().int().min(0),
      errors4xx: z.number().int().min(0),
      errors5xx: z.number().int().min(0),
      methods: z.array(z.string().max(16)).max(8).optional(),
      protocol: z.string().max(16).optional(),
    })
    .optional(),
  dnsQueries: z.array(z.string().max(253)).max(10).optional(),
  firstSeenAt: z.iso.datetime({ offset: true }),
  lastSeenAt: z.iso.datetime({ offset: true }),
  /** Last dropped and last allowed flow; allowed after the last drop means the policy was fixed. */
  lastDroppedAt: z.iso.datetime({ offset: true }).optional(),
  lastAllowedAt: z.iso.datetime({ offset: true }).optional(),
});
export type Connection = z.infer<typeof Connection>;

export const EnvironmentConnections = z.object({
  source: z.string().min(1),
  coverageHours: z.number().min(0),
  /** False when the agent lost its stream to Hubble Relay: the map may be stale. */
  live: z.boolean(),
  /** More connections than the report carries; the busiest and the dropped are kept. */
  truncated: z.boolean(),
  items: z.array(Connection).max(300),
});
export type EnvironmentConnections = z.infer<typeof EnvironmentConnections>;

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
   * Sync state of each declared secret (its ExternalSecret). A secret that is
   * not ready usually means the value is missing from the store.
   */
  secrets: z
    .array(
      z.object({
        name: z.string().min(1).max(253),
        ready: z.boolean(),
        reason: z.string().max(100).optional(),
        message: z.string().max(1000).optional(),
      }),
    )
    .max(200)
    .optional(),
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
  /**
   * Connection map from Hubble Relay: who talks to whom, on which port and
   * protocol, and what policy dropped. Absent when the agent does not read flows.
   */
  connections: EnvironmentConnections.optional(),
});
export type EnvironmentStatus = z.infer<typeof EnvironmentStatus>;

/**
 * Capacity figures for one resource. CPU is in millicores, memory and storage
 * in bytes, pods and extended resources (nvidia.com/gpu) in units. `used` is
 * absent when nothing measured it.
 */
const Amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const ResourceFigures = z.object({
  capacity: Amount,
  allocatable: Amount,
  requested: Amount,
  limits: Amount,
  used: Amount.optional(),
});
export type ResourceFigures = z.infer<typeof ResourceFigures>;
const ResourceName = z.string().min(1).max(253);
export const ResourceMap = z.record(ResourceName, ResourceFigures);
export type ResourceMap = z.infer<typeof ResourceMap>;

export const CAPACITY_SOURCES = ["requests-only", "metrics-server", "prometheus"] as const;

export const NodeCapacity = z.object({
  name: z.string().max(253),
  pool: z.string().max(253),
  ready: z.boolean(),
  schedulable: z.boolean(),
  pressure: z.array(z.string().max(64)).max(8),
  kubeletVersion: z.string().max(128),
  pods: z.number().int().min(0),
  resources: ResourceMap,
});
export type NodeCapacity = z.infer<typeof NodeCapacity>;

export const PoolCapacity = z.object({
  name: z.string().max(253),
  nodes: z.number().int().min(0),
  readyNodes: z.number().int().min(0),
  cordonedNodes: z.number().int().min(0),
  resources: ResourceMap,
  /** Allocatable of the pool's largest ready node, for the N+1 check. */
  largestNode: z.record(ResourceName, Amount),
});
export type PoolCapacity = z.infer<typeof PoolCapacity>;

export const StorageClassCapacity = z.object({
  name: z.string().max(253),
  provisioner: z.string().max(253),
  default: z.boolean(),
  claims: z.number().int().min(0),
  pendingClaims: z.number().int().min(0),
  requested: Amount,
  bound: Amount,
  /** Free space in the backing pool, from CSIStorageCapacity or Longhorn. */
  available: Amount.optional(),
  backendCapacity: Amount.optional(),
  /** Measured fill from kubelet volume stats (Prometheus only). */
  used: Amount.optional(),
  backendSource: z.string().max(64).optional(),
});
export type StorageClassCapacity = z.infer<typeof StorageClassCapacity>;

export const TierQuota = z.object({
  tier: z.string().max(32),
  environments: z.number().int().min(0),
  asleep: z.number().int().min(0),
  hard: z.record(ResourceName, Amount),
});
export type TierQuota = z.infer<typeof TierQuota>;

export const ClusterCapacity = z.object({
  observedAt: z.iso.datetime({ offset: true }),
  source: z.enum(CAPACITY_SOURCES),
  poolLabel: z.string().max(512),
  totals: ResourceMap,
  nodes: z.array(NodeCapacity).max(500),
  nodesTruncated: z.boolean().optional(),
  pools: z.array(PoolCapacity).max(200),
  storageClasses: z.array(StorageClassCapacity).max(100),
  quota: z.array(TierQuota).max(16),
  pending: z.object({
    total: z.number().int().min(0),
    byReason: z.record(z.string().max(253), z.number().int().min(0)),
    byNamespace: z.record(z.string().max(63), z.number().int().min(0)),
  }),
  warnings: z.array(z.string().max(1024)).max(50).optional(),
});
export type ClusterCapacity = z.infer<typeof ClusterCapacity>;

export const ComponentHealth = z.object({
  name: z.string().max(253),
  namespace: z.string().max(63).optional(),
  installed: z.boolean(),
  ready: z.boolean(),
  version: z.string().max(128).optional(),
  message: z.string().max(2048).optional(),
});
export type ComponentHealth = z.infer<typeof ComponentHealth>;

export const ClusterComponents = z.object({
  observedAt: z.iso.datetime({ offset: true }),
  kubernetesVersion: z.string().max(128),
  distribution: z.string().max(32),
  components: z.array(ComponentHealth).max(100),
  /** Group/versions the API server serves, so deploys can check for operators. */
  apis: z.array(z.string().max(253)).max(1000).optional(),
  /** Fleet GitRepos on this cluster, when Fleet's manager runs on it. */
  gitRepos: z
    .array(
      z.object({
        namespace: z.string().max(253),
        name: z.string().max(253),
        repo: z.string().max(2048),
        branch: z.string().max(255).optional(),
        paths: z.array(z.string().max(1024)).max(100).optional(),
        ready: z.boolean(),
        message: z.string().max(1024).optional(),
        /** The commit Fleet last fetched. */
        commit: z.string().max(64).optional(),
      }),
    )
    .max(100)
    .optional(),
  /** IngressClasses and their controllers, so a deploy can check the class it renders. */
  ingressClasses: z
    .array(z.object({ name: z.string().max(253), controller: z.string().max(253), default: z.boolean().optional() }))
    .max(50)
    .optional(),
});
export type ClusterComponents = z.infer<typeof ClusterComponents>;

export const ClusterStatusReport = z.object({
  cluster: z.string().min(1),
  agentVersion: z.string(),
  observedAt: z.iso.datetime({ offset: true }),
  environments: z.array(EnvironmentStatus),
  /** Sent every capacity interval (5 minutes by default), not every sync. */
  capacity: ClusterCapacity.optional(),
  components: ClusterComponents.optional(),
});
export type ClusterStatusReport = z.infer<typeof ClusterStatusReport>;
