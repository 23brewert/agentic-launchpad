import { type FormEvent, useEffect, useState } from "react";
import { api, type ClusterTls, type EffectiveTls } from "../api.js";
import { useSession } from "../lib/session.js";
import { describeError, Field, LoadError, Loading, useLoad } from "../lib/ui.js";

type Mode = "inherit" | "on" | "off";

const ISSUER = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** The request body for the form's state; null means use the install default. */
export function tlsSetting(mode: Mode, issuer: string, issuerKind: "ClusterIssuer" | "Issuer", redirect: boolean): ClusterTls | null {
  if (mode === "inherit") return null;
  if (mode === "off") return { mode: "off" };
  return { mode: "on", issuer: issuer.trim(), issuerKind, redirect };
}

/** One line on what environments get now. */
export function describeTls(tls: EffectiveTls | undefined): string {
  if (!tls || !tls.enabled) {
    return tls?.source === "cluster" ? "Plain HTTP: turned off for this cluster." : "Plain HTTP: no issuer is set for this cluster or the install.";
  }
  const from = tls.source === "install" ? "the install default" : "this cluster's setting";
  const redirect = tls.redirect ? ", plain HTTP redirects to HTTPS" : "";
  return `HTTPS with ${tls.issuerKind ?? "ClusterIssuer"} ${tls.issuer}, from ${from}${redirect}.`;
}

/** Cluster > Network: how environment ingresses get certificates from cert-manager. */
export function TlsPanel({ cluster }: { cluster: string }) {
  const admin = useSession().isPlatformAdmin;
  const [load, reload] = useLoad(() => api.clusters().then((r) => r.items.find((c) => c.name === cluster)), [cluster]);
  const [mode, setMode] = useState<Mode>("inherit");
  const [issuer, setIssuer] = useState("");
  const [issuerKind, setIssuerKind] = useState<"ClusterIssuer" | "Issuer">("ClusterIssuer");
  const [redirect, setRedirect] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | undefined>();

  useEffect(() => {
    if (load.state !== "ready" || !load.data) return;
    const tls = load.data.tls;
    if (!tls) setMode("inherit");
    else if (tls.mode === "off") setMode("off");
    else {
      setMode("on");
      setIssuer(tls.issuer);
      setIssuerKind(tls.issuerKind);
      setRedirect(tls.redirect);
    }
  }, [load]);

  if (load.state === "loading") return <Loading what="HTTPS settings" />;
  if (load.state === "error") return <LoadError what="HTTPS settings" error={load.error} onRetry={reload} />;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (mode === "on" && !ISSUER.test(issuer.trim())) {
      return setStatus({ tone: "error", text: "Enter the issuer's name as cert-manager shows it, for example vault-issuer." });
    }
    setBusy(true);
    setStatus(undefined);
    try {
      await api.saveClusterTls(cluster, tlsSetting(mode, issuer, issuerKind, redirect));
      setStatus({ tone: "ok", text: "Saved. Each environment on this cluster picks it up on its next deploy." });
      reload();
    } catch (error) {
      setStatus({ tone: "error", text: describeError(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel stack form-layout" onSubmit={(e) => void save(e)} aria-labelledby="tls-title">
      <div>
        <h2 id="tls-title">HTTPS</h2>
        <p className="hint">{describeTls(load.data?.effectiveTls)}</p>
      </div>
      <Field label="Certificates" htmlFor="tls-mode" hint="cert-manager issues a certificate for each exposed service's host. Apps need no change.">
        <select id="tls-mode" disabled={!admin} value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
          <option value="inherit">Use the install default</option>
          <option value="on">Use an issuer on this cluster</option>
          <option value="off">Plain HTTP only</option>
        </select>
      </Field>
      {mode === "on" && (
        <>
          <Field label="Issuer name" htmlFor="tls-issuer" hint="As in kubectl get clusterissuers, for example vault-issuer or letsencrypt.">
            <input id="tls-issuer" className="mono" required disabled={!admin} value={issuer} onChange={(e) => setIssuer(e.target.value)} />
          </Field>
          <Field
            label="Issuer kind"
            htmlFor="tls-kind"
            hint="A ClusterIssuer serves every namespace. An Issuer only works if one with this name exists in each environment's namespace."
          >
            <select id="tls-kind" disabled={!admin} value={issuerKind} onChange={(e) => setIssuerKind(e.target.value as "ClusterIssuer" | "Issuer")}>
              <option value="ClusterIssuer">ClusterIssuer</option>
              <option value="Issuer">Issuer</option>
            </select>
          </Field>
          <label className="check">
            <input type="checkbox" disabled={!admin} checked={redirect} onChange={(e) => setRedirect(e.target.checked)} />
            Redirect plain HTTP to HTTPS (Traefik and ingress-nginx)
          </label>
        </>
      )}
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
