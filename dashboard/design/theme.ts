// Dobby's design system: one platform-neutral source, written as Dobby's own theme on Signet's theme contract
// (signet-tokens CONTRACT.md). Colours are a Signet `Theme`, so Signet's own mechanism turns them into web CSS (toCss),
// W3C design tokens (toDesignTokens) and native objects. `form` holds the contract's geometry, type and motion, also Dobby's own.
// No Signet preset look is used: every value below is Dobby's. Plain data and pure functions only: no DOM, no React.
import type { Theme } from "@dapplelight/signet-tokens/theme"

/** Dark only: the owner reads it at all hours. Colour carries meaning only: `primary` is the primary action and focus,
 *  `destructive` / `accent-red` is broken. Result states (pass, merged, waiting) have their own quiet hues in `extra`, shown with an icon and a word. */
const dark = {
  // Surfaces: warm near-black, lifted in small steps
  "--bg-base": "#0d0d0c",
  "--background": "#0d0d0c",
  "--bg-surface": "#151513",
  "--card": "#151513",
  "--bg-elevated": "#1e1e1b",
  "--popover": "#1e1e1b",
  "--secondary": "#1e1e1b",
  "--muted": "#1e1e1b",
  "--accent": "#292925",
  // Lines
  "--border-subtle": "#201f1c",
  "--border-default": "#2a2925",
  "--border": "#2a2925",
  "--border-strong": "#3d3c36",
  "--input": "#3d3c36",
  // Ink (contrast on --bg-base): 15.6, 8.6, 5.6:1; hint = muted; disabled carries no information
  "--text-primary": "#edece6",
  "--foreground": "#edece6",
  "--card-fg": "#edece6",
  "--popover-fg": "#edece6",
  "--secondary-fg": "#edece6",
  "--accent-fg": "#edece6",
  "--text-secondary": "#b3b1a7",
  "--muted-fg": "#b3b1a7",
  "--text-muted": "#8f8d84",
  "--text-hint": "#8f8d84",
  "--text-disabled": "#5c5a53",
  "--text-inverse": "#0d0d0c",
  // The one accent: the primary action, focus, live
  "--primary": "#3fe08a",
  "--primary-fg": "#06220f",
  "--ring": "#3fe08a",
  "--focus-ring": "#3fe08a",
  "--focus-ring-offset": "#0d0d0c",
  "--accent-primary": "#3fe08a",
  "--accent-primary-fg": "#06220f",
  "--accent-primary-subtle": "#3fe08a1f",
  // The one colour for broken
  "--destructive": "#f0a35e",
  "--accent-red": "#f0a35e",
  "--accent-red-subtle": "#f0a35e1f",
  "--accent-red-fg": "#0d0d0c",
  "--accent-amber": "#f0a35e",
  "--accent-amber-subtle": "#f0a35e1f",
  // Neutral on purpose
  "--accent-green": "#b3b1a7",
  "--accent-green-subtle": "#b3b1a714",
  "--accent-blue": "#b3b1a7",
  "--accent-blue-subtle": "#b3b1a714",
  // Charts: one ink, a quieter ink, broken; series are labelled in words, never told apart by hue
  "--chart-1": "#edece6",
  "--chart-2": "#8f8d84",
  "--chart-3": "#5c5a53",
  "--chart-4": "#f0a35e",
  "--chart-5": "#3fe08a",
  "--chart-6": "#3d3c36",
}

export const theme: Theme = { brand: "#3fe08a", base: "editorial", dark, adjustments: [] }

/** The contract's form tokens, Dobby's values. px unless noted. */
export const form = {
  font: { sans: "Geist Variable, ui-sans-serif, system-ui, sans-serif", display: "Geist Variable, ui-sans-serif, system-ui, sans-serif", mono: "Geist Mono Variable, ui-monospace, monospace" },
  /** Each step has one job: meta 13, secondary 14, body 15, row title 17, section 22, page 30, figure 44. */
  size: { xs: 13, sm: 14, base: 15, lg: 17, xl: 22, page: 30, figure: 44 },
  weight: { normal: 400, medium: 500, semibold: 600, bold: 650 },
  leading: { tight: 1.15, snug: 1.35, body: 1.55 },
  tracking: { display: -0.025, figure: -0.035 }, // em, 22 px and up
  spacing: 4, // the density unit: p-4 is 16 px
  radius: { sm: 6, md: 8, lg: 8, xl: 12, "2xl": 12, "4xl": 12, full: 9999 },
  motion: { fast: 120, base: 200, ease: [0.2, 0.8, 0.2, 1] as const },
  shadow: { overlay: "0 12px 32px #00000080, 0 2px 6px #0000004d" },
  target: { pointer: 36, touch: 44 },
} as const

/** Dobby's own tokens beyond the contract (CSS: --dobby-*). */
export const extra = {
  "surface-hover": "#292925",
  "primary-hover": "#5ee99c",
  "input-hover": "#55534c",
  // State colours for results (Activity, Reviews, ticket steps), always with an icon and a word, never colour alone.
  // Contrast on --bg-base: pass 9.6, merged 8.1, waiting 7.4:1. Orange stays broken, green stays the primary action.
  "state-pass": "#6cc5b0",
  "state-merged": "#b39df0",
  "state-wait": "#93a7c6",
} as const
