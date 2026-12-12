import { type FormEvent, useEffect, useState } from "react";
import { api } from "../api.js";
import { useSession } from "../lib/session.js";
import { describeError, Field, LoadError, Loading, useLoad } from "../lib/ui.js";

const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Splits "traefik, ingress-nginx" into namespace names, dropping blanks and repeats. */
export function parseNamespaces(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

/** The first entry that is not a namespace name, if any. */
export function invalidNamespace(names: string[]): string | undefined {
  return names.find((n) => !NAMESPACE.test(n));
}

/** Cluster > Network: which namespaces every environment's network policy lets in. */
export function NetworkPanel({ cluster }: { cluster: string }) {
  const admin = useSession().isPlatformAdmin;
  const [load, reload] = useLoad(() => api.clusters().then((r) => r.items.find((c) => c.name === cluster)), [cluster]);
  const [ingress, setIngress] = useState("");
  const [monitoring, setMonitoring] = useState("");
  const [ingressClass, setIngressClass] = useState("");
  const [loadBalancers, setLoadBalancers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | undefined>();

  useEffect(() => {
    if (load.state !== "ready" || !load.data) return;
    setIngress((load.data.ingressNamespaces ?? ["kube-system"]).join(", "));
    setMonitoring((load.data.monitoringNamespaces ?? []).join(", "));
    setIngressClass(load.data.ingressClassName ?? "");
    setLoadBalancers(!!load.data.loadBalancers);
  }, [load]);

  if (load.state === "loading") return <Loading what="network settings" />;
  if (load.state === "error") return <LoadError what="Network settings" error={load.error} onRetry={reload} />;

  async function save(event: FormEvent) {
    event.preventDefault();
    const ingressNamespaces = parseNamespaces(ingress);
    const monitoringNamespaces = parseNamespaces(monitoring);
    const bad = invalidNamespace([...ingressNamespaces, ...monitoringNamespaces]);
    if (bad) return setStatus({ tone: "error", text: `${bad} is not a namespace name: lowercase letters, digits and dashes.` });
    const className = ingressClass.trim();
    if (className && !/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/.test(className)) {
      return setStatus({ tone: "error", text: `${className} is not an IngressClass name, such as traefik or nginx.` });
    }
    setBusy(true);
    setStatus(undefined);
    try {
      await api.saveClusterNetwork(cluster, {
        ingressNamespaces: ingressNamespaces.length ? ingressNamespaces : null,
        monitoringNamespaces: monitoringNamespaces.length ? monitoringNamespaces : null,
        ingressClassName: className || null,
        loadBalancers,
      });
      setStatus({ tone: "ok", text: "Saved. Each environment on this cluster picks it up on its next deploy." });
      reload();
    } catch (error) {
      setStatus({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel stack form-layout" onSubmit={(e) => void save(e)} aria-labelledby="network-title">
      <div>
        <h2 id="network-title">Traffic into environments</h2>
        <p className="hint">
          Every environment denies traffic by default. These namespaces are let in on each environment&apos;s next deploy.
        </p>
      </div>
      <Field
        label="Ingress class"
        htmlFor="net-class"
        hint="The IngressClass every environment's ingresses use, as in kubectl get ingressclass, for example traefik or nginx. Empty uses the cluster's default class. Deploys are refused when the cluster has no such class."
      >
        <input id="net-class" className="mono" disabled={!admin} value={ingressClass} onChange={(e) => setIngressClass(e.target.value)} />
      </Field>
      <Field
        label="Ingress controller namespaces"
        htmlFor="net-ingress"
        hint="Where the ingress controller's pods run, for example kube-system for RKE2's bundled Traefik, or traefik and ingress-nginx for ones you installed. Reaches exposed services on their ports only. Empty means kube-system."
      >
        <input id="net-ingress" className="mono" disabled={!admin} value={ingress} onChange={(e) => setIngress(e.target.value)} />
      </Field>
      <Field
        label="Monitoring namespaces"
        htmlFor="net-monitoring"
        hint="Where Prometheus or another scraper runs, for example cattle-monitoring-system for Rancher Monitoring. Reaches every pod, so exporters such as Redis on 9121 can be scraped. Empty lets no scraper in."
      >
        <input id="net-monitoring" className="mono" disabled={!admin} value={monitoring} onChange={(e) => setMonitoring(e.target.value)} />
      </Field>
      <div>
        <label className="check">
          <input type="checkbox" disabled={!admin} checked={loadBalancers} onChange={(e) => setLoadBalancers(e.target.checked)} />
          Allow load balancers for TCP and UDP ports
        </label>
        <p className="field-hint">
          Apps can then mark extra ports public, and each such service gets a LoadBalancer Service with its own external address. Needs a load balancer
          implementation on the cluster, such as MetalLB, kube-vip or the cloud&apos;s. When off, only HTTP through the ingress reaches environments.
        </p>
      </div>
      {admin && (
        <div className="row">
          <button type="submit" className="button button-primary" disabled={busy}>
            Save
          </button>
          {status && (
            <span className={status.tone === "ok" ? "ok-text" : "error-text"} role="status">
              {status.text}
            </span>
          )}
        </div>
      )}
    </form>
  );
}
