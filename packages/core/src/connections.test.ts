import { describe, expect, it } from "vitest";
import { buildConnectionMap, classifyTraffic, type MapConnection } from "./connections.js";

const T = "2026-12-08T10:00:00Z";
const ns = "shop-dev";
const web = { kind: "workload" as const, namespace: ns, name: "web" };
const api = { kind: "workload" as const, namespace: ns, name: "api" };

function conn(partial: Partial<MapConnection> & Pick<MapConnection, "from" | "to" | "port">): MapConnection {
  return { protocol: "TCP", flows: 10, dropped: 0, firstSeenAt: T, lastSeenAt: T, ...partial };
}

describe("classifyTraffic", () => {
  it("prefers what Cilium parsed over the port", () => {
    expect(classifyTraffic({ protocol: "TCP", port: 9999, l7: "http", http: { requests: 1, errors4xx: 0, errors5xx: 0, protocol: "HTTP/2" } })).toMatchObject({
      type: "http",
      label: "HTTP/2",
      guessed: false,
    });
    expect(classifyTraffic({ protocol: "UDP", port: 53, l7: "dns" })).toMatchObject({ type: "dns", guessed: false });
  });

  it("names well-known ports and marks the guess", () => {
    expect(classifyTraffic({ protocol: "TCP", port: 22 })).toMatchObject({ type: "ssh", category: "remote_admin", guessed: true });
    expect(classifyTraffic({ protocol: "TCP", port: 5432 })).toMatchObject({ type: "postgres", category: "database" });
    expect(classifyTraffic({ protocol: "UDP", port: 443 })).toMatchObject({ type: "quic", encrypted: true });
    expect(classifyTraffic({ protocol: "TCP", port: 31337 })).toMatchObject({ type: "tcp", label: "TCP 31337", category: "other" });
  });
});

describe("buildConnectionMap", () => {
  const map = buildConnectionMap(
    [
      conn({ from: { kind: "workload", namespace: "kube-system", name: "traefik" }, to: web, port: 8080 }),
      conn({ from: web, to: api, port: 8080 }),
      conn({ from: api, to: { kind: "workload", namespace: ns, name: "db" }, port: 5432 }),
      conn({ from: api, to: { kind: "external", name: "api.payments.example", ip: "203.0.113.10", names: ["api.payments.example"] }, port: 443 }),
      conn({ from: api, to: { kind: "external", name: "198.51.100.7", ip: "198.51.100.7" }, port: 22, flows: 0, dropped: 3 }),
      conn({ from: api, to: { kind: "external", name: "203.0.113.50", ip: "203.0.113.50" }, port: 80 }),
      conn({ from: api, to: { kind: "external", name: "db.example.net", ip: "203.0.113.60" }, port: 5432 }),
      conn({ from: { kind: "workload", namespace: "other", name: "x" }, to: { kind: "workload", namespace: "other", name: "y" }, port: 80 }),
    ],
    ns,
  );

  it("places peers inside, elsewhere in the cluster or outside it", () => {
    const zones = Object.fromEntries(map.nodes.map((n) => [n.name, n.zone]));
    expect(zones).toMatchObject({ web: "inside", api: "inside", db: "inside", traefik: "cluster", "api.payments.example": "external" });
    expect(map.nodes.find((n) => n.name === "traefik")).toMatchObject({ inbound: true, outbound: false });
    expect(map.nodes.some((n) => n.name === "x")).toBe(false);
    expect(map.summary).toMatchObject({ connections: 7, external: 4, dropped: 1 });
  });

  it("flags dropped, remote admin, plaintext and external database traffic", () => {
    const flags = (port: number, ip?: string) =>
      map.edges.find((e) => e.port === port && (!ip || e.to.includes(ip)))!.flags.map((f) => f.code);
    expect(flags(22)).toEqual(["denied", "remote_admin"]);
    expect(flags(80, "203.0.113.50")).toEqual(["plaintext_external"]);
    expect(flags(5432, "203.0.113.60")).toEqual(["external_database"]);
    expect(flags(443)).toEqual([]);
    expect(map.edges.find((e) => e.to.endsWith("/db"))!.flags).toEqual([]);
  });

  it("flags a high server error rate", () => {
    const m = buildConnectionMap([conn({ from: web, to: api, port: 8080, l7: "http", http: { requests: 100, errors4xx: 0, errors5xx: 10 } })], ns);
    expect(m.edges[0]!.flags.map((f) => f.code)).toEqual(["http_errors"]);
  });
});

describe("drops that stopped", () => {
  const traefik = { kind: "workload" as const, namespace: "traefik", name: "traefik" };
  it("does not flag a connection allowed after its last drop", () => {
    const m = buildConnectionMap(
      [
        conn({ from: traefik, to: web, port: 8080, dropped: 4, lastDroppedAt: "2026-12-08T08:00:00Z", lastAllowedAt: "2026-12-08T09:30:00Z" }),
        conn({ from: api, to: web, port: 9090, flows: 0, dropped: 2, lastDroppedAt: "2026-12-08T09:00:00Z" }),
      ],
      ns,
    );
    const fixed = m.edges.find((e) => e.port === 8080)!;
    expect(fixed.dropsResolved).toBe(true);
    expect(fixed.flags).toEqual([]);
    expect(m.edges.find((e) => e.port === 9090)!.flags.map((f) => f.code)).toEqual(["denied"]);
    expect(m.summary.dropped).toBe(1);
  });

  it("keeps flagging when drops came after the last allowed flow", () => {
    const m = buildConnectionMap([conn({ from: traefik, to: web, port: 8080, dropped: 1, lastDroppedAt: "2026-12-08T09:30:00Z", lastAllowedAt: "2026-12-08T09:00:00Z" })], ns);
    expect(m.edges[0]!.dropsResolved).toBeUndefined();
    expect(m.edges[0]!.flags.map((f) => f.code)).toEqual(["denied"]);
  });
});
