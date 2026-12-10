import { type ReactNode, useEffect, useState } from "react";
import { api, type Cluster, type FleetMode } from "../api.js";
import { CopyButton } from "../connect/CopyButton.js";
import { Link, navigate } from "../lib/router.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, describeError, Field, PageHeader } from "../lib/ui.js";
import { clusterState } from "./ClustersPage.js";
import { FLEET_MODES, RootGitRepo } from "./FleetPanel.js";
import { parseNamespaces } from "./NetworkPanel.js";
import {
  AGENT_IMAGE,
  agentImageFor,
  agentManifest,
  pemCertificates,
  DEFAULT_AGENT_IMAGE,
  RANCHER_IMPORT,
  rancherPrerequisite,
  CLUSTER_NAME,
  type Command,
  installCommands,
  manifestFileName,
  PROVIDERS,
  type ProviderId,
  provider as providerById,
} from "./clusterInstall.js";

const STEPS = ["Cluster type", "Details", "Prepare", "Install agent", "Verify"] as const;
const POLL_MS = 5000;

export function CommandBlock({ command }: { command: Command }) {
  return (
    <figure className="code-block">
      <figcaption>
        <span>{command.label}</span>
        <CopyButton text={command.code} />
      </figcaption>
      <pre className="mono">{command.code}</pre>
    </figure>
  );
}

function download(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/yaml" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

function Stepper({ current }: { current: number }) {
  return (
    <ol className="wizard-steps" aria-label="Steps">
      {STEPS.map((label, index) => (
        <li key={label} aria-current={index === current ? "step" : undefined} data-done={index < current ? "" : undefined}>
          <span className="wizard-step-number">{index + 1}</span>
          {label}
        </li>
      ))}
    </ol>
  );
}

function Actions(props: { back?: () => void; next?: ReactNode }) {
  return (
    <div className="row wizard-actions">
      {props.back && (
        <button type="button" className="button" onClick={props.back}>
          Back
        </button>
      )}
      {props.next}
    </div>
  );
}

/** Guided install of the cluster agent on GKE, EKS, AKS, RKE2 or any other cluster. */
export function ClusterWizard() {
  const [step, setStep] = useState(0);
  const [providerId, setProviderId] = useState<ProviderId>("rke2");
  const [name, setName] = useState("");
  const [baseDomain, setBaseDomain] = useState("");
  const [ingressClass, setIngressClass] = useState(providerById("rke2").ingressClass);
  const [ingressNamespace, setIngressNamespace] = useState("kube-system");
  const [apiUrl, setApiUrl] = useState(window.location.origin);
  const [agentImage, setAgentImage] = useState(DEFAULT_AGENT_IMAGE);
  const [fleetMode, setFleetMode] = useState<FleetMode>("central");
  const [fleetName, setFleetName] = useState("");
  const [caPem, setCaPem] = useState("");
  const [rootGitRepo, setRootGitRepo] = useState<string | undefined>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [registered, setRegistered] = useState<{ cluster: string; manifest: string } | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [status, setStatus] = useState<Cluster | undefined>();

  const provider = providerById(providerId);
  const clusterName = name.trim() || "CLUSTER_NAME";

  // Verify: poll until the agent's first report arrives.
  useEffect(() => {
    let live = true;
    api
      .version()
      .then((v) => {
        if (live) setAgentImage((current) => (current === DEFAULT_AGENT_IMAGE ? agentImageFor(v.imageVersion) : current));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (step !== 4 || !registered) return;
    let stopped = false;
    const check = () =>
      api.clusters().then(
        (r) => {
          if (!stopped) setStatus(r.items.find((c) => c.name === registered.cluster));
        },
        () => undefined,
      );
    void check();
    const timer = setInterval(() => void check(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [step, registered]);

  function chooseProvider(id: ProviderId) {
    setProviderId(id);
    setIngressClass(providerById(id).ingressClass);
  }

  async function register() {
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.createCluster({
        name: name.trim(),
        baseDomain: baseDomain.trim(),
        ...(ingressClass.trim() ? { ingressClassName: ingressClass.trim() } : {}),
        ...(parseNamespaces(ingressNamespace).length ? { network: { ingressNamespaces: parseNamespaces(ingressNamespace) } } : {}),
        fleet: { mode: fleetMode, ...(fleetName.trim() ? { clusterName: fleetName.trim() } : {}) },
      });
      // The root GitRepo needs the server's GitOps settings; deploys may not be configured yet.
      void api.clusterFleet(result.cluster.name).then(
        (f) => setRootGitRepo(f.rootGitRepo),
        () => undefined,
      );
      setRegistered({
        cluster: result.cluster.name,
        manifest: agentManifest({ cluster: result.cluster.name, apiUrl: apiUrl.trim(), token: result.token, image: agentImage, caPem }),
      });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  const caCount = pemCertificates(caPem).length;
  const caValid = caPem.trim() === "" || caCount > 0;
  const detailsValid = CLUSTER_NAME.test(name.trim()) && baseDomain.trim().length > 0 && /^https?:\/\/\S+$/.test(apiUrl.trim()) && AGENT_IMAGE.test(agentImage.trim()) && caValid;
  const state = status ? clusterState(status) : undefined;

  return (
    <main className="shell-main">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/admin/clusters">Clusters</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">Add a cluster</span>
      </nav>
      <PageHeader
        eyebrow="Admin"
        title="Add a cluster"
        lead="Register a Kubernetes cluster and install the Launchpad cluster agent on it. The agent reports what is deployed and creates generated secrets; it cannot read or change your workloads."
      />
      <Stepper current={step} />

      {step === 0 && (
        <section className="panel stack">
          <fieldset className="radio-list stack-tight">
            <legend className="strong">Where does the cluster run?</legend>
            {PROVIDERS.map((p) => (
              <label key={p.id} className="radio-card">
                <input type="radio" name="provider" checked={providerId === p.id} onChange={() => chooseProvider(p.id)} />
                <span>
                  <strong>{p.name}</strong>
                  <span className="hint">{p.summary}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <Actions
            next={
              <button type="button" className="button button-primary" onClick={() => setStep(1)}>
                Continue
              </button>
            }
          />
        </section>
      )}

      {step === 1 && (
        <form
          className="panel stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (detailsValid) setStep(2);
          }}
        >
          <Field
            label="Cluster name"
            htmlFor="w-name"
            hint="How Launchpad and its users refer to this cluster. With a central Rancher, use the name Rancher shows for it. Lowercase letters, digits and dashes."
          >
            <input id="w-name" className="mono" required pattern="[a-z0-9]([\-a-z0-9]{0,61}[a-z0-9])?" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Base domain" htmlFor="w-domain" hint="Apps get URLs under it. Point a wildcard DNS record for it at the cluster's ingress.">
            <input id="w-domain" className="mono" required placeholder="apps.example.com" value={baseDomain} onChange={(e) => setBaseDomain(e.target.value)} />
          </Field>
          <Field label="Ingress class" htmlFor="w-ingress" hint={provider.ingressHint}>
            <input id="w-ingress" className="mono" maxLength={63} value={ingressClass} onChange={(e) => setIngressClass(e.target.value)} />
          </Field>
          <Field
            label="Ingress controller namespace"
            htmlFor="w-ingress-ns"
            hint="Where the ingress controller's pods run. Each environment's network policy lets traffic in from here only. RKE2's bundled Traefik runs in kube-system; a Traefik you installed yourself often runs in traefik. Separate several with commas."
          >
            <input id="w-ingress-ns" className="mono" value={ingressNamespace} onChange={(e) => setIngressNamespace(e.target.value)} />
          </Field>
          {provider.fields.map((f) => (
            <Field key={f.key} label={f.label} htmlFor={`w-${f.key}`} hint={f.hint}>
              <input
                id={`w-${f.key}`}
                className="mono"
                placeholder={f.placeholder}
                value={values[f.key] ?? ""}
                onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
              />
            </Field>
          ))}
          <Field label="Launchpad URL the agent calls" htmlFor="w-url" hint="The address of this Launchpad as seen from inside the cluster.">
            <input id="w-url" className="mono" required value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} />
          </Field>
          <fieldset className="radio-list stack-tight">
            <legend className="strong">Which Rancher deploys to it?</legend>
            {FLEET_MODES.map((m) => (
              <label key={m.id} className="radio-card">
                <input type="radio" name="fleet-mode" checked={fleetMode === m.id} onChange={() => setFleetMode(m.id)} />
                <span>
                  <strong>{m.title}</strong>
                  <span className="hint">{m.text}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <Field
            label="Fleet cluster name (optional)"
            htmlFor="w-fleet-name"
            hint={fleetMode === "standalone" ? "Leave empty: its own Rancher calls it local." : "Leave empty when Rancher uses the same name as above."}
          >
            <input id="w-fleet-name" className="mono" maxLength={253} value={fleetName} onChange={(e) => setFleetName(e.target.value)} />
          </Field>
          <Field
            label="Agent image"
            htmlFor="w-image"
            hint="Change it when the cluster pulls through a mirror or a private registry, for example registry.example.internal/launchpad/cluster-agent:0.2.0. Use a version tag or a digest, never main or latest."
          >
            <input id="w-image" className="mono" required value={agentImage} onChange={(e) => setAgentImage(e.target.value)} />
            {!AGENT_IMAGE.test(agentImage.trim()) && <span className="field-hint error-text">Use a full image reference with a version tag, such as registry/path:0.2.0, or a digest.</span>}
          </Field>
          <Field
            label="Private CA (optional)"
            htmlFor="w-ca"
            hint="Paste the PEM certificate of the CA that issued the Launchpad URL's certificate, when it is not publicly trusted. The manifest adds it as the launchpad-ca ConfigMap."
          >
            <textarea
              id="w-ca"
              className="input mono"
              rows={4}
              spellCheck={false}
              placeholder="-----BEGIN CERTIFICATE-----"
              value={caPem}
              onChange={(e) => setCaPem(e.target.value)}
            />
            {!caValid && <span className="field-hint error-text">This holds no PEM certificate. Paste the text from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.</span>}
            {caValid && caCount > 1 && <span className="field-hint">{caCount} certificates.</span>}
          </Field>
          <Actions
            back={() => setStep(0)}
            next={
              <button type="submit" className="button button-primary" disabled={!detailsValid}>
                Continue
              </button>
            }
          />
        </form>
      )}

      {step === 2 && (
        <section className="panel stack">
          <h2>Before you install on {provider.name}</h2>
          <ol className="connect-steps">
            {provider.prerequisites.map((item) => {
              const text = item === RANCHER_IMPORT ? rancherPrerequisite(fleetMode) : item;
              return <li key={text}>{text}</li>;
            })}
          </ol>
          <h3>Connect kubectl to {clusterName}</h3>
          {provider.connect(values, clusterName).map((c) => (
            <CommandBlock key={c.label} command={c} />
          ))}
          <p className="hint">
            Provider guide:{" "}
            <a href={provider.docsUrl} target="_blank" rel="noreferrer">
              {provider.docsUrl}
            </a>
          </p>
          <Actions
            back={() => setStep(1)}
            next={
              <button type="button" className="button button-primary" onClick={() => setStep(3)}>
                Continue
              </button>
            }
          />
        </section>
      )}

      {step === 3 && (
        <section className="panel stack">
          {!registered ? (
            <>
              <h2>Register {clusterName}</h2>
              <dl className="definitions">
                <dt>Type</dt>
                <dd>{provider.name}</dd>
                <dt>Base domain</dt>
                <dd className="mono">{baseDomain.trim()}</dd>
                <dt>Ingress class</dt>
                <dd className="mono">{ingressClass.trim() || "Cluster default"}</dd>
                <dt>Ingress controller namespace</dt>
                <dd className="mono">{parseNamespaces(ingressNamespace).join(", ") || "kube-system"}</dd>
                <dt>Launchpad URL</dt>
                <dd className="mono">{apiUrl.trim()}</dd>
              </dl>
              <p className="hint">Registering issues the agent's token. It is shown once, inside the install manifest on the next screen.</p>
              {error && (
                <p className="error-text" role="alert">
                  {error}
                </p>
              )}
              <Actions
                back={() => setStep(2)}
                next={
                  <button type="button" className="button button-primary" disabled={busy} onClick={() => void register()}>
                    {busy ? "Registering" : "Register and get the manifest"}
                  </button>
                }
              />
            </>
          ) : (
            <>
              <h2>Install the agent on {registered.cluster}</h2>
              <p>
                This manifest creates the launchpad-system namespace, the agent's least-privilege role, its token secret and the agent
                itself. It holds the token, which Launchpad cannot show again: download it now, apply it, then delete the file.
              </p>
              <div className="row">
                <button
                  type="button"
                  className="button button-primary"
                  onClick={() => download(manifestFileName(registered.cluster), registered.manifest)}
                >
                  Download {manifestFileName(registered.cluster)}
                </button>
                <CopyButton text={registered.manifest} />
              </div>
              {installCommands(registered.cluster).map((c) => (
                <CommandBlock key={c.label} command={c} />
              ))}
              {rootGitRepo && <RootGitRepo yaml={rootGitRepo} mode={fleetMode} cluster={registered.cluster} />}
              <details>
                <summary>Show the manifest</summary>
                <pre className="secret mono wizard-manifest">{registered.manifest}</pre>
              </details>
              <Actions
                next={
                  <button type="button" className="button button-primary" onClick={() => setStep(4)}>
                    I applied it
                  </button>
                }
              />
            </>
          )}
        </section>
      )}

      {step === 4 && registered && (
        <section className="panel stack" aria-live="polite">
          <h2>Waiting for {registered.cluster}</h2>
          <div className="row">
            <Badge tone={state?.tone ?? "neutral"}>{state?.label ?? "Checking"}</Badge>
            {status?.lastReportAt && (
              <span className="muted">
                Agent {status.agentVersion ?? ""} reported {formatDateTime(status.lastReportAt)}
              </span>
            )}
          </div>
          {state?.tone === "ok" ? (
            <>
              <p>The agent is connected. Place project environments on {registered.cluster} from each project page.</p>
              <Actions
                next={
                  <button type="button" className="button button-primary" onClick={() => navigate("/admin/clusters")}>
                    Go to clusters
                  </button>
                }
              />
            </>
          ) : (
            <>
              <p className="hint">This page checks every few seconds. The agent reports within a minute of starting.</p>
              <h3>If it does not connect</h3>
              <CommandBlock
                command={{
                  label: "Read the agent's log",
                  code: "kubectl -n launchpad-system get pods\nkubectl -n launchpad-system logs deployment/cluster-agent --tail=50",
                }}
              />
              <ul className="plain-list stack-tight">
                <li>401 in the log: the token is wrong. Rotate it on the Clusters page and replace the secret.</li>
                <li>Timeouts or DNS errors: pods cannot reach {apiUrl.trim()}. Check egress, NAT and proxies.</li>
                <li>Certificate errors: the cluster does not trust the certificate Launchpad serves.</li>
                <li>Pod not starting: check the image can be pulled from ghcr.io or your registry mirror.</li>
              </ul>
              <Actions
                back={() => setStep(3)}
                next={
                  <button type="button" className="button" onClick={() => navigate("/admin/clusters")}>
                    Finish later
                  </button>
                }
              />
            </>
          )}
        </section>
      )}
    </main>
  );
}
