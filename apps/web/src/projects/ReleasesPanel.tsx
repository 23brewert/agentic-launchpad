import {
  ENVIRONMENT_TIERS,
  type EnvironmentTier,
  environmentNameOf,
  isWaivable,
  MAX_WAIVER_DAYS,
  nextEnvironment,
  sortTiers,
} from "@launchpad/core";
import { createContext, useContext, useState } from "react";
import { ApiError, api, type GateCheck, type GateStatus, type ImageDetail, type ImageSummary, type WaiverRow } from "../api.js";
import { formatDate, formatDateTime } from "../lib/model.js";
import { Badge, describeError, EmptyState, Field, FormDialog, LoadError, Loading, type Tone, useLoad } from "../lib/ui.js";

/** A project environment as the releases panel shows it. */
export interface ProjectEnv {
  tier: EnvironmentTier;
  name?: string;
  label?: string;
}

const ALL: ProjectEnv[] = ENVIRONMENT_TIERS.map((tier) => ({ tier }));
const Envs = createContext<ProjectEnv[]>(ALL);

/** The project environment an image moves to next, or undefined once it is in the last one. */
export function nextEnvFor(
  current: string | null,
  envs: ProjectEnv[] = ALL,
): ProjectEnv | undefined {
  return nextEnvironment(envs, current ?? undefined);
}

/** The levels the project's environments sit on, for waivers, which apply per level. */
export function levelsOf(
  envs: ProjectEnv[],
): { tier: EnvironmentTier; label: string }[] {
  return sortTiers(envs.map((e) => e.tier)).map((tier) => ({
    tier,
    label: envs
      .filter((e) => e.tier === tier)
      .map((e) => e.label ?? environmentNameOf(e))
      .join(", "),
  }));
}

/** What to call an environment, by name or level: its label. */
function labelOf(envs: ProjectEnv[], name: string): string {
  const env =
    envs.find((e) => environmentNameOf(e) === name) ??
    envs.find((e) => e.tier === name);
  return env?.label ?? name;
}

/** "registry/repo@sha256:abcdef123456" shortened for tables. */
export function shortRef(ref: string): string {
  return ref.replace(/@sha256:([0-9a-f]{12})[0-9a-f]+$/, "@$1");
}

const CHECK_TONE: Record<GateCheck["status"], Tone> = { pass: "ok", fail: "error", waived: "waived", warn: "warn" };
const WAIVER_TONE: Record<WaiverRow["status"], Tone> = { requested: "accent", approved: "ok", rejected: "neutral", revoked: "neutral" };

/** Waiver status, with approved waivers past their end date shown as expired. */
export function waiverState(w: Pick<WaiverRow, "status" | "expiresAt">, now = Date.now()): { label: string; tone: Tone } {
  if (w.status === "approved" && Date.parse(w.expiresAt) <= now) return { label: "Expired", tone: "neutral" };
  return { label: w.status.charAt(0).toUpperCase() + w.status.slice(1), tone: WAIVER_TONE[w.status] };
}

function RegisterImageDialog(props: { projectId: string; onClose: () => void; onDone: () => void }) {
  const [ref, setRef] = useState("");
  return (
    <FormDialog
      title="Register an image"
      description="Launchpad verifies its signature, provenance, SBOM and vulnerabilities, then checks it against the dev gate."
      submitLabel="Register image"
      onClose={props.onClose}
      onSubmit={async () => {
        await api.registerImage(props.projectId, ref.trim());
        props.onDone();
      }}
    >
      <Field label="Image reference" htmlFor="img-ref" hint="Pinned by digest, for example registry.example.com/team/app@sha256:...">
        <input id="img-ref" className="mono" required pattern=".+@sha256:[0-9a-f]{64}" value={ref} onChange={(e) => setRef(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

function WaiverDialog(props: {
  projectId: string;
  initial?: { checkId: string; tier: EnvironmentTier; digest: string };
  onClose: () => void;
  onDone: () => void;
}) {
  const [checkId, setCheckId] = useState(props.initial?.checkId ?? "");
  const envs = useContext(Envs);
  const [tiers, setTiers] = useState<EnvironmentTier[]>(props.initial ? [props.initial.tier] : [envs[0]?.tier ?? "dev"]);
  const [thisImage, setThisImage] = useState(!!props.initial);
  const [reason, setReason] = useState("");
  const [days, setDays] = useState(14);
  const waivable = !checkId.trim() || isWaivable(checkId.trim(), tiers);
  return (
    <FormDialog
      title="Request a waiver"
      description={`A time-boxed exception for one failing check. Someone other than you must approve it, and it lasts at most ${MAX_WAIVER_DAYS} days.`}
      submitLabel="Request waiver"
      onClose={props.onClose}
      onSubmit={async () => {
        await api.requestWaiver(props.projectId, {
          checkId: checkId.trim(),
          tiers,
          reason: reason.trim(),
          expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
          ...(thisImage && props.initial ? { imageDigest: props.initial.digest } : {}),
        });
        props.onDone();
      }}
    >
      <Field label="Check" htmlFor="w-check" hint={waivable ? "The id of the failing check, for example security.vulns.high." : undefined}>
        <input id="w-check" className="mono" required value={checkId} onChange={(e) => setCheckId(e.target.value)} />
      </Field>
      {!waivable && (
        <p className="error-text" role="alert">
          This check cannot be waived for {tiers.join(", ")}. Fix the image instead.
        </p>
      )}
      <fieldset className="check-group">
        <legend>Levels</legend>
        <div className="row">
          {levelsOf(envs).map(({ tier, label }) => (
            <label key={tier} className="check" title={`${tier} level`}>
              <input
                type="checkbox"
                checked={tiers.includes(tier)}
                onChange={(e) => setTiers(e.target.checked ? [...tiers, tier] : tiers.filter((t) => t !== tier))}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      {props.initial && (
        <label className="check">
          <input type="checkbox" checked={thisImage} onChange={(e) => setThisImage(e.target.checked)} />
          Only for this image ({props.initial.digest.slice(7, 19)})
        </label>
      )}
      <Field label="Reason" htmlFor="w-reason" hint="Why the risk is acceptable and what fixes it. At least 10 characters.">
        <textarea id="w-reason" required minLength={10} maxLength={2000} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <Field label="Lasts for (days)" htmlFor="w-days">
        <input id="w-days" type="number" min={1} max={MAX_WAIVER_DAYS} required value={days} onChange={(e) => setDays(Number(e.target.value))} />
      </Field>
    </FormDialog>
  );
}

function GateView({ gate }: { gate: GateStatus }) {
  return (
    <ul className="gate-checks" aria-label={`Checks for ${gate.tier}`}>
      {gate.checks.map((c) => (
        <li key={c.id}>
          <Badge tone={CHECK_TONE[c.status]}>{c.status === "pass" ? "Pass" : c.status === "fail" ? "Fail" : c.status === "warn" ? "Warning" : "Waived"}</Badge>
          <span>
            <span className="mono">{c.id}</span>
            <span className="hint"> {c.message}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function ImageReview(props: { projectId: string; image: ImageSummary; onChanged: () => void; onWaive: (check: string, tier: EnvironmentTier) => void }) {
  const envs = useContext(Envs);
  const current = props.image.currentEnvironment ?? props.image.currentTier;
  const nextEnv = nextEnvFor(current, envs);
  const next = nextEnv ? environmentNameOf(nextEnv) : undefined;
  const [load, reload] = useLoad(async (): Promise<{
    detail: ImageDetail;
    gate: GateStatus | "no_evidence" | undefined;
  }> => {
    const [detail, gate] = await Promise.all([
      api.image(props.projectId, props.image.id),
      next
        ? api.gateStatus(props.projectId, props.image.id, next).catch((error: unknown) => {
            if (error instanceof ApiError && error.code === "no_evidence") return "no_evidence" as const;
            throw error;
          })
        : Promise.resolve(undefined),
    ]);
    return { detail, gate };
  }, [props.image.id, current]);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ tone: "ok" | "error" | "hint"; text: string } | undefined>();

  async function act(run: () => Promise<{ tone: "ok" | "error" | "hint"; text: string }>) {
    setBusy(true);
    setOutcome(undefined);
    try {
      setOutcome(await run());
    } catch (error) {
      setOutcome({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(false);
      reload();
      props.onChanged();
    }
  }

  if (load.state === "loading") return <Loading what="gate results" />;
  if (load.state === "error") return <LoadError what="Gate results" error={load.error} onRetry={reload} />;
  const { detail, gate } = load.data;
  const pending = detail.evaluations.some((e) => e.status === "pending" || e.status === "running");

  return (
    <div className="stack image-review">
      <ol className="tier-track" aria-label="Promotion path">
        {envs.map((env, index) => {
          const name = environmentNameOf(env);
          const at = current
            ? envs.findIndex((e) => environmentNameOf(e) === current)
            : -1;
          const reached = at >= 0 && index <= at;
          return (
            <li
              key={name}
              data-reached={reached ? "" : undefined}
              aria-current={name === next ? "step" : undefined}
            >
              {env.label ?? name}
            </li>
          );
        })}
      </ol>

      {!next && (
        <p>
          This image is in {labelOf(envs, current ?? "prod")}, the project's
          last environment. Nothing left to promote.
        </p>
      )}
      {next && gate === "no_evidence" && (
        <p className="hint">
          {pending ? "Verification is running. Results appear here when it finishes." : "This image has not been verified yet."}
        </p>
      )}
      {next && gate && gate !== "no_evidence" && (
        <>
          <div className="row">
            <strong>Gate for {labelOf(envs, next)}</strong>
            <Badge tone={gate.verdict === "pass" ? "ok" : "error"}>{gate.verdict === "pass" ? "Passes" : `${gate.blocking.length} blocking`}</Badge>
            {!gate.fresh && <Badge tone="warn">Evidence is stale</Badge>}
            {gate.evidenceAt && <span className="hint">Verified {formatDateTime(gate.evidenceAt)}</span>}
          </div>
          <GateView gate={gate} />
          {gate.blocking.length > 0 && (
            <div className="row">
              {gate.blocking.map((id) =>
                isWaivable(id, [nextEnv!.tier]) ? (
                  <button
                    key={id}
                    type="button"
                    className="button button-small"
                    onClick={() => props.onWaive(id, nextEnv!.tier)}
                  >
                    Request waiver for {id}
                  </button>
                ) : (
                  <span key={id} className="hint">
                    {id} cannot be waived for {nextEnv!.tier}.
                  </span>
                ),
              )}
            </div>
          )}
        </>
      )}

      <div className="row">
        {next && (
          <button
            type="button"
            className="button button-primary"
            disabled={busy || (gate !== undefined && gate !== "no_evidence" && gate.verdict === "fail")}
            onClick={() =>
              void act(async () => {
                try {
                  const result = await api.promote(props.projectId, props.image.id, next);
                  return result.kind === "admitted"
                    ? { tone: "ok", text: `Promoted to ${next}. Deploy ${next} to roll it out.` }
                    : { tone: "hint", text: "The evidence was stale, so the image is being verified again. Try again when it finishes." };
                } catch (error) {
                  if (error instanceof ApiError && error.code === "gate_failed") {
                    const blocking = (error.body?.blocking as string[] | undefined) ?? [];
                    return { tone: "error", text: `The ${next} gate blocked it: ${blocking.join(", ")}.` };
                  }
                  throw error;
                }
              })
            }
          >
            Promote to {next}
          </button>
        )}
        {next && (
          <button
            type="button"
            className="button"
            disabled={busy || pending}
            onClick={() =>
              void act(async () => {
                await api.reverify(props.projectId, props.image.id, next);
                return { tone: "hint", text: "Verification queued." };
              })
            }
          >
            {pending ? "Verifying" : "Verify again"}
          </button>
        )}
      </div>
      {outcome && (
        <p className={outcome.tone === "ok" ? "ok-text" : outcome.tone === "error" ? "error-text" : "hint"} role="status">
          {outcome.text}
        </p>
      )}

      {detail.promotions.length > 0 && (
        <>
          <h3>History</h3>
          <ol className="activity">
            {[...detail.promotions].reverse().map((p) => (
              <li key={p.id}>
                <span>
                  <strong>{p.actor}</strong> {p.outcome === "admitted" ? "promoted it" : "was blocked"} {p.fromTier ? `from ${p.fromTier} ` : ""}to {p.toTier}
                  {p.blocking.length > 0 && <span className="hint"> by {p.blocking.join(", ")}</span>}
                </span>
                <span className="hint">{formatDateTime(p.createdAt)}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}

type Dialog =
  | { kind: "register" }
  | { kind: "waiver"; initial?: { checkId: string; tier: EnvironmentTier; digest: string } }
  | { kind: "decide"; waiver: WaiverRow; verb: "approve" | "reject" | "revoke" };

/** Images, their gate results and promotions, and the project's waivers. */
export function ReleasesPanel({ projectId, environments }: { projectId: string; environments?: ProjectEnv[] }) {
  return (
    <Envs.Provider value={environments?.length ? environments : ALL}>
      <Releases projectId={projectId} />
    </Envs.Provider>
  );
}

function Releases({ projectId }: { projectId: string }) {
  const envs = useContext(Envs);
  const [load, reload] = useLoad(async () => {
    const [images, waivers] = await Promise.all([api.images(projectId), api.waivers(projectId)]);
    return { images: images.items, waivers: waivers.items };
  }, [projectId]);
  const [selected, setSelected] = useState<string | undefined>();
  const [dialog, setDialog] = useState<Dialog | undefined>();
  const done = () => {
    setDialog(undefined);
    reload();
  };

  if (load.state === "loading") return <Loading what="images" />;
  if (load.state === "error") {
    if (load.error instanceof ApiError && load.error.status === 404) return null;
    return <LoadError what="Images" error={load.error} onRetry={reload} />;
  }
  const { images, waivers } = load.data;
  const image = images.find((i) => i.id === selected);

  return (
    <>
      <section className="panel flush" aria-labelledby="images-title">
        <div className="section-head padded">
          <div>
            <h2 id="images-title">Images and promotions</h2>
            <p className="hint">
              Each image moves {envs.map((e) => e.label ?? e.tier).join(", ")} by digest once that environment's gate passes.
            </p>
          </div>
          <button type="button" className="button button-small button-primary" onClick={() => setDialog({ kind: "register" })}>
            Register image
          </button>
        </div>
        {images.length === 0 ? (
          <EmptyState title="No images yet">Agents register images with the register_image tool after a build, or you can register one here.</EmptyState>
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Image</th>
                  <th>In</th>
                  <th>Verified</th>
                  <th>Registered</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {images.map((i) => (
                  <tr key={i.id} aria-selected={i.id === selected}>
                    <td className="mono break" title={i.ref}>
                      {shortRef(i.ref)}
                    </td>
                    <td>
                      {(i.currentEnvironment ?? i.currentTier) ? (
                        <Badge tone="accent">
                          {labelOf(
                            envs,
                            (i.currentEnvironment ?? i.currentTier)!,
                          )}
                        </Badge>
                      ) : (
                        <span className="muted">Not promoted</span>
                      )}
                    </td>
                    <td className="muted nowrap">
                      {i.evidenceAt ? formatDateTime(i.evidenceAt) : "Waiting"}
                    </td>
                    <td
                      className="muted nowrap"
                      title={`Registered by ${i.registeredBy}`}
                    >
                      {formatDate(i.createdAt)}
                    </td>
                    <td className="actions">
                      <button type="button" className="button button-small" onClick={() => setSelected(i.id === selected ? undefined : i.id)}>
                        {i.id === selected ? "Close" : "Review"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {image && (
          <div className="padded">
            <ImageReview
              key={image.id}
              projectId={projectId}
              image={image}
              onChanged={reload}
              onWaive={(checkId, tier) => setDialog({ kind: "waiver", initial: { checkId, tier, digest: image.digest } })}
            />
          </div>
        )}
      </section>

      <section className="panel flush" aria-labelledby="waivers-title">
        <div className="section-head padded">
          <div>
            <h2 id="waivers-title">Waivers</h2>
            <p className="hint">Time-boxed exceptions for failing checks. A second person approves each one. Signature checks are never waivable in prod.</p>
          </div>
          <button type="button" className="button button-small" onClick={() => setDialog({ kind: "waiver" })}>
            Request waiver
          </button>
        </div>
        {waivers.length === 0 ? (
          <p className="hint padded">No waivers.</p>
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Check</th>
                  <th>Environments</th>
                  <th>Applies to</th>
                  <th>Ends</th>
                  <th>Status</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {waivers.map((w) => {
                  const state = waiverState(w);
                  return (
                    <tr key={w.id}>
                      <td>
                        <span className="mono">{w.checkId}</span>
                        <div className="hint">
                          {w.reason} ({w.requestedBy})
                        </div>
                      </td>
                      <td className="muted">{w.tiers.join(", ")}</td>
                      <td className="mono muted">{w.imageDigest ? w.imageDigest.slice(7, 19) : "All images"}</td>
                      <td className="muted nowrap">{formatDate(w.expiresAt)}</td>
                      <td>
                        <Badge tone={state.tone}>{state.label}</Badge>
                      </td>
                      <td className="actions">
                        <div className="row row-end">
                          {w.status === "requested" && (
                            <>
                              <button type="button" className="button button-small" onClick={() => setDialog({ kind: "decide", waiver: w, verb: "approve" })}>
                                Approve
                              </button>
                              <button type="button" className="button button-small" onClick={() => setDialog({ kind: "decide", waiver: w, verb: "reject" })}>
                                Reject
                              </button>
                            </>
                          )}
                          {w.status === "approved" && state.label !== "Expired" && (
                            <button type="button" className="button button-small" onClick={() => setDialog({ kind: "decide", waiver: w, verb: "revoke" })}>
                              Revoke
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {dialog?.kind === "register" && <RegisterImageDialog projectId={projectId} onClose={() => setDialog(undefined)} onDone={done} />}
      {dialog?.kind === "waiver" && <WaiverDialog projectId={projectId} initial={dialog.initial} onClose={() => setDialog(undefined)} onDone={done} />}
      {dialog?.kind === "decide" && <DecideDialog projectId={projectId} waiver={dialog.waiver} verb={dialog.verb} onClose={() => setDialog(undefined)} onDone={done} />}
    </>
  );
}

function DecideDialog(props: { projectId: string; waiver: WaiverRow; verb: "approve" | "reject" | "revoke"; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const label = { approve: "Approve", reject: "Reject", revoke: "Revoke" }[props.verb];
  return (
    <FormDialog
      title={`${label} the waiver for ${props.waiver.checkId}`}
      description={
        props.verb === "approve"
          ? `Gates in ${props.waiver.tiers.join(", ")} will treat this check as waived until ${formatDate(props.waiver.expiresAt)}.`
          : "Gates stop treating this check as waived at once."
      }
      submitLabel={label}
      danger={props.verb !== "approve"}
      onClose={props.onClose}
      onSubmit={async () => {
        await api.decideWaiver(props.projectId, props.waiver.id, props.verb, note.trim() || undefined);
        props.onDone();
      }}
    >
      <p className="hint">Reason given: {props.waiver.reason}</p>
      <Field label="Note" htmlFor="d-note" hint="Optional. Kept in the audit log.">
        <input id="d-note" maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </FormDialog>
  );
}
