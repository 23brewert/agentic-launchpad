import type { MapEdge, MapNode } from "@launchpad/core";

/**
 * Lays the connection map out in three columns, read left to right like the
 * traffic: who calls in, the environment's own workloads, and what they call
 * out to. Deterministic, so the map does not jump between refreshes.
 */

export const NODE_W = 200;
export const NODE_H = 52;
const ROW_GAP = 18;
const COL_GAP = 150;
const PAD = 24;
/** Room on the right of the middle column for arcs between the environment's own workloads. */
const ARC_ROOM = 70;

export interface PlacedNode extends MapNode {
  x: number;
  y: number;
  column: 0 | 1 | 2;
}

export interface PlacedEdge extends MapEdge {
  path: string;
  labelX: number;
  labelY: number;
  /** Arcs between the environment's own workloads bunch up, so their labels show only for a selected box. */
  labelAlways: boolean;
}

export interface Layout {
  width: number;
  height: number;
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  columns: { x: number; title: string }[];
}

function column(n: MapNode): 0 | 1 | 2 {
  if (n.zone === "inside") return 1;
  return n.inbound && !n.outbound ? 0 : 2;
}

export function layoutMap(nodes: MapNode[], edges: MapEdge[]): Layout {
  const cols: MapNode[][] = [[], [], []];
  for (const n of nodes) cols[column(n)]!.push(n);
  const order = (a: MapNode, b: MapNode) =>
    (a.zone === b.zone ? 0 : a.zone === "cluster" ? -1 : 1) || a.name.localeCompare(b.name);
  cols.forEach((c) => c.sort(order));

  const colX = [PAD, PAD + NODE_W + COL_GAP, PAD + 2 * (NODE_W + COL_GAP) + ARC_ROOM];
  const tallest = Math.max(1, ...cols.map((c) => c.length));
  const height = PAD * 2 + 28 + tallest * NODE_H + (tallest - 1) * ROW_GAP;
  const placed = new Map<string, PlacedNode>();
  cols.forEach((list, ci) => {
    const total = list.length * NODE_H + Math.max(0, list.length - 1) * ROW_GAP;
    const top = PAD + 28 + (height - PAD * 2 - 28 - total) / 2;
    list.forEach((n, i) => {
      placed.set(n.id, { ...n, column: ci as 0 | 1 | 2, x: colX[ci]!, y: top + i * (NODE_H + ROW_GAP) });
    });
  });

  const placedEdges: PlacedEdge[] = [];
  // Labels sit beside the outer column's box, stacked when one box has several edges.
  const labelsAt = new Map<string, number>();
  for (const e of edges) {
    const a = placed.get(e.from);
    const b = placed.get(e.to);
    if (!a || !b) continue;
    const ay = a.y + NODE_H / 2;
    const by = b.y + NODE_H / 2;
    let path: string;
    let labelX: number;
    let labelY: number;
    if (a.column === b.column) {
      // Same column: an arc out to the right and back.
      const x = a.x + NODE_W;
      const bulge = x + 40 + Math.min(Math.abs(by - ay) / 4, ARC_ROOM);
      path = `M ${x} ${ay} C ${bulge} ${ay}, ${bulge} ${by}, ${x} ${by}`;
      labelX = x + (bulge - x) * 0.75;
      labelY = (ay + by) / 2;
      placedEdges.push({ ...e, path, labelX, labelY, labelAlways: false });
      continue;
    } else {
      const forward = b.x > a.x;
      const x1 = forward ? a.x + NODE_W : a.x;
      const x2 = forward ? b.x : b.x + NODE_W;
      const mid = (x1 + x2) / 2;
      path = `M ${x1} ${ay} C ${mid} ${ay}, ${mid} ${by}, ${x2} ${by}`;
      // The end in the outer column: the target on the right, the caller on the left.
      const outer = b.column === 1 ? a : b;
      const outerX = outer === a ? x1 : x2;
      const stacked = labelsAt.get(outer.id) ?? 0;
      labelsAt.set(outer.id, stacked + 1);
      labelX = outerX + (outer.column === 2 ? -60 : 60);
      labelY = outer.y + NODE_H / 2 + stacked * 13;
    }
    placedEdges.push({ ...e, path, labelX, labelY, labelAlways: true });
  }

  return {
    width: colX[2]! + NODE_W + PAD,
    height,
    nodes: [...placed.values()],
    edges: placedEdges,
    columns: [
      { x: colX[0]! + NODE_W / 2, title: "Calls in" },
      { x: colX[1]! + NODE_W / 2, title: "This environment" },
      { x: colX[2]! + NODE_W / 2, title: "Calls out to" },
    ],
  };
}

/** The node's second line: namespace, address or what it is. */
export function nodeDetail(n: MapNode): string {
  if (n.kind === "external") return n.ip && n.ip !== n.name ? n.ip : n.names?.[1] ?? "Outside the cluster";
  if (n.kind === "cluster") return "Cluster";
  return n.zone === "inside" ? "Workload" : (n.namespace ?? "Workload");
}

/** Short label on an edge, for example "PostgreSQL 5432" or "HTTP 8080". */
export function edgeLabel(e: MapEdge): string {
  if (e.traffic.type === "icmp") return "ICMP";
  return e.traffic.label.endsWith(String(e.port)) ? e.traffic.label : `${e.traffic.label} ${e.port}`;
}

export function edgeTone(e: MapEdge): "error" | "warn" | "ok" {
  if (e.dropped > 0 && !e.dropsResolved) return "error";
  return e.flags.length > 0 ? "warn" : "ok";
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
