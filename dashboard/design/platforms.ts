// Dobby's theme for each platform, all from design/theme.ts through Signet's own outputs.
//   web     -> webCss(): Signet's toCss for the colours, plus the form and --dobby-* variables (the Vite build injects it)
//   tokens  -> designTokens(): W3C design tokens (Signet's toDesignTokens) for Figma, Style Dictionary, a desktop shell
//   native  -> nativeTheme(): the shape signet-tokens/native gives React Native (camelCase colours, numbers)
import { toCss, toDesignTokens } from "@dapplelight/signet-tokens/theme"
import { extra, form, theme } from "./theme.ts"

const rem = (px: number) => `${px / 16}rem`

export function webCss(): string {
  const v: Record<string, string> = {
    "--dobby-font-sans": form.font.sans.replace(/^([^,]+)/, '"$1"'),
    "--dobby-font-mono": form.font.mono.replace(/^([^,]+)/, '"$1"'),
    "--dobby-spacing": rem(form.spacing),
    "--dobby-motion-fast": `${form.motion.fast}ms`,
    "--dobby-motion-base": `${form.motion.base}ms`,
    "--dobby-motion-ease": `cubic-bezier(${form.motion.ease.join(", ")})`,
    "--dobby-shadow-overlay": form.shadow.overlay,
    "--dobby-target-pointer": rem(form.target.pointer),
    "--dobby-target-touch": rem(form.target.touch),
  }
  for (const [k, x] of Object.entries(form.size)) v[`--dobby-size-${k}`] = rem(x)
  for (const [k, x] of Object.entries(form.weight)) v[`--dobby-weight-${k}`] = String(x)
  for (const [k, x] of Object.entries(form.leading)) v[`--dobby-leading-${k}`] = String(x)
  for (const [k, x] of Object.entries(form.tracking)) v[`--dobby-tracking-${k}`] = `${x}em`
  for (const [k, x] of Object.entries(form.radius)) v[`--dobby-radius-${k}`] = `${x}px`
  for (const [k, x] of Object.entries(extra)) v[`--dobby-${k}`] = x
  return `${toCss(theme, { importBase: false })}\n:root {\n${Object.entries(v)
    .map(([k, x]) => `  ${k}: ${x};`)
    .join("\n")}\n}\n`
}

export const designTokens = () => ({ ...toDesignTokens(theme), form, extra })

const camel = (s: string) => s.replace(/^--/, "").replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())
export function nativeTheme() {
  return {
    colors: Object.fromEntries(Object.entries(theme.dark ?? {}).map(([k, x]) => [camel(k), x])),
    radius: { default: form.radius.md, ...form.radius },
    spacing: form.spacing,
    fontSize: form.size,
    fontWeight: form.weight,
    motion: form.motion,
  }
}
