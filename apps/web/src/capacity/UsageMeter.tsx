import { Badge } from "../lib/ui.js";
import { type Figures, formatAmount, levelTone, usage } from "./capacity.js";

/**
 * Requested share of allocatable as the bar, with a tick where actual use is.
 * Colors follow the warning and critical levels; the text says the same for
 * screen readers and color-blind users.
 */
export function UsageMeter(props: { resource: string; figures: Figures | undefined; warning?: number; critical?: number; compact?: boolean }) {
  const { figures, resource } = props;
  if (!figures || figures.allocatable <= 0) return <span className="muted">No data</span>;
  const u = usage(figures);
  const tone = levelTone(u.requested, props.warning, props.critical);
  const fill = Math.min(u.requested ?? 0, 100);
  const text =
    `${u.requested ?? 0}% requested` +
    (u.used !== undefined ? `, ${u.used}% used` : "") +
    (props.compact ? "" : ` of ${formatAmount(resource, figures.allocatable)}`);
  return (
    <div className="usage">
      <div className={`meter meter-${tone}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fill)} aria-label={`${resource}: ${text}`}>
        <span className="meter-fill" style={{ width: `${fill}%` }} />
        {u.used !== undefined && <span className="meter-forecast" style={{ left: `calc(${Math.min(u.used, 100)}% - 1px)` }} aria-hidden="true" />}
      </div>
      <span className="hint nowrap">{text}</span>
    </div>
  );
}

/** A percentage with its tone, for tables where a bar would be too much. */
export function PercentBadge({ pct, warning, critical }: { pct: number | undefined; warning?: number; critical?: number }) {
  if (pct === undefined) return <span className="muted">n/a</span>;
  return <Badge tone={levelTone(pct, warning, critical)}>{pct}%</Badge>;
}
