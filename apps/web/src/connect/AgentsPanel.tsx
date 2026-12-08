import { useCallback, useEffect, useState } from "react";
import { api, type ConnectedAgent } from "../api.js";
import { ErrorMessage } from "../StatusMessage.js";

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "Never";
}

/** Agents the signed-in person has approved, with a way to cut each one off. */
export function AgentsPanel() {
  const [agents, setAgents] = useState<ConnectedAgent[] | undefined>();
  const [error, setError] = useState<string | undefined>();

  const load = useCallback(() => {
    api.agents().then(
      (result) => setAgents(result.items),
      () => setError("Connected agents could not be loaded."),
    );
  }, []);
  useEffect(load, [load]);

  function revoke(agent: ConnectedAgent) {
    api.revokeAgent(agent.id).then(load, () => setError("Access could not be revoked."));
  }

  return (
    <section className="panel tokens" aria-labelledby="agents-heading">
      <h2 id="agents-heading">Connected agents</h2>
      <p className="connect-text">
        Agents you approve act as you, with exactly your roles. Revoking one signs it out at once.
      </p>
      {error && <ErrorMessage title={error} />}
      {agents?.length === 0 && <p className="muted">No agents connected yet. Follow the steps below for your client.</p>}
      {agents && agents.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col">Approved</th>
              <th scope="col">Last used</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {agents.map((agent) => (
              <tr key={agent.id}>
                <td>
                  {agent.clientName}
                  {agent.clientId.startsWith("https://") && <div className="mono muted">{new URL(agent.clientId).host}</div>}
                </td>
                <td>{formatDate(agent.createdAt)}</td>
                <td>{formatDate(agent.lastUsedAt)}</td>
                <td className="table-actions">
                  <button type="button" className="button button-small" onClick={() => revoke(agent)}>
                    Revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
