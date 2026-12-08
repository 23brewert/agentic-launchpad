import { ENVIRONMENT_TIERS } from "@launchpad/core";
import { ApiError, costApi } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { LoadError, Loading, useLoad } from "../lib/ui.js";
import { BudgetMeter } from "./BudgetMeter.js";
import { formatMoney } from "./spend.js";

const KIND_LABEL: Record<string, string> = {
  project: "This project",
  team: "Team",
  department: "Department",
  company: "Company",
  cost_center: "Cost center",
};

/** This month's spend for one project, and the budgets that govern it. */
export function ProjectSpendPanel({ projectId }: { projectId: string }) {
  const [load, reload] = useLoad(
    () =>
      costApi.project(projectId).catch((error: unknown) => {
        // Servers without the spend routes, or callers who cannot read costs, get no panel.
        if (error instanceof ApiError && (error.status === 404 || error.status === 403)) return undefined;
        throw error;
      }),
    [projectId],
  );
  if (load.state === "loading") return <Loading what="spend" />;
  if (load.state === "error") return <LoadError what="Spend" error={load.error} onRetry={reload} />;
  const data = load.data;
  if (!data) return null;
  const tiers = ENVIRONMENT_TIERS.filter((tier) => data.byTier[tier] !== undefined);

  return (
    <section className="panel stack-tight" aria-labelledby="spend-title">
      <div className="section-head">
        <div>
          <h2 id="spend-title">Spend this month</h2>
          <p className="hint">
            From OpenCost{data.asOf ? `, as of ${formatDateTime(data.asOf)}` : ""}. The forecast assumes the rest of the month runs at the
            same daily rate.
          </p>
        </div>
      </div>
      {data.spent === 0 && data.daily.length === 0 ? (
        <p className="hint">No costs collected for this project this month yet.</p>
      ) : (
        <dl className="spend-facts">
          <div>
            <dt>Month to date</dt>
            <dd className="strong">{formatMoney(data.spent, data.currency)}</dd>
          </div>
          <div>
            <dt>Forecast</dt>
            <dd>{formatMoney(data.forecast, data.currency)}</dd>
          </div>
          {tiers.map((tier) => (
            <div key={tier}>
              <dt>{tier}</dt>
              <dd>{formatMoney(data.byTier[tier]!, data.currency)}</dd>
            </div>
          ))}
        </dl>
      )}
      {data.budgets.length > 0 && (
        <div className="table-scroll">
          <table className="table compact">
            <thead>
              <tr>
                <th>Budget</th>
                <th>Applies through</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.budgets.map((b) => (
                <tr key={`${b.scopeType}:${b.scopeId}`}>
                  <td className="strong">{b.name}</td>
                  <td className="muted">{KIND_LABEL[b.kind] ?? b.kind}</td>
                  <td className="budget-cell">
                    <BudgetMeter budget={b} currency={data.currency} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
