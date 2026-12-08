import { buildConnectionMap, type MapConnection } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { edgeLabel, edgeTone, formatCount, layoutMap, NODE_W, nodeDetail } from "./layout.js";

const T = "2026-12-08T10:00:00Z";
const ns = "shop-dev";
const web = { kind: "workload" as const, namespace: ns, name: "web" };
const api = { kind: "workload" as const, namespace: ns, name: "api" };
const c = (p: Partial<MapConnection> & Pick<MapConnection, "from" | "to" | "port">): MapConnection => ({
  protocol: "TCP",
  flows: 5,
  dropped: 0,
  firstSeenAt: T,
  lastSeenAt: T,
  ...p,
});

const map = buildConnectionMap(
  [
    c({ from: { kind: "workload", namespace: "kube-system", name: "traefik" }, to: web, port: 8080 }),
    c({ from: web, to: api, port: 8080 }),
    c({ from: api, to: { kind: "external", name: "api.payments.example", ip: "203.0.113.10" }, port: 443 }),
    c({ from: api, to: { kind: "external", name: "198.51.100.7", ip: "198.51.100.7" }, port: 22, flows: 0, dropped: 2 }),
  ],
  ns,
);
const layout = layoutMap(map.nodes, map.edges);
const at = (name: string) => layout.nodes.find((n) => n.name === name)!;

describe("connection map layout", () => {
  it("reads left to right: callers, the environment, destinations", () => {
    expect(at("traefik").column).toBe(0);
    expect(at("web").column).toBe(1);
    expect(at("api").column).toBe(1);
    expect(at("api.payments.example").column).toBe(2);
    expect(at("traefik").x).toBeLessThan(at("web").x);
    expect(at("web").x + NODE_W).toBeLessThan(at("api.payments.example").x);
  });

  it("draws every edge and arcs between workloads in the same column", () => {
    expect(layout.edges).toHaveLength(4);
    const inner = layout.edges.find((e) => e.from.endsWith("/web") && e.to.endsWith("/api"))!;
    const x = at("web").x + NODE_W;
    expect(inner.path.startsWith(`M ${x} `)).toBe(true);
    expect(inner.path.endsWith(`, ${x} ${at("api").y + 26}`)).toBe(true);
  });

  it("is deterministic", () => {
    expect(layoutMap(map.nodes, map.edges)).toEqual(layout);
  });

  it("labels and colours edges by what they carry", () => {
    const ssh = map.edges.find((e) => e.port === 22)!;
    expect(edgeLabel(ssh)).toBe("SSH 22");
    expect(edgeTone(ssh)).toBe("error");
    expect(edgeTone(map.edges.find((e) => e.port === 443)!)).toBe("ok");
    expect(nodeDetail(at("api.payments.example"))).toBe("203.0.113.10");
    expect(nodeDetail(at("traefik"))).toBe("kube-system");
    expect(formatCount(12_345)).toBe("12k");
  });
});
