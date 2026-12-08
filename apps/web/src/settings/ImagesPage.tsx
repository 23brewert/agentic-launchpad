import { ENVIRONMENT_TIERS, type EnvironmentTier, MirrorKind, type MirrorKind as Kind } from "@launchpad/core";
import { useState } from "react";
import { ApiError, api, type BaseImageRule, type BaseImageRuleInput, type RegistryMirror } from "../api.js";
import { formatDate } from "../lib/model.js";
import { useSession } from "../lib/session.js";
import { Badge, EmptyState, Field, FormDialog, LoadError, Loading, PageHeader, type Tone, useLoad } from "../lib/ui.js";

const KIND_LABELS: Record<Kind, string> = {
  artifactory: "Artifactory remote",
  harbor: "Harbor proxy cache",
  pull_through: "Pull-through cache",
  other: "Other",
};

/** Splits a comma or newline separated list, dropping blanks. */
export function splitList(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter(Boolean);
}

/** Status for a rule: expired, expiring within 60 days, or active. */
export function ruleStatus(rule: Pick<BaseImageRule, "expiresAt">, now = new Date()): { label: string; tone: Tone } {
  if (!rule.expiresAt) return { label: "Approved", tone: "ok" };
  const days = (new Date(rule.expiresAt).getTime() - now.getTime()) / 86_400_000;
  if (days < 0) return { label: "Expired", tone: "error" };
  if (days <= 60) return { label: "Expiring", tone: "warn" };
  return { label: "Approved", tone: "ok" };
}

type ImagesData = { rules: BaseImageRule[] | "unavailable"; mirrors: RegistryMirror[] };

function RuleDialog(props: { rule?: BaseImageRule; mirrors: RegistryMirror[]; onClose: () => void; onDone: () => void }) {
  const r = props.rule;
  const [repository, setRepository] = useState(r?.repository ?? "");
  const [tags, setTags] = useState(r?.tags.join(", ") ?? "");
  const [digests, setDigests] = useState(r?.digests.join("\n") ?? "");
  const [mirrors, setMirrors] = useState<string[]>(r?.mirrors ?? []);
  const [tiers, setTiers] = useState<EnvironmentTier[]>(r?.tiers ?? []);
  const [expires, setExpires] = useState(r?.expiresAt ? r.expiresAt.slice(0, 10) : "");
  const [note, setNote] = useState(r?.note ?? "");

  return (
    <FormDialog
      title={r ? `Edit ${r.repository}` : "Add approved image"}
      description="Builds, agents and cluster admission use this list. Leave tags or digests empty to allow any."
      submitLabel={r ? "Save rule" : "Add image"}
      onClose={props.onClose}
      onSubmit={async () => {
        const input: BaseImageRuleInput = {
          repository: repository.trim(),
          tags: splitList(tags),
          digests: splitList(digests),
          mirrors,
          tiers,
          expiresAt: expires ? new Date(`${expires}T00:00:00Z`).toISOString() : null,
          note: note.trim() || null,
        };
        if (r) await api.updateBaseImage(r.id, input);
        else await api.createBaseImage(input);
        props.onDone();
      }}
    >
      <Field label="Repository" htmlFor="i-repo" hint="Full name, for example docker.io/library/node. A * matches within one path segment.">
        <input id="i-repo" className="mono" required value={repository} onChange={(e) => setRepository(e.target.value)} />
      </Field>
      <Field label="Allowed tags" htmlFor="i-tags" hint="Comma separated globs, for example 26, 26-*.">
        <input id="i-tags" className="mono" value={tags} onChange={(e) => setTags(e.target.value)} />
      </Field>
      <Field label="Pinned digests" htmlFor="i-digests" hint="One sha256:... per line. Optional.">
        <textarea id="i-digests" className="mono" rows={2} value={digests} onChange={(e) => setDigests(e.target.value)} />
      </Field>
      {props.mirrors.length > 0 && (
        <fieldset className="check-group">
          <legend>Pull through mirrors</legend>
          {props.mirrors.map((m) => (
            <label key={m.id} className="check">
              <input
                type="checkbox"
                checked={mirrors.includes(m.endpoint)}
                onChange={(e) => setMirrors(e.target.checked ? [...mirrors, m.endpoint] : mirrors.filter((x) => x !== m.endpoint))}
              />
              {m.name} <span className="mono hint">{m.endpoint}</span>
            </label>
          ))}
        </fieldset>
      )}
      <fieldset className="day-picker">
        <legend>Environments (none checked means all)</legend>
        {ENVIRONMENT_TIERS.map((tier) => (
          <label key={tier} className="day">
            <input
              type="checkbox"
              checked={tiers.includes(tier)}
              onChange={(e) =>
                setTiers(e.target.checked ? ENVIRONMENT_TIERS.filter((t) => t === tier || tiers.includes(t)) : tiers.filter((t) => t !== tier))
              }
            />
            {tier}
          </label>
        ))}
      </fieldset>
      <div className="two-col">
        <Field label="End of support" htmlFor="i-expires" hint="Agents are warned before this date.">
          <input id="i-expires" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
        </Field>
        <Field label="Note" htmlFor="i-note">
          <input id="i-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
    </FormDialog>
  );
}

function MirrorDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Kind>("artifactory");
  const [endpoint, setEndpoint] = useState("");
  const [upstream, setUpstream] = useState("docker.io");
  const [note, setNote] = useState("");
  return (
    <FormDialog
      title="Add registry mirror"
      description="Register a mirror that already exists, such as an Artifactory remote repository or a Harbor proxy cache."
      submitLabel="Add mirror"
      onClose={onClose}
      onSubmit={async () => {
        await api.createMirror({ name, kind, endpoint, upstream, ...(note.trim() ? { note } : {}) });
        onDone();
      }}
    >
      <Field label="Name" htmlFor="m-name">
        <input id="m-name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Kind" htmlFor="m-kind">
        <select id="m-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
          {MirrorKind.options.map((k) => (
            <option key={k} value={k}>
              {KIND_LABELS[k]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Endpoint" htmlFor="m-endpoint" hint="Registry host and optional path, without https://. For example registry.example.com/dockerhub.">
        <input id="m-endpoint" className="mono" required value={endpoint} onChange={(e) => setEndpoint(e.target.value)} />
      </Field>
      <Field label="Mirrors" htmlFor="m-upstream" hint="The upstream registry host.">
        <input id="m-upstream" className="mono" required value={upstream} onChange={(e) => setUpstream(e.target.value)} />
      </Field>
      <Field label="Note" htmlFor="m-note">
        <input id="m-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

type Dialog =
  | { kind: "rule"; rule?: BaseImageRule }
  | { kind: "delete-rule"; rule: BaseImageRule }
  | { kind: "mirror" }
  | { kind: "delete-mirror"; mirror: RegistryMirror };

export function ImagesPage() {
  const session = useSession();
  const canEdit = session.isPlatformAdmin || session.bindings.some((b) => b.role === "security_admin");
  const [filter, setFilter] = useState("");
  const [dialog, setDialog] = useState<Dialog | undefined>();
  const [load, reload] = useLoad(async (): Promise<ImagesData> => {
    const [rules, mirrors] = await Promise.all([
      api.baseImages().then(
        (r) => r.items,
        (error: unknown) => {
          // The allowlist API ships with the image gates work; until then this section explains itself.
          if (error instanceof ApiError && error.status === 404) return "unavailable" as const;
          throw error;
        },
      ),
      api.mirrors(),
    ]);
    return { rules, mirrors: mirrors.items };
  });
  const done = () => {
    setDialog(undefined);
    reload();
  };

  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Approved images and mirrors"
        lead="Build templates, the get_policies agent tool and cluster admission all read these lists. Every change is in the audit log."
        actions={
          canEdit &&
          load.state === "ready" &&
          load.data.rules !== "unavailable" && (
            <button type="button" className="button button-primary" onClick={() => setDialog({ kind: "rule" })}>
              Add image
            </button>
          )
        }
      />
      {load.state === "loading" && <Loading what="images and mirrors" />}
      {load.state === "error" && <LoadError what="Images and mirrors" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <>
          <section className="panel flush" aria-labelledby="allow-title">
            <div className="section-head padded">
              <h2 id="allow-title">Image allowlist</h2>
              {Array.isArray(load.data.rules) && load.data.rules.length > 0 && (
                <>
                  <label className="visually-hidden" htmlFor="image-filter">
                    Filter images
                  </label>
                  <input
                    id="image-filter"
                    className="input filter"
                    placeholder="Filter images"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                </>
              )}
            </div>
            {load.data.rules === "unavailable" ? (
              <EmptyState title="The image allowlist is not available on this server yet">
                It arrives with the image gates update. Mirrors below already work.
              </EmptyState>
            ) : load.data.rules.length === 0 ? (
              <EmptyState
                title="No approved images yet"
                action={
                  canEdit && (
                    <button type="button" className="button" onClick={() => setDialog({ kind: "rule" })}>
                      Add image
                    </button>
                  )
                }
              >
                Until you add one, builds accept any base image.
              </EmptyState>
            ) : (
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Image</th>
                      <th>Allowed tags</th>
                      <th>Environments</th>
                      <th>End of support</th>
                      <th>Status</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {load.data.rules
                      .filter((r) => r.repository.toLowerCase().includes(filter.trim().toLowerCase()))
                      .map((r) => {
                        const status = ruleStatus(r);
                        return (
                          <tr key={r.id}>
                            <td>
                              <span className="mono">{r.repository}</span>
                              {r.note && <div className="hint">{r.note}</div>}
                            </td>
                            <td className="mono muted">{r.tags.length ? r.tags.join(", ") : "any"}{r.digests.length > 0 && ` (${r.digests.length} pinned)`}</td>
                            <td className="muted">{r.tiers.length ? r.tiers.join(", ") : "all"}</td>
                            <td className="muted nowrap">{r.expiresAt ? formatDate(r.expiresAt) : "None set"}</td>
                            <td>
                              <Badge tone={status.tone}>{status.label}</Badge>
                            </td>
                            <td className="actions">
                              {canEdit && (
                                <div className="row row-end">
                                  <button type="button" className="button button-small" onClick={() => setDialog({ kind: "rule", rule: r })}>
                                    Edit
                                  </button>
                                  <button type="button" className="button button-small" onClick={() => setDialog({ kind: "delete-rule", rule: r })}>
                                    Remove
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel stack-tight" aria-labelledby="mirror-title">
            <div className="section-head">
              <div>
                <h2 id="mirror-title">Registry mirrors</h2>
                <p className="hint">Builds and cluster nodes pull through these, never straight from the public registry.</p>
              </div>
              {session.isPlatformAdmin && (
                <button type="button" className="button button-small" onClick={() => setDialog({ kind: "mirror" })}>
                  Add mirror
                </button>
              )}
            </div>
            {load.data.mirrors.length === 0 ? (
              <p className="hint">No mirrors registered.</p>
            ) : (
              <div className="card-grid">
                {load.data.mirrors.map((m) => (
                  <div className="mini-card" key={m.id}>
                    <div className="section-head">
                      <strong>{m.name}</strong>
                      <Badge tone="neutral">{KIND_LABELS[m.kind]}</Badge>
                    </div>
                    <span className="mono hint">{m.endpoint}</span>
                    <span className="hint">Mirrors {m.upstream}</span>
                    {m.note && <span className="hint">{m.note}</span>}
                    {session.isPlatformAdmin && (
                      <div>
                        <button type="button" className="link-button hint" onClick={() => setDialog({ kind: "delete-mirror", mirror: m })}>
                          Remove
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {dialog?.kind === "rule" && load.state === "ready" && (
        <RuleDialog rule={dialog.rule} mirrors={load.data.mirrors} onClose={() => setDialog(undefined)} onDone={done} />
      )}
      {dialog?.kind === "mirror" && <MirrorDialog onClose={() => setDialog(undefined)} onDone={done} />}
      {dialog?.kind === "delete-rule" && (
        <FormDialog
          title={`Remove ${dialog.rule.repository}`}
          description="New builds can no longer use it. Running deployments are not changed."
          submitLabel="Remove"
          danger
          onClose={() => setDialog(undefined)}
          onSubmit={async () => {
            await api.deleteBaseImage(dialog.rule.id);
            done();
          }}
        >
          {null}
        </FormDialog>
      )}
      {dialog?.kind === "delete-mirror" && (
        <FormDialog
          title={`Remove ${dialog.mirror.name}`}
          description="Image rules that point at this mirror keep the endpoint until you edit them."
          submitLabel="Remove"
          danger
          onClose={() => setDialog(undefined)}
          onSubmit={async () => {
            await api.deleteMirror(dialog.mirror.id);
            done();
          }}
        >
          {null}
        </FormDialog>
      )}
    </main>
  );
}
