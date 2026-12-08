// Status is always icon + word + color, per the UI kit.
export function ErrorMessage({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="status status-error" role="alert">
      <svg className="status-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 4.5v4.25M8 11v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <div>
        <strong>{title}</strong>
        {children && <div className="status-detail">{children}</div>}
      </div>
    </div>
  );
}
