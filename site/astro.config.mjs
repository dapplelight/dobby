// @ts-check
import { fileURLToPath } from "node:url"
import react from "@astrojs/react"
import starlight from "@astrojs/starlight"
import signetDocs, { sidebarFrom } from "@dapplelight/signet-docs"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "astro/config"
import { ORDER } from "../src/docs.ts"
import { beta, oneLiner, site, tagline } from "./facts.ts"

const manual = fileURLToPath(new URL("../docs/manual/", import.meta.url))

export default defineConfig({
  site: site.url,
  output: "static",
  redirects: { "/v2": "/" },
  // CLI flags like --ui must stay two hyphens.
  markdown: { smartypants: false },
  // React islands: pre-bundle the CommonJS react-dom entry so the browser gets named exports in dev.
  vite: { plugins: [tailwindcss()], optimizeDeps: { include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] } },
  integrations: [
    react(),
    starlight({
      title: "Dobby",
      description: `${tagline} ${oneLiner}`,
      favicon: "/favicon.svg",
      head: [
        { tag: "meta", attrs: { property: "og:site_name", content: "Dobby" } },
        { tag: "meta", attrs: { property: "og:locale", content: "en_US" } },
        { tag: "meta", attrs: { property: "og:image", content: `${site.url}/og.png` } },
        { tag: "meta", attrs: { property: "og:image:type", content: "image/png" } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        { tag: "meta", attrs: { property: "og:image:alt", content: "Dobby: hand off the backlog, keep the decisions." } },
        { tag: "meta", attrs: { name: "twitter:site", content: "@trydobby" } },
        { tag: "meta", attrs: { name: "twitter:image", content: `${site.url}/og.png` } },
        { tag: "meta", attrs: { name: "twitter:image:alt", content: "Dobby: hand off the backlog, keep the decisions." } },
        { tag: "meta", attrs: { name: "theme-color", content: "#0a0a09" } },
        { tag: "link", attrs: { rel: "icon", href: "/favicon-32.png", sizes: "32x32", type: "image/png" } },
        { tag: "link", attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" } },
        { tag: "link", attrs: { rel: "manifest", href: "/site.webmanifest" } },
      ],
      customCss: ["./src/styles/skills.css"],
      lastUpdated: true,
      // Groups and order come from page frontmatter (sidebar.group, sidebar.order); ORDER is the fallback for plain pages.
      sidebar: sidebarFrom(manual, { order: ORDER, groups: ["Start", "Concepts", "Guides", "Reference"], fallbackGroup: "Manual" }),
      plugins: [
        signetDocs({
          title: "Dobby",
          wordmark: "dobby",
          mark: "./src/components/Mark.astro",
          colors: "./src/styles/colors-d.css",
          repo: site.repo,
          badge: { label: beta.label, note: beta.note },
          license: `${site.license} licensed`,
          nav: [
            { label: "Docs", href: "/docs/install/", match: "/docs/" },
            { label: "CLI", href: "/docs/cli/" },
            { label: "Config", href: "/docs/config/" },
          ],
          llms: { index: "../docs/llms.txt", full: "../docs/llms-full.txt", content: "../docs/manual/" },
        }),
      ],
    }),
  ],
})
