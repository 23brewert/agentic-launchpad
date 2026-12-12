import { useState } from "react";
import { ApiError, api, type DeployResult } from "../api.js";
import { describeError, Field, FormDialog } from "../lib/ui.js";

const specKey = (projectId: string) => `launchpad.spec.${projectId}`;

/** Readable lines for a deploy failure, using the details the API sends back. */
export function deployProblem(error: unknown): { message: string; items: string[]; overBudget?: boolean } {
  if (!(error instanceof ApiError)) return { message: describeError(error), items: [] };
  const body = error.body ?? {};
  if (error.code === "invalid_spec" || error.code === "invalid_request") {
    const issues = (body.issues as { path?: string | (string | number)[]; message: string }[] | undefined) ?? [];
    return {
      message: "launchpad.yaml is not valid.",
      items: issues.map((i) => `${Array.isArray(i.path) ? i.path.join(".") : (i.path ?? "")}: ${i.message}`),
    };
  }
  if (error.code === "images_not_admitted") {
    const services = (body.services as string[] | undefined) ?? [];
    return { message: `${describeError(error)} Promote an image for each of them first.`, items: services };
  }
  if (error.code === "budget_cap_exceeded") {
    const currency = (body.currency as string | undefined) ?? "";
    const breaches = (body.breaches as { scopeType: string; amount: number; projected: number }[] | undefined) ?? [];
    return {
      message: `${describeError(error)} Lower the requests, or go over the cap with a reason if you manage the budget.`,
      items: breaches.map((b) => `${b.scopeType.replace("_", " ")} budget ${currency} ${b.amount}: projected ${currency} ${b.projected.toFixed(2)}`),
      overBudget: true,
    };
  }
  if (error.code === "gitops_not_configured") {
    return { message: "Deploys are not set up on this server yet. A platform admin sets LAUNCHPAD_GITOPS_REPOSITORY.", items: [] };
  }
  return { message: describeError(error), items: [] };
}

export function DeployDialog(props: { projectId: string; /** Environment name, or its level. */ tier: string; cluster: string; onClose: () => void; onDone: () => void }) {
  const [spec, setSpec] = useState(() => localStorage.getItem(specKey(props.projectId)) ?? "");
  const [result, setResult] = useState<DeployResult | undefined>();
  const [problem, setProblem] = useState<{ message: string; items: string[]; overBudget?: boolean } | undefined>();
  const [overrideReason, setOverrideReason] = useState("");

  if (result) {
    const urls = Object.entries(result.urls);
    return (
      <FormDialog
        key="result"
        title={`Deployed to ${props.tier}`}
        description={
          result.commit.changed
            ? `Fleet applies commit ${result.commit.sha.slice(0, 12)} to ${result.cluster} within a minute or two. The environment card shows the rollout.`
            : "Nothing changed: the GitOps repository already had this exact deploy."
        }
        submitLabel="Done"
        onClose={props.onDone}
        onSubmit={async () => props.onDone()}
      >
        <ul className="plain-list stack-tight">
          {Object.entries(result.images).map(([svc, ref]) => (
            <li key={svc}>
              <span className="strong">{svc}</span> <span className="mono hint break">{ref}</span>
            </li>
          ))}
          {urls.map(([svc, url]) => (
            <li key={`url-${svc}`}>
              <a href={url} target="_blank" rel="noreferrer" className="mono">
                {url}
              </a>
            </li>
          ))}
        </ul>
        {result.costEstimate && (
          <p className="hint">
            Estimated {result.costEstimate.currency ?? ""} {result.costEstimate.monthly.toFixed(2)} a month at its requests
            {result.costEstimate.previousMonthly ? `, was ${result.costEstimate.previousMonthly.toFixed(2)}` : ""}.
            {result.costEstimate.budgetOverridden ? " Deployed over a budget cap; the override is in the audit log." : ""}
          </p>
        )}
        {result.secretsMessage && <p className="hint warn-text">{result.secretsMessage}</p>}
        {result.generatedSecrets.length > 0 && (
          <p className="hint">The cluster agent creates these secrets on first deploy: {result.generatedSecrets.join(", ")}.</p>
        )}
      </FormDialog>
    );
  }

  return (
    <FormDialog
      title={`Deploy ${props.tier} on ${props.cluster}`}
      description={`Paste the project's launchpad.yaml. Each service runs the newest image admitted to ${props.tier}, pinned by digest, and the change is committed to the GitOps repository.`}
      submitLabel="Deploy"
      onClose={props.onClose}
      onSubmit={async () => {
        setProblem(undefined);
        localStorage.setItem(specKey(props.projectId), spec);
        try {
          setResult(await api.deploy(props.projectId, props.tier, spec, problem?.overBudget && overrideReason.trim() ? { reason: overrideReason.trim() } : undefined));
        } catch (error) {
          setProblem(deployProblem(error));
        }
      }}
    >
      <Field label="launchpad.yaml" htmlFor="deploy-spec" hint="Kept in this browser for next time. Agents deploy with the deploy tool instead.">
        <textarea
          id="deploy-spec"
          className="mono spec-input"
          required
          spellCheck={false}
          value={spec}
          onChange={(e) => setSpec(e.target.value)}
          placeholder={"apiVersion: launchpad/v1alpha1\nkind: App\n..."}
        />
      </Field>
      {problem && (
        <div role="alert" className="stack-tight">
          <p className="error-text">{problem.message}</p>
          {problem.items.length > 0 && (
            <ul className="issue-list">
              {problem.items.map((item) => (
                <li key={item} className="mono hint">
                  {item}
                </li>
              ))}
            </ul>
          )}
          {problem.overBudget && (
            <Field label="Reason to go over the cap (people who manage the budget only)" htmlFor="budget-override" hint="At least 10 characters. Saved in the audit log.">
              <input id="budget-override" minLength={10} value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} />
            </Field>
          )}
        </div>
      )}
    </FormDialog>
  );
}
