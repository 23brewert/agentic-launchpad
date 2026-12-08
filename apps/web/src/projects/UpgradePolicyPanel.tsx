import { UPGRADE_POLICY_FIELD_LABELS, type UpgradePolicyField } from "@launchpad/core";
import { useState } from "react";
import { ApiError, upgradeApi } from "../api.js";
import { CopyButton } from "../connect/CopyButton.js";
import { Link } from "../lib/router.js";
import { LoadError, Loading, useLoad } from "../lib/ui.js";
import { describeField } from "../settings/UpgradePolicyPage.js";

const SUMMARY: UpgradePolicyField[] = ["releaseAgeDays", "autoMerge", "requiredChecks", "compromisedResponse"];
const LEVEL = { company: "company", team: "team", project: "this project" } as const;

/** The project's effective upgrade policy and the renovate.json its repository must carry. */
export function UpgradePolicyPanel({ projectId }: { projectId: string }) {
  const [showConfig, setShowConfig] = useState(false);
  const [load, reload] = useLoad(
    () =>
      Promise.all([upgradeApi.project(projectId), upgradeApi.renovateConfig(projectId)]).catch((error: unknown) => {
        // Servers without the upgrade policy routes get no panel.
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }),
    [projectId],
  );
  if (load.state === "loading") return <Loading what="the upgrade policy" />;
  if (load.state === "error") return <LoadError what="The upgrade policy" error={load.error} onRetry={reload} />;
  if (!load.data) return null;
  const [effective, renovate] = load.data;

  return (
    <section className="panel stack-tight" aria-labelledby="upgrade-title">
      <div className="section-head">
        <div>
          <h2 id="upgrade-title">Upgrade policy</h2>
          <p className="hint">
            How this project takes dependency and base image upgrades. The repository's renovate.json must match it; the compliance check
            compares them.
          </p>
        </div>
        <Link to={`/admin/upgrade-policy?project=${projectId}`} className="button button-small">
          Change for this project
        </Link>
      </div>
      <dl className="policy-facts">
        {SUMMARY.map((field) => (
          <div key={field}>
            <dt>{UPGRADE_POLICY_FIELD_LABELS[field]}</dt>
            <dd>
              {describeField(effective.policy, field)} <span className="hint">({LEVEL[effective.fields[field].setBy]})</span>
            </dd>
          </div>
        ))}
      </dl>
      {renovate.requiredStatusChecks.length > 0 && (
        <p className="hint">
          Branch protection must require these checks before merge: {renovate.requiredStatusChecks.map((c) => c.key).join(", ")}.
        </p>
      )}
      <div className="row">
        <button type="button" className="button button-small" aria-expanded={showConfig} onClick={() => setShowConfig((v) => !v)}>
          {showConfig ? "Hide renovate.json" : "Show renovate.json"}
        </button>
      </div>
      {showConfig && (
        <figure className="code-block">
          <figcaption>
            <span className="mono">{renovate.path}</span>
            <CopyButton text={renovate.content} />
          </figcaption>
          <pre className="mono">{renovate.content}</pre>
        </figure>
      )}
    </section>
  );
}
