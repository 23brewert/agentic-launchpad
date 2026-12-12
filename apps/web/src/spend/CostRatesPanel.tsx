import { useState } from "react";
import { costRatesApi } from "../api.js";
import { Field, FormDialog, LoadError, Loading, useLoad } from "../lib/ui.js";

/** The prices deploy estimates and hard-capped budgets use. */
export function CostRatesPanel({ canEdit }: { canEdit: boolean }) {
  const [load, reload] = useLoad(() => costRatesApi.get());
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ cpuCoreHour: "", memoryGiBHour: "", storageGiBMonth: "" });
  if (load.state === "loading") return <Loading what="estimate rates" />;
  if (load.state === "error") return <LoadError what="Estimate rates" error={load.error} onRetry={reload} />;
  const r = load.data;
  const monthly = (hourly: number) => (hourly * r.hoursPerMonth).toFixed(2);
  return (
    <section className="panel stack-tight" aria-labelledby="rates-title">
      <div className="section-head">
        <div>
          <h2 id="rates-title">Estimate rates</h2>
          <p className="hint">
            Each deploy is priced from its resource requests, replicas and storage before it runs. Budgets with a hard cap refuse deploys whose increase would take the month over.
            {r.custom ? "" : " These are OpenCost's default on-demand prices; set your own to match your clusters."}
          </p>
        </div>
        {canEdit && (
          <button
            type="button"
            className="button button-small"
            onClick={() => {
              setDraft({ cpuCoreHour: String(r.cpuCoreHour), memoryGiBHour: String(r.memoryGiBHour), storageGiBMonth: String(r.storageGiBMonth) });
              setEditing(true);
            }}
          >
            Edit rates
          </button>
        )}
      </div>
      <dl className="definitions">
        <div>
          <dt>CPU core</dt>
          <dd>
            {r.currency} {r.cpuCoreHour} an hour, {monthly(r.cpuCoreHour)} a month
          </dd>
        </div>
        <div>
          <dt>Memory, GiB</dt>
          <dd>
            {r.currency} {r.memoryGiBHour} an hour, {monthly(r.memoryGiBHour)} a month
          </dd>
        </div>
        <div>
          <dt>Storage, GiB</dt>
          <dd>
            {r.currency} {r.storageGiBMonth} a month
          </dd>
        </div>
      </dl>
      {editing && (
        <FormDialog
          title="Estimate rates"
          description={`Prices in ${r.currency}. Use what your clusters cost per unit, for example from OpenCost's pricing or your cloud bill.`}
          submitLabel="Save rates"
          onClose={() => setEditing(false)}
          onSubmit={async () => {
            await costRatesApi.save({ cpuCoreHour: Number(draft.cpuCoreHour), memoryGiBHour: Number(draft.memoryGiBHour), storageGiBMonth: Number(draft.storageGiBMonth) });
            setEditing(false);
            reload();
          }}
        >
          <div className="form-grid">
            <Field label="CPU core, per hour" htmlFor="rate-cpu" hint={`Default ${r.defaults.cpuCoreHour}`}>
              <input id="rate-cpu" type="number" min="0" step="any" required value={draft.cpuCoreHour} onChange={(e) => setDraft({ ...draft, cpuCoreHour: e.target.value })} />
            </Field>
            <Field label="Memory GiB, per hour" htmlFor="rate-mem" hint={`Default ${r.defaults.memoryGiBHour}`}>
              <input id="rate-mem" type="number" min="0" step="any" required value={draft.memoryGiBHour} onChange={(e) => setDraft({ ...draft, memoryGiBHour: e.target.value })} />
            </Field>
            <Field label="Storage GiB, per month" htmlFor="rate-storage" hint={`Default ${r.defaults.storageGiBMonth}`}>
              <input id="rate-storage" type="number" min="0" step="any" required value={draft.storageGiBMonth} onChange={(e) => setDraft({ ...draft, storageGiBMonth: e.target.value })} />
            </Field>
          </div>
        </FormDialog>
      )}
    </section>
  );
}
