import { useState } from "react";
import { scimApi, type ScimTokenView } from "../api.js";
import { CopyButton } from "../connect/CopyButton.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";

/** Admin > Identity provisioning: SCIM tokens and the URL the IdP needs. */
export function ProvisioningPage() {
  const [load, reload] = useLoad(() => scimApi.tokens());
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ name: string; token: string } | undefined>();
  const [revoking, setRevoking] = useState<ScimTokenView | undefined>();

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Identity provisioning"
        lead="Let the identity provider create, update and deactivate people and groups over SCIM 2.0. Deactivating someone in the IdP signs them out of Launchpad and revokes every agent they connected. Role bindings on a group match SCIM groups by name."
        actions={
          load.state === "ready" && (
            <button type="button" className="button button-primary" onClick={() => setCreating(true)}>
              Create token
            </button>
          )
        }
      />
      {load.state === "loading" && <Loading what="SCIM tokens" />}
      {load.state === "error" && <LoadError what="SCIM tokens" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <>
          <section className="panel stack-tight">
            <h2>Connect the identity provider</h2>
            <p className="hint">In PingOne, Entra ID, Okta or authentik, add a SCIM 2.0 provisioning connection with this base URL and a bearer token from below.</p>
            <figure className="code-block">
              <figcaption>
                <span>SCIM base URL</span>
                <CopyButton text={load.data.baseUrl} />
              </figcaption>
              <pre className="mono">{load.data.baseUrl}</pre>
            </figure>
          </section>
          <section className="panel flush" aria-labelledby="tokens-title">
            <div className="section-head padded">
              <h2 id="tokens-title">Tokens</h2>
            </div>
            {load.data.tokens.length === 0 ? (
              <EmptyState title="No SCIM tokens">Create one for each identity provider connection.</EmptyState>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Created</th>
                      <th>Last used</th>
                      <th>State</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {load.data.tokens.map((t) => (
                      <tr key={t.id}>
                        <td className="strong">{t.name}</td>
                        <td>
                          {formatDateTime(t.createdAt)}
                          <div className="hint">{t.createdBy}</div>
                        </td>
                        <td>{t.lastUsedAt ? formatDateTime(t.lastUsedAt) : <span className="muted">Never</span>}</td>
                        <td>{t.revokedAt ? <Badge tone="neutral">Revoked</Badge> : <Badge tone="ok">Active</Badge>}</td>
                        <td className="actions">
                          {!t.revokedAt && (
                            <button type="button" className="button button-small" onClick={() => setRevoking(t)}>
                              Revoke
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
      {creating && !created && (
        <FormDialog
          title="Create a SCIM token"
          description="The identity provider sends it as a bearer token. It is shown once."
          submitLabel="Create token"
          onClose={() => setCreating(false)}
          onSubmit={async () => {
            const result = await scimApi.createToken(name);
            setCreated({ name: result.name, token: result.token });
            reload();
          }}
        >
          <Field label="Name" htmlFor="scim-name" hint="Which connection uses it, for example PingOne production.">
            <input id="scim-name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </FormDialog>
      )}
      {created && (
        <FormDialog
          title={`Token for ${created.name}`}
          description="Copy it into the identity provider now. Launchpad keeps only a hash and cannot show it again."
          submitLabel="Done"
          onClose={() => {
            setCreated(undefined);
            setCreating(false);
            setName("");
          }}
          onSubmit={async () => {
            setCreated(undefined);
            setCreating(false);
            setName("");
          }}
        >
          <figure className="code-block">
            <figcaption>
              <span>Bearer token</span>
              <CopyButton text={created.token} />
            </figcaption>
            <pre className="mono break">{created.token}</pre>
          </figure>
        </FormDialog>
      )}
      {revoking && (
        <FormDialog
          title={`Revoke ${revoking.name}`}
          description="The identity provider can no longer provision with it. People and groups it created stay as they are."
          submitLabel="Revoke token"
          danger
          onClose={() => setRevoking(undefined)}
          onSubmit={async () => {
            await scimApi.revokeToken(revoking.id);
            setRevoking(undefined);
            reload();
          }}
        >
          {null}
        </FormDialog>
      )}
    </main>
  );
}
