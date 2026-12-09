import { Branding, DEFAULT_BRANDING, accentForeground } from "@launchpad/core";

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
    link.removeAttribute("type");
    link.href = branding.faviconUrl;
  } else if (branding.productName !== DEFAULT_BRANDING.productName) {
    // White-labeled without its own favicon: drop the Agentic Launchpad one.
    document.querySelector("link[rel='icon'][href='/favicon.svg']")?.remove();
  }

  // Colors are validated as six-digit hex with 4.5:1 contrast before they reach CSS.
  // Only the accent family follows the brand; every other token stays locked.
  const rules: string[] = [];
  const hover = "--lp-ac-hover: color-mix(in srgb, var(--lp-ac) 85%, black);";
  if (branding.accent.light) {
    const ac = branding.accent.light;
    rules.push(`:root { --lp-ac: ${ac}; --lp-ac-fg: ${accentForeground(ac)}; ${hover} --lp-ac-soft: color-mix(in srgb, var(--lp-ac) 10%, white); }`);
  }
  if (branding.accent.dark) {
    const ac = branding.accent.dark;
    rules.push(`.dark { --lp-ac: ${ac}; --lp-ac-fg: ${accentForeground(ac)}; ${hover} --lp-ac-soft: color-mix(in srgb, var(--lp-ac) 25%, var(--lp-bg)); }`);
  }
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
