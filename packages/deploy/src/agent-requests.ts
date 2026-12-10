import { z } from "zod";

/**
 * Work the control plane asks a cluster agent for, and what the agent sends
 * back. The agent re-checks every request on its side: it reads logs only in
 * namespaces Launchpad manages, and caps how much it returns.
 */

/** Most log lines the agent returns per container. */
export const MAX_LOG_LINES = 2000;
/** Most pods the agent reads logs from in one request. */
export const MAX_LOG_PODS = 20;

export const LogsRequest = z
  .object({
    namespace: z.string().min(1).max(63),
    /** A service from launchpad.yaml. Left out, every pod in the namespace, dependencies included. */
    service: z.string().min(1).max(63).optional(),
    /** One pod by name. */
    pod: z.string().min(1).max(253).optional(),
    tailLines: z.number().int().min(1).max(MAX_LOG_LINES).default(200),
    /** Only lines newer than this many seconds. Used to follow logs. */
    sinceSeconds: z.number().int().min(1).max(7 * 86_400).optional(),
    /** The previous container instance: what a crashed container printed before it restarted. */
    previous: z.boolean().default(false),
  })
  .strict();
export type LogsRequest = z.infer<typeof LogsRequest>;

export const LogLine = z.object({
  /** RFC 3339 time Kubernetes recorded, when it has one. */
  time: z.string().optional(),
  text: z.string(),
});

export const ContainerLogs = z.object({
  name: z.string(),
  ready: z.boolean().optional(),
  restarts: z.number().int().optional(),
  /** Why the last instance ended, for example OOMKilled or Error. */
  lastTermination: z.string().optional(),
  /** Waiting reason, for example CrashLoopBackOff or ImagePullBackOff. */
  waiting: z.string().optional(),
  lines: z.array(LogLine),
  truncated: z.boolean().default(false),
  /** Why no logs could be read, for example no previous instance. */
  error: z.string().optional(),
});

export const PodLogs = z.object({
  name: z.string(),
  phase: z.string(),
  service: z.string().optional(),
  node: z.string().optional(),
  startedAt: z.string().optional(),
  containers: z.array(ContainerLogs),
});

export const KubeEvent = z.object({
  type: z.string(),
  reason: z.string(),
  message: z.string(),
  /** Kind/name of what the event is about, for example Pod/api-7d9c-x2. */
  object: z.string(),
  count: z.number().int().optional(),
  lastSeen: z.string().optional(),
});

export const LogsResult = z.object({
  namespace: z.string(),
  pods: z.array(PodLogs),
  /** Recent warning and normal events in the namespace, newest first. */
  events: z.array(KubeEvent).default([]),
  collectedAt: z.string(),
});
export type LogsResult = z.infer<typeof LogsResult>;
export type PodLogs = z.infer<typeof PodLogs>;
export type KubeEvent = z.infer<typeof KubeEvent>;
