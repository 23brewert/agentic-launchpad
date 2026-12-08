import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, ApiUnreachableError } from "../api.js";
import { ErrorMessage } from "../StatusMessage.js";

const ERROR_TEXT: Record<string, string> = {
  forbidden: "You do not have a role that allows this. Ask a platform admin.",
  conflict: "That already exists.",
  not_found: "It no longer exists. Reload the page.",
  invalid_request: "Some fields are not valid. Check them and try again.",
  unauthenticated: "Your session ended. Sign in again.",
};

/** One readable sentence for any API failure. */
export function describeError(error: unknown): string {
  if (error instanceof ApiUnreachableError) return "Cannot reach the Launchpad API. Check that it is running.";
  if (error instanceof ApiError) {
    if (error.detail) return `${error.detail.charAt(0).toUpperCase()}${error.detail.slice(1)}.`;
    return ERROR_TEXT[error.code] ?? `The request failed (${error.status}).`;
  }
  return "Something went wrong.";
}

export type Load<T> = { state: "loading" } | { state: "error"; error: unknown } | { state: "ready"; data: T };

/** Loads data on mount and whenever reload() is called. */
export function useLoad<T>(loader: () => Promise<T>, deps: readonly unknown[] = []): [Load<T>, () => void] {
  const [result, setResult] = useState<Load<T>>({ state: "loading" });
  const [tick, setTick] = useState(0);
  const load = useCallback(loader, deps);
  useEffect(() => {
    let live = true;
    load().then(
      (data) => live && setResult({ state: "ready", data }),
      (error: unknown) => live && setResult({ state: "error", error }),
    );
    return () => {
      live = false;
    };
  }, [load, tick]);
  return [result, useCallback(() => setTick((n) => n + 1), [])];
}

export function PageHeader(props: { eyebrow?: string; title: string; lead?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-header">
      <div className="page-header-text">
        {props.eyebrow && <span className="eyebrow">{props.eyebrow}</span>}
        <h1>{props.title}</h1>
        {props.lead && <p className="shell-lead">{props.lead}</p>}
      </div>
      {props.actions && <div className="page-header-actions">{props.actions}</div>}
    </div>
  );
}

export type Tone = "ok" | "warn" | "error" | "neutral" | "accent" | "waived";

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Loading({ what }: { what: string }) {
  return (
    <div className="panel loading" role="status">
      Loading {what}.
    </div>
  );
}

export function LoadError({ what, error, onRetry }: { what: string; error: unknown; onRetry?: () => void }) {
  return (
    <ErrorMessage title={`${what} could not be loaded.`}>
      {describeError(error)}{" "}
      {onRetry && (
        <button type="button" className="link-button" onClick={onRetry}>
          Try again
        </button>
      )}
    </ErrorMessage>
  );
}

export function EmptyState(props: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{props.title}</strong>
      {props.children && <p className="muted">{props.children}</p>}
      {props.action}
    </div>
  );
}

/**
 * A modal form on the native dialog element: focus is trapped, Escape closes,
 * and the submit button shows progress. onSubmit throws to show an error.
 */
export function FormDialog(props: {
  title: string;
  description?: ReactNode;
  submitLabel: string;
  onClose: () => void;
  onSubmit: () => Promise<void>;
  children: ReactNode;
  danger?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const { onClose } = props;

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

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await props.onSubmit();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      // Dialogs that stay open after submitting (to show a result or details) must be usable again.
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="dialog" aria-labelledby="dialog-title">
      <form className="form" onSubmit={(event) => void submit(event)}>
        <div className="dialog-head">
          <h2 id="dialog-title">{props.title}</h2>
          {props.description && <p className="hint">{props.description}</p>}
        </div>
        {props.children}
        {error && <ErrorMessage title={error} />}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className={`button ${props.danger ? "button-danger" : "button-primary"}`} disabled={busy}>
            {busy ? "Saving" : props.submitLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function Field(props: { label: string; hint?: ReactNode; children: ReactNode; htmlFor: string }) {
  return (
    <div className="field">
      <label htmlFor={props.htmlFor}>{props.label}</label>
      {props.children}
      {props.hint && <span className="field-hint">{props.hint}</span>}
    </div>
  );
}
