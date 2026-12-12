import { ApiError, secretsApi } from "../api.js";
import { CopyButton } from "../connect/CopyButton.js";
import { Link } from "../lib/router.js";
import { Badge, LoadError, Loading, useLoad } from "../lib/ui.js";

/** The secret stores this project may use and how launchpad.yaml reads from them. Values are never shown. */
export function SecretsPanel({ projectId }: { projectId: string }) {
  const [load, reload] = useLoad(
    () =>
      secretsApi.forProject(projectId).catch((error: unknown) => {
        // Servers without secret stores get no panel.
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }),
    [projectId],
  );
  if (load.state === "loading") return <Loading what="secret stores" />;
  if (load.state === "error") return <LoadError what="Secret stores" error={load.error} onRetry={reload} />;
  if (!load.data) return null;
  const { stores, example } = load.data;
  const registries = load.data.registryCredentials ?? [];

  return (
    <section className="panel stack-tight" aria-labelledby="secrets-title">
      <div className="section-head">
        <div>
          <h2 id="secrets-title">Secrets</h2>
          <p className="hint">
            Declare secrets in launchpad.yaml by store and key. Each environment syncs the values from the store, so they never appear in Git, in
            Launchpad or to agents. Put each value in the store under the key prefix for its environment.
          </p>
        </div>
        <Link to="/admin/secrets" className="button button-small">
          Secret stores
        </Link>
      </div>
      {stores.length === 0 ? (
        <p className="muted">No secret store is connected for this project yet. An admin connects one under Admin, Secret stores.</p>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Store</th>
                <th>Provider</th>
                <th>Key prefix by environment</th>
              </tr>
            </thead>
            <tbody>
              {stores.map((s) => (
                <tr key={s.name}>
                  <td>
                    <span className="mono strong">{s.name}</span>
                    {s.description && <div className="hint">{s.description}</div>}
                  </td>
                  <td>
                    {s.providerLabel}
                    <div className="hint">{s.keyHint}</div>
                  </td>
                  <td>
                    {Object.entries(s.keyPrefix).map(([tier, prefix]) => (
                      <div key={tier}>
                        <Badge tone={tier === "prod" ? "accent" : "neutral"}>{tier}</Badge> <span className="mono break">{prefix || "(no prefix)"}</span>
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {registries.length > 0 && (
        <div className="stack-tight">
          <h3>Private registries</h3>
          <p className="hint">Services whose image sits under one of these registries pull with its credential. Nothing goes in launchpad.yaml.</p>
          <ul className="plain-list">
            {registries.map((r) => (
              <li key={r.name}>
                <span className="mono strong">{r.registry}</span>{" "}
                {r.tiers.map((t) => (
                  <Badge key={t} tone={t === "prod" ? "accent" : "neutral"}>
                    {t}
                  </Badge>
                ))}
                {r.description && <span className="hint"> {r.description}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <figure className="code-block">
        <figcaption>
          <span>launchpad.yaml</span>
          <CopyButton text={example} />
        </figcaption>
        <pre className="mono">{example}</pre>
      </figure>
    </section>
  );
}
