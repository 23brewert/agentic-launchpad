import { useState } from "react";
import { api, type Budget, costApi, type OrgUnit, type SpendSummary } from "../api.js";
import { formatDateTime, unitsManagedBy } from "../lib/model.js";
import { Link } from "../lib/router.js";
import { useSession } from "../lib/session.js";
import { describeError, EmptyState, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { CostRatesPanel } from "./CostRatesPanel.js";
import { BudgetDialog, BudgetMeter, type BudgetTarget } from "./BudgetMeter.js";
import { formatMoney, monthLabel, recentMonths } from "./spend.js";

interface Row {
  id: string;
  name: string;
  context: string;
  link?: string;
  spent: number;
  forecast: number;
  budget: Budget | null;
  target: BudgetTarget;
  canManage: boolean;
}

function SpendTable(props: {
  title: string;
  contextHead: string;
  rows: Row[];
  currency: string;
  onBudget: (row: Row) => void;
}) {
  const id = `spend-${props.title.toLowerCase().replace(/\s+/g, "-")}`;
  if (props.rows.length === 0) return null;
  return (
    <section className="panel flush" aria-labelledby={id}>
      <div className="section-head padded">
        <h2 id={id}>{props.title}</h2>
      </div>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>{props.contextHead}</th>
              <th className="num">Month to date</th>
              <th className="num">Forecast</th>
              <th>Budget</th>
              <th>
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row) => (
              <tr key={row.id}>
                <td className="strong">{row.link ? <Link to={row.link} className="strong-link">{row.name}</Link> : row.name}</td>
                <td className="muted">{row.context}</td>
                <td className="num">{formatMoney(row.spent, props.currency)}</td>
                <td className="num muted">{formatMoney(row.forecast, props.currency)}</td>
                <td className="budget-cell">
                  {row.budget ? <BudgetMeter budget={row.budget} currency={props.currency} /> : <span className="hint">No budget</span>}
                </td>
                <td className="actions">
                  {row.canManage && (
                    <button type="button" className="button button-small" onClick={() => props.onBudget(row)}>
                      {row.budget ? "Edit budget" : "Set budget"}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function rowsFor(data: SpendSummary, units: OrgUnit[], managed: Set<string> | "all") {
  const name = new Map(units.map((u) => [u.id, u.name]));
  const can = (unitId: string) => managed === "all" || managed.has(unitId);
  const unitRows = (kind: OrgUnit["kind"]): Row[] =>
    data.units
      .filter((u) => u.kind === kind)
      .map((u): Row => ({
        id: u.id,
        name: u.name,
        context: u.parentId ? (name.get(u.parentId) ?? "") : "",
        spent: u.spent,
        forecast: u.forecast,
        budget: u.budget,
        target: { scopeType: "org_unit", scopeId: u.id, name: u.name },
        canManage: can(u.id),
      }))
      .sort((a, b) => b.spent - a.spent);
  return {
    company: unitRows("company"),
    departments: unitRows("department"),
    teams: unitRows("team"),
    costCenters: data.costCenters
      .map(
        (c): Row => ({
          id: c.id,
          name: `${c.code} ${c.name}`,
          context: name.get(c.ownerUnitId) ?? "",
          spent: c.spent,
          forecast: c.forecast,
          budget: c.budget,
          target: { scopeType: "cost_center", scopeId: c.id, name: c.code },
          canManage: can(c.ownerUnitId),
        }),
      )
      .sort((a, b) => b.spent - a.spent),
    projects: data.projects
      .map(
        (p): Row => ({
          id: p.id,
          name: p.name,
          context: name.get(p.teamId) ?? "",
          link: `/projects/${p.id}`,
          spent: p.spent,
          forecast: p.forecast,
          budget: p.budget,
          target: { scopeType: "project", scopeId: p.id, name: p.name },
          canManage: can(p.teamId),
        }),
      )
      .sort((a, b) => b.spent - a.spent),
  };
}

export function SpendPage() {
  const session = useSession();
  const months = recentMonths(new Date(), 6);
  const [month, setMonth] = useState(months[0]!);
  const [editing, setEditing] = useState<Row | undefined>();
  const [collecting, setCollecting] = useState<string | undefined>();
  const [load, reload] = useLoad(async () => {
    const [summary, units] = await Promise.all([costApi.summary(month), api.orgUnits()]);
    return { summary, units: units.items };
  }, [month]);

  async function collect() {
    setCollecting("Reading OpenCost on every cluster.");
    try {
      const result = await costApi.collect();
      const failed = result.items.filter((r) => !r.ok);
      setCollecting(
        result.items.length === 0
          ? "No cluster has an OpenCost URL yet."
          : failed.length
            ? `Could not read ${failed.map((f) => `${f.cluster} (${f.error ?? "error"})`).join(", ")}.`
            : `Read ${result.items.length} cluster${result.items.length === 1 ? "" : "s"}.`,
      );
      reload();
    } catch (error) {
      setCollecting(describeError(error));
    }
  }

  const monthPicker = (
    <label className="month-picker">
      <span className="visually-hidden">Month</span>
      <select className="input" value={month} onChange={(e) => setMonth(e.target.value)}>
        {months.map((m) => (
          <option key={m} value={m}>
            {monthLabel(m)}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Govern"
        title="Spend"
        lead="Cost of every project environment from OpenCost, rolled up to teams, departments and cost centers. The forecast assumes the rest of the month runs at the same daily rate."
        actions={
          <>
            {monthPicker}
            {session.isPlatformAdmin && (
              <button type="button" className="button" onClick={() => void collect()}>
                Collect now
              </button>
            )}
          </>
        }
      />
      {collecting && (
        <p className="hint" role="status">
          {collecting}
        </p>
      )}
      {load.state === "loading" && <Loading what="spend" />}
      {load.state === "error" && <LoadError what="Spend" error={load.error} onRetry={reload} />}
      {load.state === "ready" && <SpendBody data={load.data.summary} units={load.data.units} onBudget={setEditing} />}
      <CostRatesPanel canEdit={session.isPlatformAdmin} />
      {editing && load.state === "ready" && (
        <BudgetDialog
          target={editing.target}
          budget={editing.budget}
          currency={load.data.summary.currency}
          onClose={() => setEditing(undefined)}
          onDone={() => {
            setEditing(undefined);
            reload();
          }}
        />
      )}
    </main>
  );
}

function SpendBody({ data, units, onBudget }: { data: SpendSummary; units: OrgUnit[]; onBudget: (row: Row) => void }) {
  const session = useSession();
  const rows = rowsFor(data, units, unitsManagedBy(session.bindings, units));
  const budgets = [...data.units, ...data.costCenters, ...data.projects].map((l) => l.budget).filter((b) => b !== null);
  const over = budgets.filter((b) => b.state === "over").length;
  const atRisk = budgets.filter((b) => b.state === "at_risk").length;
  const visibleSpend = data.total ?? {
    spent: data.projects.reduce((sum, p) => sum + p.spent, 0),
    forecast: data.projects.reduce((sum, p) => sum + p.forecast, 0),
  };

  if (data.units.length === 0 && data.projects.length === 0) {
    return (
      <section className="panel">
        <EmptyState title="No spend to show">You need a role on a team, department or project to see what it costs.</EmptyState>
      </section>
    );
  }

  return (
    <div className="stack">
      {!data.asOf && (
        <section className="panel">
          <EmptyState title="No costs collected yet">
            Costs appear once a platform admin sets the OpenCost URL of each cluster under Admin, Clusters. The API then reads
            OpenCost on a schedule, hourly by default.
          </EmptyState>
        </section>
      )}
      <section className="panel spend-stats" aria-label="Totals">
        <div>
          <span className="eyebrow">{data.total ? "Month to date" : "Month to date, your projects"}</span>
          <strong className="stat-value">{formatMoney(visibleSpend.spent, data.currency)}</strong>
          <span className="hint">
            Day {Math.floor(data.daysElapsed)} of {data.daysInMonth}
          </span>
        </div>
        <div>
          <span className="eyebrow">Forecast to month end</span>
          <strong className="stat-value">{formatMoney(visibleSpend.forecast, data.currency)}</strong>
          <span className="hint">Linear, from the daily rate so far</span>
        </div>
        <div>
          <span className="eyebrow">Budgets over</span>
          <strong className={`stat-value${over ? " error-text" : ""}`}>{over}</strong>
          <span className="hint">of {budgets.length} budgets you can see</span>
        </div>
        <div>
          <span className="eyebrow">Budgets at risk</span>
          <strong className="stat-value">{atRisk}</strong>
          <span className="hint">{data.asOf ? `Costs as of ${formatDateTime(data.asOf)}` : "Waiting for the first collection"}</span>
        </div>
      </section>
      <SpendTable title="Company" contextHead="" rows={rows.company} currency={data.currency} onBudget={onBudget} />
      <SpendTable title="Departments" contextHead="Company" rows={rows.departments} currency={data.currency} onBudget={onBudget} />
      <SpendTable title="Teams" contextHead="Department" rows={rows.teams} currency={data.currency} onBudget={onBudget} />
      <SpendTable title="Cost centers" contextHead="Owned by" rows={rows.costCenters} currency={data.currency} onBudget={onBudget} />
      <SpendTable title="Projects" contextHead="Team" rows={rows.projects} currency={data.currency} onBudget={onBudget} />
    </div>
  );
}
