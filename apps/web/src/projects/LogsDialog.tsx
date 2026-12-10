import { useCallback, useEffect, useRef, useState } from "react";
import { type EnvironmentLogs, type LogLine, logsApi, type PodLogs } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { Badge, describeError } from "../lib/ui.js";

const TAILS = [100, 200, 500, 1000, 2000];
/** How often Follow asks for new lines. */
const FOLLOW_MS = 5000;

/** Adds lines that are not already shown; a line repeats when Follow windows overlap. */
export function mergeLines(current: LogLine[], incoming: LogLine[], max = 5000): LogLine[] {
  const seen = new Set(current.map((l) => `${l.time ?? ""}\u0000${l.text}`));
  const added = incoming.filter((l) => !seen.has(`${l.time ?? ""}\u0000${l.text}`));
  const merged = [...current, ...added];
  return merged.length > max ? merged.slice(merged.length - max) : merged;
}

/** Folds a Follow answer into what is on screen, pod by pod and container by container. */
export function mergeLogs(current: EnvironmentLogs, next: EnvironmentLogs): EnvironmentLogs {
  const pods = next.pods.map((pod): PodLogs => {
    const before = current.pods.find((p) => p.name === pod.name);
    return {
      ...pod,
      containers: pod.containers.map((c) => {
        const old = before?.containers.find((o) => o.name === c.name);
        return old ? { ...c, lines: mergeLines(old.lines, c.lines), truncated: old.truncated || c.truncated } : c;
      }),
    };
  });
  return { ...next, pods };
}

function timeOf(line: LogLine): string {
  if (!line.time) return "";
  const d = new Date(line.time);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour12: false });
}

function Container({ pod, container }: { pod: PodLogs; container: PodLogs["containers"][number] }) {
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => bottom.current?.scrollIntoView({ block: "nearest" }), [container.lines.length]);
  return (
    <figure className="code-block log-block">
      <figcaption>
        <span className="row">
          <span className="mono">{containerTitle(pod, container)}</span>
          {container.waiting && <Badge tone="error">{container.waiting}</Badge>}
          {(container.restarts ?? 0) > 0 && (
            <Badge tone="warn">
              {container.restarts} restart{container.restarts === 1 ? "" : "s"}
            </Badge>
          )}
          {container.lastTermination && <span className="hint">Last ended: {container.lastTermination}</span>}
        </span>
        {container.truncated && <span className="hint">Older lines left out</span>}
      </figcaption>
      <pre className="log-lines" tabIndex={0}>
        {container.error ? (
          <span className="muted">{container.error}</span>
        ) : container.lines.length === 0 ? (
          <span className="muted">No log lines in this window.</span>
        ) : (
          container.lines.map((line, i) => (
            <span key={i} className="log-line">
              <span className="log-time">{timeOf(line)}</span>
              {line.text}
              {"\n"}
            </span>
          ))
        )}
        <div ref={bottom} />
      </pre>
    </figure>
  );
}

function containerTitle(pod: PodLogs, container: PodLogs["containers"][number]): string {
  return pod.containers.length > 1 ? `${pod.name} / ${container.name}` : pod.name;
}

/** Pod logs and events for one environment, read through the cluster agent. */
export function LogsDialog(props: {
  projectId: string;
  environment: string;
  label: string;
  /** Services and dependencies to filter by. */
  sources: string[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [service, setService] = useState("");
  const [tailLines, setTailLines] = useState(200);
  const [previous, setPrevious] = useState(false);
  const [follow, setFollow] = useState(false);
  const [data, setData] = useState<EnvironmentLogs | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const { onClose, projectId, environment } = props;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    const onCancel = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    dialog.addEventListener("cancel", onCancel);
    return () => dialog.removeEventListener("cancel", onCancel);
  }, [onClose]);

  const load = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    try {
      setData(await logsApi.get(projectId, environment, { ...(service ? { service } : {}), tailLines, previous }));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }, [projectId, environment, service, tailLines, previous]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!follow || previous) return;
    let stopped = false;
    const timer = setInterval(() => {
      void logsApi
        .get(projectId, environment, { ...(service ? { service } : {}), sinceSeconds: Math.ceil(FOLLOW_MS / 1000) + 5 })
        .then((next) => {
          if (!stopped) setData((current) => (current ? mergeLogs(current, next) : next));
        })
        .catch((e: unknown) => {
          if (!stopped) setError(describeError(e));
        });
    }, FOLLOW_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [follow, previous, projectId, environment, service]);

  const warnings = data?.events.filter((e) => e.type === "Warning") ?? [];

  return (
    <dialog ref={ref} className="dialog dialog-wide" aria-labelledby="logs-title">
      <div className="stack-tight">
        <div className="dialog-head">
          <h2 id="logs-title">Logs for {props.label}</h2>
          <p className="hint">
            Read through the cluster agent from <span className="mono">{data?.namespace ?? "the environment's namespace"}</span>
            {data ? ` on ${data.cluster}, ${formatDateTime(data.collectedAt)}` : ""}. Every read is recorded in the audit log.
          </p>
        </div>
        <div className="row logs-controls">
          <label className="inline-field">
            <span className="label">Show</span>
            <select className="input" value={service} onChange={(e) => setService(e.target.value)}>
              <option value="">Every pod</option>
              {props.sources.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-field">
            <span className="label">Lines</span>
            <select className="input" value={tailLines} onChange={(e) => setTailLines(Number(e.target.value))}>
              {TAILS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input type="checkbox" checked={previous} onChange={(e) => setPrevious(e.target.checked)} />
            Before the last restart
          </label>
          <label className="check">
            <input type="checkbox" checked={follow && !previous} disabled={previous} onChange={(e) => setFollow(e.target.checked)} />
            Follow
          </label>
          <button type="button" className="button button-small" disabled={busy} onClick={() => void load()}>
            {busy ? "Reading" : "Refresh"}
          </button>
        </div>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        {warnings.length > 0 && (
          <section className="stack-tight" aria-label="Warning events">
            <span className="label">Warnings</span>
            <ul className="plain-list log-events">
              {warnings.map((e, i) => (
                <li key={i}>
                  <Badge tone="warn">{e.reason}</Badge> <span className="mono">{e.object}</span> {e.message}
                  {(e.count ?? 1) > 1 && <span className="hint"> ({e.count} times)</span>}
                </li>
              ))}
            </ul>
          </section>
        )}
        {data && data.pods.length === 0 && (
          <p className="muted">
            No pods{service ? ` for ${service}` : ""} in {data.namespace}. If a deploy just ran, Fleet may not have applied it yet; the events below say
            what Kubernetes did.
          </p>
        )}
        <div className="stack-tight logs-pods">
          {data?.pods.map((pod) =>
            pod.containers.map((c) => <Container key={`${pod.name}/${c.name}`} pod={pod} container={c} />),
          )}
        </div>
        {data && data.events.length > warnings.length && (
          <details>
            <summary>Other events ({data.events.length - warnings.length})</summary>
            <ul className="plain-list log-events">
              {data.events
                .filter((e) => e.type !== "Warning")
                .map((e, i) => (
                  <li key={i}>
                    <span className="hint">{e.reason}</span> <span className="mono">{e.object}</span> {e.message}
                  </li>
                ))}
            </ul>
          </details>
        )}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
