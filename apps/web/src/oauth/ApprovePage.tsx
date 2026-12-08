import { useEffect, useState } from "react";
import { api, type AgentRequest } from "../api.js";
import { ErrorMessage, WarningMessage } from "../StatusMessage.js";

type State =
  | { kind: "loading" }
  | { kind: "expired" }
  | { kind: "ready"; request: AgentRequest }
  | { kind: "sending" }
  | { kind: "failed" };

/**
 * Consent screen for the built-in OAuth server: an agent asked to act as the
 * signed-in person. Approving sends the browser back to the agent with a code.
 */
export function ApprovePage({ me }: { me: { email: string; name: string } }) {
  const sealed = new URLSearchParams(window.location.search).get("request") ?? "";
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    if (!sealed) {
      setState({ kind: "expired" });
      return;
    }
    api.agentRequest(sealed).then(
      (request) => setState({ kind: "ready", request }),
      () => setState({ kind: "expired" }),
    );
  }, [sealed]);

  function decide(approve: boolean) {
    setState({ kind: "sending" });
    api.agentDecision(sealed, approve).then(
      (result) => window.location.assign(result.redirectTo),
      () => setState({ kind: "failed" }),
    );
  }

  return (
    <main className="shell-main approve">
      <section className="panel approve-panel" aria-labelledby="approve-heading">
        {state.kind === "loading" && <p>Loading the request.</p>}
        {state.kind === "expired" && (
          <ErrorMessage title="This sign-in request has expired.">
            Start again from your agent. Requests last 10 minutes.
          </ErrorMessage>
        )}
        {state.kind === "failed" && <ErrorMessage title="Your answer could not be sent. Start again from your agent." />}
        {state.kind === "sending" && <p>Returning you to the agent.</p>}
        {state.kind === "ready" && (
          <>
            <h1 id="approve-heading">Allow {state.request.clientName} to use Launchpad as you?</h1>
            <p className="connect-text">
              Signed in as <strong>{me.name || me.email}</strong>. The agent will be able to read and create projects,
              and do anything else your roles allow, until you revoke it under Connect an agent.
            </p>
            <dl className="approve-facts">
              <dt>Agent</dt>
              <dd>
                {state.request.clientName}
                {!state.request.verifiedClientId && <span className="muted"> (name chosen by the agent, not verified)</span>}
              </dd>
              <dt>Returns to</dt>
              <dd className="mono">{state.request.redirectTo}</dd>
              <dt>Server</dt>
              <dd className="mono">{state.request.resource}</dd>
            </dl>
            {!state.request.verifiedClientId && (
              <WarningMessage title="Only approve if you just started this from your own agent.">
                If you did not ask an agent to connect, click Deny.
              </WarningMessage>
            )}
            <div className="approve-actions">
              <button type="button" className="button" onClick={() => decide(false)}>
                Deny
              </button>
              <button type="button" className="button button-primary" onClick={() => decide(true)}>
                Approve
              </button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
