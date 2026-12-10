import { useState } from "react";
import { PageHeader } from "../lib/ui.js";
import { RunsTable } from "./DeploymentRuns.js";

/** Every deployment across the projects the person can read: the queue, and history. */
export function DeploymentsPage() {
  const [show, setShow] = useState<"active" | "all">("active");
  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Build and run"
        title="Deployments"
        lead="Every deploy with its steps, from the request to the services being ready. Abort a rollout or a deploy waiting for approval, retry one that failed, or roll an environment back to an earlier run."
        actions={
          <select className="input" aria-label="Show" value={show} onChange={(e) => setShow(e.target.value as "active" | "all")}>
            <option value="active">In progress</option>
            <option value="all">All, newest first</option>
          </select>
        }
      />
      <section className="panel flush">
        <RunsTable
          key={show}
          active={show === "active"}
          limit={show === "active" ? 200 : 100}
          emptyText={show === "active" ? "Nothing is deploying right now." : "No deployments yet."}
        />
      </section>
    </main>
  );
}
