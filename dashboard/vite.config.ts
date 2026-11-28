import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"
import { webCss } from "./design/platforms.ts"

/** `virtual:dobby-theme.css`: Dobby's theme (design/theme.ts) as CSS, made by Signet's toCss at build time. */
const dobbyTheme = (): Plugin => ({
  name: "dobby-theme",
  resolveId: (id) => (id === "virtual:dobby-theme.css" ? "\0dobby-theme.css" : null),
  load: (id) => (id === "\0dobby-theme.css" ? webCss() : null),
})

// Builds to dashboard/dist, which dashboard-server.ts serves. Dev: `vite --config dashboard/vite.config.ts` proxies /api to a running dashboard.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [dobbyTheme(), react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true, manifest: true }, // the manifest is what scripts/check-bundle.ts reads
  server: { proxy: { "/api": "http://127.0.0.1:4710" } },
})
