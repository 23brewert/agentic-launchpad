import { useState } from "react";
import { ApiError, type Budget, type BudgetScope, costApi } from "../api.js";
import { Badge, Field, FormDialog } from "../lib/ui.js";
import { BUDGET_LABEL, BUDGET_TONE, formatMoney, meterWidths, parseThresholds } from "./spend.js";

/** A bar of spend against the budget, with a tick where the forecast lands. */
export function BudgetMeter({ budget, currency }: { budget: Pick<Budget, "state" | "percentUsed" | "forecastPercent"> & Partial<Budget>; currency: string }) {
  const widths = meterWidths(budget.percentUsed, budget.forecastPercent);
  const text =
    budget.amount !== undefined
      ? `${budget.percentUsed}% of ${formatMoney(budget.amount, currency)}, forecast ${budget.forecastPercent}%`
      : `${budget.percentUsed}% used, forecast ${budget.forecastPercent}%`;
  return (
    <div className="budget">
      <div
        className={`meter meter-${budget.state}`}
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(widths.used)}
        aria-label={text}
      >
        <span className="meter-fill" style={{ width: `${widths.used}%` }} />
        {budget.forecastPercent > budget.percentUsed && (
          <span className="meter-forecast" style={{ left: `calc(${widths.forecast}% - 1px)` }} aria-hidden="true" />
        )}
      </div>
      <div className="budget-text">
        <span className="hint">{text}</span>
        <Badge tone={BUDGET_TONE[budget.state]}>{BUDGET_LABEL[budget.state]}</Badge>
      </div>
    </div>
  );
}

export interface BudgetTarget {
  scopeType: BudgetScope;
  scopeId: string;
  name: string;
}

/** Sets, changes or removes the monthly budget of an org unit, cost center or project. */
export function BudgetDialog(props: { target: BudgetTarget; budget: Budget | null; currency: string; onClose: () => void; onDone: () => void }) {
  const { target, budget } = props;
  const [amount, setAmount] = useState(budget ? String(budget.amount) : "");
  const [thresholds, setThresholds] = useState((budget?.thresholds ?? [80, 100]).join(", "));
  const [hardCap, setHardCap] = useState(budget?.hardCap ?? false);
  const [removing, setRemoving] = useState(false);
  const parsedThresholds = parseThresholds(thresholds);
  return (
    <FormDialog
      title={budget ? `Budget for ${target.name}` : `Set a budget for ${target.name}`}
      description={`A monthly amount in ${props.currency}. Spend counts everything below it. People are told when spend reaches each alert threshold.`}
      submitLabel={budget ? "Save budget" : "Set budget"}
      onClose={props.onClose}
      onSubmit={async () => {
        const value = Number(amount);
        if (!parsedThresholds) throw new ApiError(400, "invalid_request", "use whole percentages from 1 to 1000, separated by commas");
        if (budget) await costApi.updateBudget(budget.id, { amount: value, thresholds: parsedThresholds, hardCap });
        else await costApi.createBudget({ scopeType: target.scopeType, scopeId: target.scopeId, amount: value, thresholds: parsedThresholds, hardCap });
        props.onDone();
      }}
    >
      <Field label={`Monthly amount (${props.currency})`} htmlFor="budget-amount">
        <input id="budget-amount" type="number" min="0.01" step="0.01" required value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      <Field label="Alert thresholds" htmlFor="budget-thresholds" hint="Percent of the budget, separated by commas. For example 80, 100.">
        <input
          id="budget-thresholds"
          required
          aria-invalid={parsedThresholds ? undefined : true}
          value={thresholds}
          onChange={(e) => setThresholds(e.target.value)}
        />
      </Field>
      <label className="check">
        <input type="checkbox" checked={hardCap} onChange={(e) => setHardCap(e.target.checked)} />
        Hard cap: refuse deploys that would take the month over this amount
      </label>
      <p className="field-hint">
        Each deploy is estimated from its resource requests. Deploys that cost the same or less always go ahead, and a person who manages this budget can go over it with a reason.
      </p>
      {budget && (
        <p className="hint">
          <button
            type="button"
            className="link-button"
            disabled={removing}
            onClick={() => {
              setRemoving(true);
              void costApi.deleteBudget(budget.id).then(props.onDone, () => setRemoving(false));
            }}
          >
            Remove this budget
          </button>
        </p>
      )}
    </FormDialog>
  );
}
