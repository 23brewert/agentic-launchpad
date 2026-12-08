import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { ErrorMessage, WarningMessage } from "../StatusMessage.js";
import { type Block, CLIENTS, type ConnectInfo, isPublicHttps } from "./clients.js";

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="button button-small"
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function BlockView({ block }: { block: Block }) {
  if (block.kind === "text") return <p className="connect-text">{block.text}</p>;
  if (block.kind === "steps") {
    return (
      <ol className="connect-steps">
        {block.items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ol>
    );
  }
  return (
    <figure className="code-block">
      <figcaption>
        <span>{block.label}</span>
        <CopyButton text={block.code} />
      </figcaption>
      <pre className="mono">{block.code}</pre>
    </figure>
  );
}

export function ConnectPage() {
  const [info, setInfo] = useState<ConnectInfo | undefined>();
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState(CLIENTS[0]!.id);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    api.connect().then(setInfo, () => setFailed(true));
  }, []);

  const index = CLIENTS.findIndex((c) => c.id === selected);
  const client = CLIENTS[index]!;

  // Arrow keys move between tabs, per the WAI-ARIA tabs pattern.
  function onKeyDown(event: KeyboardEvent) {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + CLIENTS.length) % CLIENTS.length;
    setSelected(CLIENTS[next]!.id);
    tabs.current[next]?.focus();
  }

  return (
    <main className="shell-main">
      <h1>Connect an agent</h1>
      <p className="shell-lead">
        Agents use the Launchpad MCP server to read org policy, use skills and request deployments. Pick your client to see how
        to add it.
      </p>
      {failed && <ErrorMessage title="Connection details could not be loaded." />}
      {info && (
        <>
          <section className="panel connect-url">
            <div>
              <div className="label">MCP server URL</div>
              <code className="mono">{info.mcpUrl}</code>
            </div>
            <CopyButton text={info.mcpUrl} />
          </section>
          {!info.oauth && (
            <WarningMessage title="Agent sign-in is not on yet.">
              This server accepts agents without sign-in until OAuth support ships. Only expose it on a network you trust.
            </WarningMessage>
          )}
          <div className="connect">
            <div className="connect-tabs" role="tablist" aria-label="Agent clients" aria-orientation="vertical">
              {CLIENTS.map((c, i) => (
                <button
                  key={c.id}
                  ref={(el) => {
                    tabs.current[i] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`tab-${c.id}`}
                  aria-selected={c.id === selected}
                  aria-controls={`panel-${c.id}`}
                  tabIndex={c.id === selected ? 0 : -1}
                  className="connect-tab"
                  onClick={() => setSelected(c.id)}
                  onKeyDown={onKeyDown}
                >
                  <span className="connect-tab-name">{c.name}</span>
                  <span className="connect-tab-kind">{c.kind}</span>
                </button>
              ))}
            </div>
            <section className="panel connect-panel" role="tabpanel" id={`panel-${client.id}`} aria-labelledby={`tab-${client.id}`}>
              <h2>{client.name}</h2>
              {client.cloudHosted && !isPublicHttps(info.mcpUrl) && (
                <WarningMessage title={`${client.name} cannot reach this URL.`}>
                  {client.name} connects from its own cloud, so the server needs a public https URL on port 443. Set
                  LAUNCHPAD_MCP_URL to a public address, or use a client that runs on your computer.
                </WarningMessage>
              )}
              {client.blocks(info).map((block, i) => (
                <BlockView key={i} block={block} />
              ))}
              <p className="hint">
                Steps follow the{" "}
                <a href={client.docsUrl} target="_blank" rel="noreferrer">
                  {client.name} documentation
                </a>
                .
              </p>
            </section>
          </div>
        </>
      )}
    </main>
  );
}
