import { Branding, DEFAULT_BRANDING } from "@launchpad/core";

/** Loads white-label branding from the API, falling back to the defaults. */
export async function loadBranding(): Promise<Branding> {
  try {
    const res = await fetch("/api/v1/branding");
    if (!res.ok) return DEFAULT_BRANDING;
    const parsed = Branding.safeParse(await res.json());
    return parsed.success ? parsed.data : DEFAULT_BRANDING;
  } catch {
    return DEFAULT_BRANDING;
  }
}

/** Applies title, favicon and accent overrides to the document. */
export function applyBranding(branding: Branding): void {
  document.title = branding.productName;

  if (branding.faviconUrl) {
    let link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.append(link);
    }
    link.href = branding.faviconUrl;
  }

  // Colors are validated as six-digit hex by the schema before they reach CSS.
  const rules: string[] = [];
  const derived = "--lp-ac-hover: color-mix(in srgb, var(--lp-ac) 85%, black); --lp-ac-soft: color-mix(in srgb, var(--lp-ac) 14%, var(--lp-sf));";
  if (branding.accent.light) rules.push(`:root { --lp-ac: ${branding.accent.light}; ${derived} }`);
  if (branding.accent.dark) rules.push(`.dark { --lp-ac: ${branding.accent.dark}; ${derived} }`);
  let style = document.getElementById("lp-brand");
  if (rules.length === 0) {
    style?.remove();
    return;
  }
  if (!style) {
    style = document.createElement("style");
    style.id = "lp-brand";
    document.head.append(style);
  }
  style.textContent = rules.join("\n");
}
