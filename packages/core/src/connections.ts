/**
 * Connection map: turns the connections a cluster agent reports for one
 * environment (from Hubble flows) into nodes and edges, names the traffic
 * type of each edge and flags the ones worth a look. Pure, so the API, the
 * portal and the MCP server agree.
 */

export interface MapPeer {
  kind: "workload" | "external" | "cluster";
  namespace?: string | undefined;
  name: string;
  ip?: string | undefined;
  names?: string[] | undefined;
}

export interface MapConnection {
  from: MapPeer;
  to: MapPeer;
  protocol: "TCP" | "UDP" | "SCTP" | "ICMP";
  port: number;
  l7?: "http" | "dns" | undefined;
  flows: number;
  dropped: number;
  http?: { requests: number; errors4xx: number; errors5xx: number; methods?: string[] | undefined; protocol?: string | undefined } | undefined;
  dnsQueries?: string[] | undefined;
  firstSeenAt: string;
  lastSeenAt: string;
  lastDroppedAt?: string | undefined;
  lastAllowedAt?: string | undefined;
}

/**
 * Drops that stopped: traffic on this connection was allowed after the last
 * drop, so a policy change (such as the cluster's ingress or monitoring
 * namespaces) now lets it through. The 24 hour counts still include the drops.
 */
export function dropsResolved(c: Pick<MapConnection, "dropped" | "lastDroppedAt" | "lastAllowedAt">): boolean {
  if (c.dropped === 0 || !c.lastDroppedAt || !c.lastAllowedAt) return false;
  return Date.parse(c.lastAllowedAt) > Date.parse(c.lastDroppedAt);
}

export interface TrafficClass {
  /** Short id such as http, tls, ssh, postgres. */
  type: string;
  label: string;
  /** true or false when the protocol says so; null when it depends on configuration. */
  encrypted: boolean | null;
  /** True when the type comes from the port number rather than from Cilium parsing the traffic. */
  guessed: boolean;
  /** Category for colour and filtering. */
  category: "web" | "database" | "messaging" | "infrastructure" | "remote_admin" | "mail" | "directory" | "other";
}

type PortClass = Omit<TrafficClass, "guessed">;

const TCP_PORTS: Record<number, PortClass> = {
  20: { type: "ftp", label: "FTP data", encrypted: false, category: "other" },
  21: { type: "ftp", label: "FTP", encrypted: false, category: "other" },
  22: { type: "ssh", label: "SSH", encrypted: true, category: "remote_admin" },
  23: { type: "telnet", label: "Telnet", encrypted: false, category: "remote_admin" },
  25: { type: "smtp", label: "SMTP", encrypted: null, category: "mail" },
  53: { type: "dns", label: "DNS", encrypted: false, category: "infrastructure" },
  80: { type: "http", label: "HTTP", encrypted: false, category: "web" },
  110: { type: "pop3", label: "POP3", encrypted: false, category: "mail" },
  143: { type: "imap", label: "IMAP", encrypted: false, category: "mail" },
  389: { type: "ldap", label: "LDAP", encrypted: null, category: "directory" },
  443: { type: "tls", label: "HTTPS / TLS", encrypted: true, category: "web" },
  465: { type: "smtps", label: "SMTPS", encrypted: true, category: "mail" },
  587: { type: "smtp", label: "SMTP submission", encrypted: null, category: "mail" },
  636: { type: "ldaps", label: "LDAPS", encrypted: true, category: "directory" },
  993: { type: "imaps", label: "IMAPS", encrypted: true, category: "mail" },
  1433: { type: "mssql", label: "SQL Server", encrypted: null, category: "database" },
  1521: { type: "oracle", label: "Oracle DB", encrypted: null, category: "database" },
  2379: { type: "etcd", label: "etcd", encrypted: null, category: "infrastructure" },
  3306: { type: "mysql", label: "MySQL", encrypted: null, category: "database" },
  3389: { type: "rdp", label: "RDP", encrypted: null, category: "remote_admin" },
  4222: { type: "nats", label: "NATS", encrypted: null, category: "messaging" },
  5432: { type: "postgres", label: "PostgreSQL", encrypted: null, category: "database" },
  5671: { type: "amqps", label: "AMQP over TLS", encrypted: true, category: "messaging" },
  5672: { type: "amqp", label: "AMQP", encrypted: false, category: "messaging" },
  5900: { type: "vnc", label: "VNC", encrypted: false, category: "remote_admin" },
  6379: { type: "redis", label: "Redis", encrypted: null, category: "database" },
  6443: { type: "kube-api", label: "Kubernetes API", encrypted: true, category: "infrastructure" },
  8080: { type: "http", label: "HTTP", encrypted: false, category: "web" },
  8443: { type: "tls", label: "HTTPS / TLS", encrypted: true, category: "web" },
  9000: { type: "s3", label: "S3 / MinIO", encrypted: null, category: "database" },
  9042: { type: "cassandra", label: "Cassandra", encrypted: null, category: "database" },
  9092: { type: "kafka", label: "Kafka", encrypted: null, category: "messaging" },
  9093: { type: "kafka", label: "Kafka over TLS", encrypted: true, category: "messaging" },
  9200: { type: "elasticsearch", label: "Elasticsearch", encrypted: null, category: "database" },
  11211: { type: "memcached", label: "Memcached", encrypted: false, category: "database" },
  26379: { type: "redis-sentinel", label: "Redis Sentinel", encrypted: null, category: "database" },
  27017: { type: "mongodb", label: "MongoDB", encrypted: null, category: "database" },
  50051: { type: "grpc", label: "gRPC", encrypted: null, category: "web" },
};

const UDP_PORTS: Record<number, PortClass> = {
  53: { type: "dns", label: "DNS", encrypted: false, category: "infrastructure" },
  123: { type: "ntp", label: "NTP", encrypted: false, category: "infrastructure" },
  161: { type: "snmp", label: "SNMP", encrypted: false, category: "infrastructure" },
  443: { type: "quic", label: "QUIC / HTTP/3", encrypted: true, category: "web" },
  514: { type: "syslog", label: "Syslog", encrypted: false, category: "infrastructure" },
};

/** Names the kind of traffic on a connection, preferring what Cilium parsed over port numbers. */
export function classifyTraffic(c: Pick<MapConnection, "protocol" | "port" | "l7" | "http">): TrafficClass {
  if (c.l7 === "dns") return { type: "dns", label: "DNS", encrypted: false, guessed: false, category: "infrastructure" };
  if (c.l7 === "http") {
    const proto = c.http?.protocol ?? "";
    const label = proto.startsWith("HTTP/2") ? "HTTP/2" : "HTTP";
    return { type: "http", label, encrypted: false, guessed: false, category: "web" };
  }
  if (c.protocol === "ICMP") return { type: "icmp", label: "ICMP (ping)", encrypted: false, guessed: false, category: "infrastructure" };
  const known = (c.protocol === "UDP" ? UDP_PORTS : TCP_PORTS)[c.port];
  if (known) return { ...known, guessed: true };
  return { type: c.protocol.toLowerCase(), label: `${c.protocol} ${c.port}`, encrypted: null, guessed: true, category: "other" };
}

export type ConnectionFlagCode = "denied" | "plaintext_external" | "remote_admin" | "external_database" | "http_errors";

export interface ConnectionFlag {
  code: ConnectionFlagCode;
  severity: "high" | "medium" | "low";
  message: string;
}

export interface MapNode {
  id: string;
  kind: MapPeer["kind"];
  name: string;
  namespace?: string | undefined;
  ip?: string | undefined;
  names?: string[] | undefined;
  /** inside: this environment; cluster: elsewhere in the cluster; external: outside it. */
  zone: "inside" | "cluster" | "external";
  /** Has an edge into the environment from it, or out of the environment to it. */
  inbound: boolean;
  outbound: boolean;
  flagged: boolean;
}

export interface MapEdge {
  id: string;
  from: string;
  to: string;
  protocol: MapConnection["protocol"];
  port: number;
  traffic: TrafficClass;
  flows: number;
  dropped: number;
  http?: MapConnection["http"];
  dnsQueries?: string[] | undefined;
  firstSeenAt: string;
  lastSeenAt: string;
  lastDroppedAt?: string | undefined;
  /** True when traffic was allowed after the last drop: the policy was fixed. */
  dropsResolved?: boolean | undefined;
  flags: ConnectionFlag[];
}

export interface ConnectionMap {
  namespace: string;
  nodes: MapNode[];
  edges: MapEdge[];
  summary: { connections: number; peers: number; external: number; dropped: number; flagged: number };
}

export function peerId(p: MapPeer): string {
  return [p.kind, p.namespace ?? "", p.kind === "external" ? (p.ip ?? p.name) : p.name].join("/");
}

function zoneOf(p: MapPeer, namespace: string): MapNode["zone"] {
  if (p.kind === "external") return "external";
  return p.kind === "workload" && p.namespace === namespace ? "inside" : "cluster";
}

const REMOTE_ADMIN = new Set(["ssh", "telnet", "rdp", "vnc"]);

function flagsFor(c: MapConnection, traffic: TrafficClass, toZone: MapNode["zone"], fromZone: MapNode["zone"]): ConnectionFlag[] {
  const flags: ConnectionFlag[] = [];
  // Drops that stopped after a policy fix are shown on the edge (dropsResolved), not flagged.
  if (c.dropped > 0 && !dropsResolved(c)) {
    flags.push({
      code: "denied",
      severity: "high",
      message:
        toZone === "external"
          ? `Network policy dropped ${c.dropped} flows. If this destination is expected, add it under egress in launchpad.yaml.`
          : `Network policy dropped ${c.dropped} flows.`,
    });
  }
  if (REMOTE_ADMIN.has(traffic.type)) {
    flags.push({ code: "remote_admin", severity: "high", message: `${traffic.label} is a remote administration protocol; apps rarely need it.` });
  }
  const crossesBoundary = toZone === "external" || fromZone === "external";
  if (crossesBoundary && traffic.encrypted === false && traffic.type !== "dns" && traffic.type !== "icmp" && traffic.type !== "ntp") {
    flags.push({ code: "plaintext_external", severity: "medium", message: `${traffic.label} to or from outside the cluster is not encrypted.` });
  }
  if (toZone === "external" && traffic.category === "database") {
    flags.push({ code: "external_database", severity: "low", message: `Connects to a ${traffic.label} outside the cluster.` });
  }
  if (c.http && c.http.requests >= 20 && c.http.errors5xx / c.http.requests > 0.05) {
    flags.push({
      code: "http_errors",
      severity: "medium",
      message: `${Math.round((c.http.errors5xx / c.http.requests) * 100)}% of HTTP requests failed with a server error.`,
    });
  }
  return flags;
}

/** Builds the map of one environment's namespace from the agent's connections. */
export function buildConnectionMap(items: MapConnection[], namespace: string): ConnectionMap {
  const nodes = new Map<string, MapNode>();
  const edges: MapEdge[] = [];
  const node = (p: MapPeer): MapNode => {
    const id = peerId(p);
    let n = nodes.get(id);
    if (!n) {
      n = {
        id,
        kind: p.kind,
        name: p.name,
        ...(p.namespace ? { namespace: p.namespace } : {}),
        ...(p.ip ? { ip: p.ip } : {}),
        ...(p.names?.length ? { names: [...p.names] } : {}),
        zone: zoneOf(p, namespace),
        inbound: false,
        outbound: false,
        flagged: false,
      };
      nodes.set(id, n);
    } else if (p.names?.length) {
      n.names = [...new Set([...(n.names ?? []), ...p.names])].slice(0, 5);
    }
    return n;
  };
  for (const c of items) {
    const from = node(c.from);
    const to = node(c.to);
    if (from.zone !== "inside" && to.zone !== "inside") continue;
    const traffic = classifyTraffic(c);
    const flags = flagsFor(c, traffic, to.zone, from.zone);
    if (from.zone !== "inside") from.inbound = true;
    if (to.zone !== "inside") to.outbound = true;
    if (flags.length) from.flagged = to.flagged = true;
    edges.push({
      id: `${from.id}>${to.id}:${c.protocol}/${c.port}`,
      from: from.id,
      to: to.id,
      protocol: c.protocol,
      port: c.port,
      traffic,
      flows: c.flows,
      dropped: c.dropped,
      ...(c.http ? { http: c.http } : {}),
      ...(c.dnsQueries?.length ? { dnsQueries: c.dnsQueries } : {}),
      firstSeenAt: c.firstSeenAt,
      lastSeenAt: c.lastSeenAt,
      ...(c.lastDroppedAt ? { lastDroppedAt: c.lastDroppedAt } : {}),
      ...(dropsResolved(c) ? { dropsResolved: true } : {}),
      flags,
    });
  }
  const used = new Set(edges.flatMap((e) => [e.from, e.to]));
  const kept = [...nodes.values()].filter((n) => used.has(n.id));
  const zoneOrder = { inside: 0, cluster: 1, external: 2 };
  kept.sort((a, b) => zoneOrder[a.zone] - zoneOrder[b.zone] || a.name.localeCompare(b.name));
  return {
    namespace,
    nodes: kept,
    edges,
    summary: {
      connections: edges.length,
      peers: kept.filter((n) => n.zone !== "inside").length,
      external: kept.filter((n) => n.zone === "external").length,
      // Connections still being dropped; drops that stopped after a policy fix are left out.
      dropped: edges.filter((e) => e.dropped > 0 && !e.dropsResolved).length,
      flagged: edges.filter((e) => e.flags.length > 0).length,
    },
  };
}
