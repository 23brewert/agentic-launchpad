import type { ReactNode } from "react";

// Status is always icon + word + color, per the UI kit.
function Status({ tone, title, children }: { tone: "error" | "warn"; title: string; children?: ReactNode }) {
  return (
    <div className={`status status-${tone}`} role={tone === "error" ? "alert" : "status"}>
      <svg className="status-icon" viewBox="0 0 16 16" aria-hidden="true">
        {tone === "error" ? (
          <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" />
        ) : (
          <path d="M8 1.5 15 14.5H1Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        )}
        <path d={tone === "error" ? "M8 4.5v4.25M8 11v.5" : "M8 6v4M8 12v.5"} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <div>
        <strong>{title}</strong>
        {children && <div className="status-detail">{children}</div>}
      </div>
    </div>
  );
}

export function ErrorMessage(props: { title: string; children?: ReactNode }) {
  return <Status tone="error" {...props} />;
}

export function WarningMessage(props: { title: string; children?: ReactNode }) {
  return <Status tone="warn" {...props} />;
}
