/** WCAG 2.x contrast helpers for brand accent validation. */

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export const MIN_CONTRAST = 4.5;

/** Surfaces from the UI kit tokens; accent text must read on these. */
export const SURFACE = { light: "#FFFFFF", dark: "#151920" } as const;
const FG_LIGHT = "#FFFFFF";
const FG_DARK = "#111827";

/** Text color on an accent fill: white when it passes 4.5:1, else near-black. */
export function accentForeground(accent: string): string {
  return contrastRatio(accent, FG_LIGHT) >= MIN_CONTRAST ? FG_LIGHT : FG_DARK;
}

/** Returns why an accent fails, or undefined when it is usable in that theme. */
export function accentProblem(accent: string, theme: keyof typeof SURFACE): string | undefined {
  const onSurface = contrastRatio(accent, SURFACE[theme]);
  if (onSurface < MIN_CONTRAST) {
    return `${theme} accent ${accent} is ${onSurface.toFixed(2)}:1 against the surface; needs ${MIN_CONTRAST}:1`;
  }
  const fg = accentForeground(accent);
  const onFill = contrastRatio(accent, fg);
  if (onFill < MIN_CONTRAST) {
    return `${theme} accent ${accent} gives ${onFill.toFixed(2)}:1 for button text; needs ${MIN_CONTRAST}:1`;
  }
  return undefined;
}
