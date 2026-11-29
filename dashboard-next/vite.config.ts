import { defineConfig } from "vite"

// The new dashboard (setting dashboard.next). Builds to dashboard-next/dist, which dashboard-server.ts serves under /next/ when the setting is on.
// Lives beside dashboard/ so the old one can be deleted in one change.
export default defineConfig({
  root: import.meta.dirname,
  base: "/next/",
  build: { outDir: "dist", emptyOutDir: true },
})
