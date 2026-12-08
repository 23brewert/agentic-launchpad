import { type HistorySeries, formatAmount } from "./capacity.js";

const W = 640;
const H = 200;
const PAD = { left: 36, right: 12, top: 10, bottom: 22 };

/**
 * Requested (solid) and used (dashed) share of allocatable over time, the
 * critical level as a dotted line. The caption carries the same numbers and
 * the forecast.
 */
export function TrendChart({ series, title }: { series: HistorySeries; title: string }) {
  const pts = series.points
    .filter((p) => p.allocatable > 0)
    .map((p) => ({ t: new Date(p.at).getTime(), req: (p.requested / p.allocatable) * 100, used: p.used === null ? undefined : (p.used / p.allocatable) * 100 }));
  if (pts.length < 2) return <p className="muted">Not enough samples yet. Trends fill in as the agent reports.</p>;
  const t0 = pts[0]!.t;
  const t1 = pts.at(-1)!.t;
  const span = Math.max(t1 - t0, 1);
  const x = (t: number) => PAD.left + ((t - t0) / span) * (W - PAD.left - PAD.right);
  const y = (pct: number) => PAD.top + (1 - Math.min(Math.max(pct, 0), 110) / 110) * (H - PAD.top - PAD.bottom);
  const path = (vals: { t: number; v: number | undefined }[]) =>
    vals
      .filter((p) => p.v !== undefined)
      .map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v!).toFixed(1)}`)
      .join(" ");
  const last = pts.at(-1)!;
  const latest = series.points.at(-1)!;
  const days = series.forecast.days;
  const summary =
    `${title}: ${Math.round(last.req)}% requested now` +
    (last.used !== undefined ? `, ${Math.round(last.used)}% used` : "") +
    `. ${days !== null ? `At this rate it reaches ${series.forecast.criticalPct}% in about ${Math.round(days)} days.` : series.forecast.enoughHistory ? "No upward trend toward the critical level." : "A forecast needs 14 days of history."}`;
  return (
    <figure className="stack-tight">
      <svg className="trend" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary}>
        {[0, 25, 50, 75, 100].map((g) => (
          <g key={g}>
            <line className="trend-grid" x1={PAD.left} x2={W - PAD.right} y1={y(g)} y2={y(g)} />
            <text x={PAD.left - 6} y={y(g) + 4} textAnchor="end" fill="currentColor">
              {g}%
            </text>
          </g>
        ))}
        <line className="trend-limit" x1={PAD.left} x2={W - PAD.right} y1={y(series.forecast.criticalPct)} y2={y(series.forecast.criticalPct)} />
        <path className="trend-requested" d={path(pts.map((p) => ({ t: p.t, v: p.req })))} />
        <path className="trend-used" d={path(pts.map((p) => ({ t: p.t, v: p.used })))} />
        <text x={PAD.left} y={H - 6} fill="currentColor">
          {new Date(t0).toLocaleDateString()}
        </text>
        <text x={W - PAD.right} y={H - 6} textAnchor="end" fill="currentColor">
          {new Date(t1).toLocaleDateString()}
        </text>
      </svg>
      <figcaption className="hint">
        {summary} Allocatable now {formatAmount(series.resource, latest.allocatable)}. Solid: requested. Dashed: used. Dotted: critical level.
      </figcaption>
    </figure>
  );
}
