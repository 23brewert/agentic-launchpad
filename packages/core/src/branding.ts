import { z } from "zod";
import { accentProblem } from "./contrast.js";

const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "six-digit hex color like #2952CC");
const SafeUrl = z
  .string()
  .max(2048)
  .refine((value) => value.startsWith("/") || /^https:\/\//.test(value), "https URL or a path starting with /");

/**
 * White-label branding. Every field is optional; anything unset falls back to
 * the Agentic Launchpad defaults. Colors override the UI kit accent tokens.
 */
export const Branding = z.object({
  productName: z.string().trim().min(1).max(60),
  shortName: z.string().trim().min(1).max(24),
  logoUrl: SafeUrl.optional(),
  logoDarkUrl: SafeUrl.optional(),
  faviconUrl: SafeUrl.optional(),
  supportUrl: SafeUrl.optional(),
  // Only the accent family follows the brand. Status, neutral, type and chart
  // tokens stay locked so gate states read the same in every install.
  accent: z
    .object({
      light: HexColor.optional(),
      dark: HexColor.optional(),
    })
    .superRefine((accent, ctx) => {
      for (const theme of ["light", "dark"] as const) {
        const value = accent[theme];
        const problem = value && /^#[0-9a-fA-F]{6}$/.test(value) ? accentProblem(value, theme) : undefined;
        if (problem) ctx.addIssue({ code: "custom", path: [theme], message: problem });
      }
    })
    .default({}),
  poweredBy: z.boolean(),
});
export type Branding = z.infer<typeof Branding>;

export const DEFAULT_BRANDING: Branding = {
  productName: "Agentic Launchpad",
  shortName: "Launchpad",
  accent: {},
  poweredBy: false,
};

export const BrandingOverrides = Branding.partial();
export type BrandingOverrides = z.infer<typeof BrandingOverrides>;

/** Applies validated overrides on top of the defaults. */
export function resolveBranding(overrides: unknown = {}): Branding {
  const parsed = BrandingOverrides.parse(overrides);
  const merged = { ...DEFAULT_BRANDING, ...parsed };
  // A custom product name shows "Powered by Agentic Launchpad" unless turned off.
  if (parsed.productName && parsed.poweredBy === undefined) merged.poweredBy = true;
  return Branding.parse(merged);
}

/** Reads branding overrides from LAUNCHPAD_BRAND_* environment variables. */
export function brandingFromEnv(env: Record<string, string | undefined>): Branding {
  const overrides: Record<string, unknown> = {};
  const set = (key: string, value: string | undefined) => {
    if (value !== undefined && value !== "") overrides[key] = value;
  };
  set("productName", env.LAUNCHPAD_BRAND_NAME);
  set("shortName", env.LAUNCHPAD_BRAND_SHORT_NAME);
  set("logoUrl", env.LAUNCHPAD_BRAND_LOGO_URL);
  set("logoDarkUrl", env.LAUNCHPAD_BRAND_LOGO_DARK_URL);
  set("faviconUrl", env.LAUNCHPAD_BRAND_FAVICON_URL);
  set("supportUrl", env.LAUNCHPAD_BRAND_SUPPORT_URL);
  const light = env.LAUNCHPAD_BRAND_ACCENT;
  const dark = env.LAUNCHPAD_BRAND_ACCENT_DARK;
  if (light || dark) overrides.accent = { ...(light ? { light } : {}), ...(dark ? { dark } : {}) };
  if (env.LAUNCHPAD_BRAND_POWERED_BY) overrides.poweredBy = env.LAUNCHPAD_BRAND_POWERED_BY === "true";
  return resolveBranding(overrides);
}
