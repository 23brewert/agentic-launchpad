/**
 * Launchpad design tokens. Source of truth: the "Agentic Launchpad UI kit"
 * canvas. Keep this file and tokens.css in sync; tokens.test.ts checks it.
 */

export const color = {
  light: {
    bg: "#F5F6F8",
    sf: "#FFFFFF",
    sf2: "#F0F2F5",
    bd: "#DCE0E6",
    bd2: "#C5CBD4",
    tx: "#111827",
    tx2: "#4B5563",
    tx3: "#5F6B7A",
    ac: "#2952CC",
    "ac-hover": "#2045B0",
    "ac-fg": "#FFFFFF",
    "ac-soft": "#E8EEFC",
    "ok-fg": "#157F3B",
    "ok-bg": "#E3F3E8",
    "warn-fg": "#93570A",
    "warn-bg": "#FCF0DA",
    "error-fg": "#C4271D",
    "error-bg": "#FCE8E6",
    "waived-fg": "#6B46C1",
    "waived-bg": "#EFEAFB",
    "neutral-fg": "#4B5563",
    "neutral-bg": "#ECEEF2",
    "chart-1": "#257de0",
    "chart-2": "#f47230",
    "chart-3": "#00b894",
  },
  dark: {
    bg: "#0D1015",
    sf: "#151920",
    sf2: "#1C2129",
    bd: "#2A303A",
    bd2: "#3A414D",
    tx: "#E7EAF0",
    tx2: "#AEB6C2",
    tx3: "#8E97A5",
    ac: "#7C9CFF",
    "ac-hover": "#9BB3FF",
    "ac-fg": "#0D1015",
    "ac-soft": "#1B2645",
    "ok-fg": "#5BC883",
    "ok-bg": "#12281B",
    "warn-fg": "#EDB25A",
    "warn-bg": "#2D2312",
    "error-fg": "#FF8076",
    "error-bg": "#341A1B",
    "waived-fg": "#B9A0FF",
    "waived-bg": "#261F3D",
    "neutral-fg": "#AEB6C2",
    "neutral-bg": "#222833",
    "chart-1": "#338ced",
    "chart-2": "#e76624",
    "chart-3": "#00a888",
  },
} as const;

export type ColorToken = keyof typeof color.light;

/** Status kinds. Running uses the accent. Always render icon + word + color. */
export const STATUSES = ["ok", "warn", "error", "waived", "neutral"] as const;
export type Status = (typeof STATUSES)[number];

export const font = {
  sans: '"Inter", ui-sans-serif, system-ui, sans-serif',
  mono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
  weights: { regular: 400, medium: 500, semibold: 600 },
} as const;

/** [font-size px, line-height px] */
export const typeScale = {
  display: [32, 40],
  h1: [24, 32],
  h2: [18, 24],
  h3: [15, 20],
  body: [14, 20],
  small: [13, 18],
  label: [12, 16],
} as const;

/** Spacing named by multiple of 4 px, so new steps never rename existing ones. */
export const space = {
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32,
  10: 40,
  12: 48,
  16: 64,
} as const;

export const radius = { input: 4, badge: 4, button: 6, panel: 8 } as const;

export const size = { control: 36, tableRow: 44 } as const;

/** Overlays only: menus, dialogs, toasts. */
export const shadow = {
  overlay: "0 1px 2px rgba(17, 24, 39, 0.06), 0 8px 24px rgba(17, 24, 39, 0.12)",
} as const;

/** Focus ring: 2px solid accent, offset 2px. */
export const focusRing = { width: 2, offset: 2, color: "ac" } as const;
