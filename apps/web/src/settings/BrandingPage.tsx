import { accentForeground, accentProblem, type Branding, type BrandingOverrides } from "@launchpad/core";
import { type FormEvent, useState } from "react";
import { api, type BrandingSettings } from "../api.js";
import { formatDateTime } from "../lib/model.js";
import { describeError, Field, FormDialog, LoadError, Loading, PageHeader, useLoad } from "../lib/ui.js";
import { ErrorMessage } from "../StatusMessage.js";

const HEX = /^#[0-9a-fA-F]{6}$/;

type Form = {
  productName: string;
  shortName: string;
  logoUrl: string;
  logoDarkUrl: string;
  faviconUrl: string;
  supportUrl: string;
  accentLight: string;
  accentDark: string;
  poweredBy: boolean;
};

function toForm(b: Branding): Form {
  return {
    productName: b.productName,
    shortName: b.shortName,
    logoUrl: b.logoUrl ?? "",
    logoDarkUrl: b.logoDarkUrl ?? "",
    faviconUrl: b.faviconUrl ?? "",
    supportUrl: b.supportUrl ?? "",
    accentLight: b.accent.light ?? "",
    accentDark: b.accent.dark ?? "",
    poweredBy: b.poweredBy,
  };
}

/** Only fields that differ from the environment defaults are saved, so env changes still flow through. */
export function toOverrides(form: Form, defaults: Branding): BrandingOverrides {
  const out: BrandingOverrides = {};
  const text = (key: "productName" | "shortName", value: string) => {
    if (value.trim() && value.trim() !== defaults[key]) out[key] = value.trim();
  };
  const url = (key: "logoUrl" | "logoDarkUrl" | "faviconUrl" | "supportUrl", value: string) => {
    if (value.trim() && value.trim() !== defaults[key]) out[key] = value.trim();
  };
  text("productName", form.productName);
  text("shortName", form.shortName);
  url("logoUrl", form.logoUrl);
  url("logoDarkUrl", form.logoDarkUrl);
  url("faviconUrl", form.faviconUrl);
  url("supportUrl", form.supportUrl);
  const accent: { light?: string; dark?: string } = {};
  if (form.accentLight && form.accentLight.toUpperCase() !== defaults.accent.light?.toUpperCase()) accent.light = form.accentLight.toUpperCase();
  if (form.accentDark && form.accentDark.toUpperCase() !== defaults.accent.dark?.toUpperCase()) accent.dark = form.accentDark.toUpperCase();
  if (accent.light || accent.dark) out.accent = accent;
  if (form.poweredBy !== defaults.poweredBy) out.poweredBy = form.poweredBy;
  return out;
}

function AccentField(props: { id: string; label: string; theme: "light" | "dark"; value: string; fallback: string; onChange: (v: string) => void }) {
  const problem = props.value && HEX.test(props.value) ? accentProblem(props.value, props.theme) : undefined;
  const invalid = props.value !== "" && !HEX.test(props.value);
  return (
    <Field
      label={props.label}
      htmlFor={props.id}
      hint={
        invalid
          ? "Use a six-digit hex color such as #2952CC."
          : problem
            ? problem
            : props.value
              ? "Passes 4.5:1 contrast."
              : `Empty uses the default ${props.fallback}.`
      }
    >
      <div className="color-input">
        <input
          type="color"
          aria-label={`${props.label} picker`}
          value={HEX.test(props.value) ? props.value : props.fallback}
          onChange={(e) => props.onChange(e.target.value.toUpperCase())}
        />
        <input
          id={props.id}
          className="mono"
          placeholder={props.fallback}
          value={props.value}
          aria-invalid={invalid || !!problem}
          onChange={(e) => props.onChange(e.target.value.trim())}
        />
      </div>
    </Field>
  );
}

function Preview({ form }: { form: Form }) {
  const custom = HEX.test(form.accentLight);
  const accent = custom ? form.accentLight : "var(--lp-ac)";
  const accentFg = custom ? accentForeground(form.accentLight) : "var(--lp-ac-fg)";
  return (
    <aside className="panel stack-tight" aria-labelledby="preview-title">
      <h2 id="preview-title">Preview</h2>
      <div className="brand-preview">
        <div className="brand-preview-bar">
          {form.logoUrl ? (
            <img src={form.logoUrl} alt="" className="shell-logo" />
          ) : (
            <strong>{form.productName || "Product name"}</strong>
          )}
        </div>
        <div className="brand-preview-body">
          <span className="brand-preview-nav" style={{ color: accent }}>
            Projects
          </span>
          <button type="button" className="button button-small" style={{ background: accent, borderColor: accent, color: accentFg }} tabIndex={-1}>
            Primary action
          </button>
          {form.poweredBy && <span className="hint">Powered by Agentic Launchpad</span>}
        </div>
      </div>
      <p className="hint">
        Only the accent, names, logos, favicon and support link are brandable. Status colors stay fixed so gate results read the same in
        every install.
      </p>
    </aside>
  );
}

function BrandingForm({ data, onSaved }: { data: BrandingSettings; onSaved: () => void }) {
  const [form, setForm] = useState<Form>(() => toForm(data.effective));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  const [resetting, setResetting] = useState(false);
  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setSaved(false);
    setForm((f) => ({ ...f, [key]: value }));
  };
  const hasOverrides = Object.keys(data.overrides).length > 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.saveBranding(toOverrides(form, data.defaults));
      setSaved(true);
      onSaved();
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="form-layout" onSubmit={(event) => void submit(event)}>
        <section className="panel form">
          <h2>Names</h2>
          <Field label="Product name" htmlFor="b-name" hint="Shown in the sidebar, the sign-in page and the browser tab.">
            <input id="b-name" required maxLength={60} value={form.productName} onChange={(e) => set("productName", e.target.value)} />
          </Field>
          <Field label="Short name" htmlFor="b-short" hint="Used where space is tight.">
            <input id="b-short" required maxLength={24} value={form.shortName} onChange={(e) => set("shortName", e.target.value)} />
          </Field>
          <h2>Logos and links</h2>
          <Field label="Logo URL" htmlFor="b-logo" hint="An https URL or a path starting with /. Replaces the product name in the sidebar.">
            <input id="b-logo" value={form.logoUrl} placeholder="https://" onChange={(e) => set("logoUrl", e.target.value)} />
          </Field>
          <Field label="Logo URL for the dark theme" htmlFor="b-logo-dark" hint="Optional. Falls back to the logo above.">
            <input id="b-logo-dark" value={form.logoDarkUrl} placeholder="https://" onChange={(e) => set("logoDarkUrl", e.target.value)} />
          </Field>
          <Field label="Favicon URL" htmlFor="b-favicon">
            <input id="b-favicon" value={form.faviconUrl} placeholder="https://" onChange={(e) => set("faviconUrl", e.target.value)} />
          </Field>
          <Field label="Support URL" htmlFor="b-support" hint="Where people go for help, such as your internal portal.">
            <input id="b-support" value={form.supportUrl} placeholder="https://" onChange={(e) => set("supportUrl", e.target.value)} />
          </Field>
          <h2>Accent color</h2>
          <div className="two-col">
            <AccentField id="b-ac-light" label="Light theme" theme="light" value={form.accentLight} fallback="#2952CC" onChange={(v) => set("accentLight", v)} />
            <AccentField id="b-ac-dark" label="Dark theme" theme="dark" value={form.accentDark} fallback="#7C9CFF" onChange={(v) => set("accentDark", v)} />
          </div>
          <label className="check">
            <input type="checkbox" checked={form.poweredBy} onChange={(e) => set("poweredBy", e.target.checked)} />
            Show "Powered by Agentic Launchpad" in the footer
          </label>
          {error && <ErrorMessage title={error} />}
          <div className="row">
            <button type="submit" className="button button-primary" disabled={busy}>
              {busy ? "Saving" : "Save branding"}
            </button>
            {hasOverrides && (
              <button type="button" className="button" onClick={() => setResetting(true)}>
                Reset to defaults
              </button>
            )}
            {saved && (
              <span className="hint" role="status">
                Saved. Everyone sees it on their next page load.
              </span>
            )}
          </div>
          {data.updatedAt && (
            <p className="hint">
              Last changed by {data.updatedBy} on {formatDateTime(data.updatedAt)}.
            </p>
          )}
        </section>
        <Preview form={form} />
      </form>
      {resetting && (
        <FormDialog
          title="Reset branding"
          description="Removes every change made on this page. Values set through LAUNCHPAD_BRAND_* environment variables stay."
          submitLabel="Reset"
          danger
          onClose={() => setResetting(false)}
          onSubmit={async () => {
            await api.resetBranding();
            setResetting(false);
            onSaved();
          }}
        >
          {null}
        </FormDialog>
      )}
    </>
  );
}

export function BrandingPage({ onBrandingChanged }: { onBrandingChanged: () => void }) {
  const [load, reload] = useLoad(() => api.brandingSettings());
  return (
    <main className="shell-main">
      <PageHeader
        eyebrow="Admin"
        title="Branding"
        lead="White-label the portal. Changes here sit on top of the LAUNCHPAD_BRAND_* settings and are recorded in the audit log."
      />
      {load.state === "loading" && <Loading what="branding" />}
      {load.state === "error" && <LoadError what="Branding" error={load.error} onRetry={reload} />}
      {load.state === "ready" && (
        <BrandingForm
          key={load.data.updatedAt ?? "default"}
          data={load.data}
          onSaved={() => {
            reload();
            onBrandingChanged();
          }}
        />
      )}
    </main>
  );
}
