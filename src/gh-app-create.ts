// `dobby review app create`: each user makes their own private GitHub App through GitHub's app-manifest flow. No hosted server, no shared key:
// a one-shot server on 127.0.0.1 serves a page that posts the manifest to GitHub, GitHub redirects back with a code, the code is traded for
// the app's id, private key and webhook secret, and those go to the user's secrets file (0600). Nothing here prints or returns a secret.
import { randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { readPrivate, writeAtomic } from "./config-edit.ts"
import { privatePath } from "./config.ts"
import { APP_EVENTS, APP_PERMISSIONS, appConfig, appIdentity, type AppConfig } from "./gh-app.ts"
import { setSecret } from "./notify.ts"

export type Created = { id: number | string; slug: string; pem: string; webhookSecret: string }

/** GitHub caps an app name at 34 characters: "Dobby Review (" + login + ")" keeps the first 19 letters of a long login. */
export const appName = (login: string) => `Dobby Review (${login.slice(0, 19)})`
/** The manifest GitHub's create page gets: private app, exactly the permissions and events the reviewer needs. The webhook is off (Dobby polls, so no URL is needed; GitHub just wants one in the form). */
export const manifest = (login: string, redirectUrl: string) => ({
  name: appName(login),
  url: `https://github.com/${login}`,
  hook_attributes: { url: `https://github.com/${login}`, active: false },
  redirect_url: redirectUrl,
  public: false,
  default_permissions: APP_PERMISSIONS,
  default_events: APP_EVENTS,
})

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** The page the browser opens: it posts the manifest to GitHub on load; GitHub shows one "Create GitHub App" button. */
const startPage = (m: object, state: string) =>
  `<!doctype html><meta charset="utf-8"><title>Dobby</title><p>Sending you to GitHub…</p><form id="f" method="post" action="https://github.com/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(m))}"><noscript><button>Continue to GitHub</button></noscript></form><script>document.getElementById("f").submit()</script>`

/** Trade the one-time code GitHub redirected back with for the app's credentials (this call needs no auth). */
async function convert(code: string, fetcher: typeof fetch = fetch): Promise<Created> {
  const res = await fetcher(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "user-agent": "dobby-review" },
    signal: AbortSignal.timeout(15_000),
  })
  const j = (await res.json().catch(() => ({}))) as { id?: number; slug?: string; pem?: string; webhook_secret?: string; message?: string }
  if (!res.ok || !j.id || !j.pem || !j.slug) throw new Error(`GitHub ${res.status} on the app conversion: ${j.message ?? "no app came back"}`)
  return { id: j.id, slug: j.slug, pem: j.pem, webhookSecret: j.webhook_secret ?? "" }
}

/** Save the app to the secrets file (0600): the id, the key as base64 (the file is one line per value) and the webhook secret. Prints nothing. */
function saveApp(c: Created, path?: string) {
  setSecret("REVIEW_APP_ID", String(c.id), path)
  setSecret("REVIEW_APP_KEY_B64", Buffer.from(c.pem).toString("base64"), path)
  if (c.webhookSecret) setSecret("REVIEW_APP_WEBHOOK_SECRET", c.webhookSecret, path)
}

/**
 * The manifest flow: serve on 127.0.0.1 (random port), hand the start URL to `open`, wait for GitHub's redirect, convert the code.
 * The redirect must carry the state we made; a request whose Host is not the local address is refused (DNS rebinding).
 */
export function manifestFlow(o: { login: string; open: (url: string) => void; fetcher?: typeof fetch; timeoutMs?: number }): Promise<Created> {
  const state = randomBytes(16).toString("hex")
  return new Promise<Created>((resolve, reject) => {
    let done = false
    const finish = (f: () => void) => {
      if (!done) {
        done = true
        clearTimeout(timer)
        srv.close()
        srv.closeAllConnections()
        f()
      }
    }
    const timer = setTimeout(() => finish(() => reject(new Error("timed out waiting for GitHub (nothing was created). Run the command again."))), o.timeoutMs ?? 300_000)
    const srv = createServer(async (req, res) => {
      const port = (srv.address() as { port: number }).port,
        u = new URL(req.url ?? "/", `http://127.0.0.1:${port}`)
      const reply = (code: number, body: string) => {
        res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
        res.end(body)
      }
      if (req.headers.host !== `127.0.0.1:${port}`) return reply(400, "bad host")
      if (u.pathname === "/start") return reply(200, startPage(manifest(o.login, `http://127.0.0.1:${port}/callback`), state))
      if (u.pathname !== "/callback") return reply(404, "not found")
      const code = u.searchParams.get("code")
      if (u.searchParams.get("state") !== state || !code) return reply(400, "bad state")
      try {
        const c = await convert(code, o.fetcher)
        reply(200, "<p>Dobby has your app. You can close this tab.</p>")
        finish(() => resolve(c))
      } catch (e) {
        reply(500, "<p>GitHub did not hand over the app. Go back to the terminal.</p>")
        finish(() => reject(e))
      }
    })
    srv.on("error", (e) => finish(() => reject(e)))
    srv.listen(0, "127.0.0.1", () => o.open(`http://127.0.0.1:${(srv.address() as { port: number }).port}/start`))
  })
}

/** Open a URL in the default browser (argument arrays, no shell). Failing quietly is fine: the URL is printed too. */
function openUrl(url: string) {
  const [cmd, ...args] = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["xdg-open", url]
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref()
  } catch {}
}

/** The logo file shipped with Dobby (square PNG, 256px). */
export const LOGO = fileURLToPath(new URL("../assets/dobby-logo.png", import.meta.url))
/** Show the file in the file manager (macOS Finder, Windows Explorer). Elsewhere, or when it fails (headless), nothing happens: the path is printed. */
function revealFile(path: string) {
  const cmd = process.platform === "darwin" ? ["open", "-R", path] : process.platform === "win32" ? ["explorer", `/select,${path}`] : null
  if (cmd)
    try {
      spawn(cmd[0], cmd.slice(1), { stdio: "ignore", detached: true })
        .on("error", () => {})
        .unref()
    } catch {}
}

/** review.repos["owner/name"].auto = "on" for each repo that has no `auto` yet (an owner's own choice stays). Returns the repos changed. */
function enableRepos(repos: string[], file = privatePath()): string[] {
  const priv = readPrivate(file) as { review?: { repos?: Record<string, { auto?: string }> } }
  const rv = (priv.review ??= {}),
    map = (rv.repos ??= {}),
    added: string[] = []
  for (const r of repos)
    if (!map[r]?.auto) {
      map[r] = { ...map[r], auto: "on" }
      added.push(r)
    }
  if (added.length) writeAtomic(file, priv as Record<string, unknown>)
  return added
}

/**
 * `dobby review app create`: reuse the configured app, or make one; then say where to install it and turn automatic review on for the
 * repos. Returns the lines to print: never the key or the webhook secret.
 */
export async function appCreate(o: {
  login: string
  repos: string[]
  open?: (url: string) => void
  reveal?: (path: string) => void
  logo?: string
  say?: (s: string) => void
  fetcher?: typeof fetch
  flow?: typeof manifestFlow
  secrets?: string
  config?: string
}): Promise<string[]> {
  const out: string[] = []
  const have: AppConfig | null = appConfig()
  let slug = ""
  if (have) {
    out.push(`You already have an app (id ${have.appId}); reusing it, not creating another. To make a new one, remove REVIEW_APP_ID and REVIEW_APP_KEY_B64 from your secrets file first.`)
    slug = await appIdentity({ app: have, fetcher: o.fetcher }).then(
      (m) => m.slug,
      (e: Error) => (out.push(`✗ ${e.message}`), ""),
    )
  } else {
    o.say?.(`Opening GitHub. Click "Create GitHub App" for ${appName(o.login)}. This only works on this machine (127.0.0.1); nothing is hosted.`)
    const c = await (o.flow ?? manifestFlow)({ login: o.login, open: o.open ?? openUrl, fetcher: o.fetcher })
    saveApp(c, o.secrets)
    slug = c.slug
    out.push(`✓ Created ${appName(o.login)} (private). Its id, private key and webhook secret are saved to your secrets file (mode 0600); they are not shown.`)
  }
  if (slug) {
    const url = `https://github.com/apps/${slug}/installations/new`
    out.push(`Install it on your repos (only the ones you want reviewed): ${url}`)
    if (!have) (o.open ?? openUrl)(url)
    // Optional last step: GitHub has no manifest or API field for an app logo, so it is one manual drag-in on the app's settings page.
    const settings = `https://github.com/settings/apps/${slug}`,
      logo = o.logo ?? LOGO
    out.push(`Optional, the app's logo: open ${settings} (Display information), then drag it in and save: ${logo}. Skip it and the app keeps GitHub's default icon.`)
    if (!have) {
      ;(o.open ?? openUrl)(settings)
      ;(o.reveal ?? revealFile)(logo)
    }
  }
  if (o.repos.length) {
    const added = enableRepos(o.repos, o.config)
    out.push(
      `Repos Dobby watches: ${o.repos.join(", ")}.`,
      added.length ? `review.repos: auto "on" written for ${added.join(", ")}.` : "review.repos: every one already has its own auto setting; left as it is.",
    )
  } else out.push("Dobby found no repos to review yet. Add one with `dobby config set review.auto on` or a review.repos entry once it does.")
  out.push("Then run `dobby review app` to check the key, permissions and install on each repo. Reviews use your own model settings (review.reviewer, review.riskBump, review.depth, review.engine).")
  return out
}
