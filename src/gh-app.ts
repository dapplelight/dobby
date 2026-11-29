// Dobby reviews as its own GitHub App (review.app, docs/reviewer.md). The app's private key stays a file on disk (privateKeyPath);
// a JWT (RS256, node crypto) buys a one-hour installation token, cached here until five minutes before it expires. Not configured =
// nothing here runs and the reviewer posts as the owner's gh login, exactly as before.
import { createSign } from "node:crypto"
import { readFileSync } from "node:fs"
import { config, expand } from "./config.ts"
import { readSecrets } from "./notify.ts"

/** privateKeyPath = a .pem file; without it the key comes from the secrets file (REVIEW_APP_KEY_B64), where `dobby review app create` saves it. */
export type AppConfig = { appId: string; installationId?: string; privateKeyPath?: string; keepStatus?: boolean }
/** review.app from the config, with the app id and key from the secrets file (REVIEW_APP_ID, REVIEW_APP_KEY_B64) when the config has none. Not both id and key = no app. */
export const appConfig = (): AppConfig | null => {
  const a = (config().review as { app?: Partial<AppConfig> } | undefined)?.app,
    s = readSecrets()
  const appId = a?.appId ?? s.REVIEW_APP_ID
  return appId && (a?.privateKeyPath || s.REVIEW_APP_KEY_B64) ? { ...a, appId, privateKeyPath: a?.privateKeyPath } : null
}
/** The app's private key (PEM): the file at privateKeyPath, else the one in the secrets file. Never printed. */
export const appPem = (app: AppConfig): string =>
  app.privateKeyPath ? readFileSync(expand(app.privateKeyPath), "utf8") : Buffer.from(readSecrets().REVIEW_APP_KEY_B64 ?? "", "base64").toString("utf8")
/** The check the app posts instead of the "Claude Review" commit status. */
export const CHECK_NAME = "Dobby Review"
export const STATUS_NAME = "Claude Review"
/** The name of the review gate on GitHub: the check with an app, the status without (merge gates, rulesets and notes read this). */
export const gateName = (app = appConfig()) => (app ? CHECK_NAME : STATUS_NAME)

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url")
/** The app's JWT: iat 60 s in the past (clock drift), 9 minutes valid (GitHub allows 10). */
export function appJwt(appId: string, pem: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })),
    body = b64url(JSON.stringify({ iat, exp: iat + 600, iss: appId }))
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(pem)
  return `${head}.${body}.${b64url(sig)}`
}

const GH = "https://api.github.com"
const headers = (auth: string) => ({ authorization: auth, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "dobby-review" })
async function call<T>(fetcher: typeof fetch, method: string, path: string, auth: string, body?: object): Promise<T> {
  const res = await fetcher(`${GH}${path}`, {
    method,
    headers: { ...headers(auth), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  })
  const j = (await res.json().catch(() => ({}))) as T & { message?: string }
  if (!res.ok) throw new Error(`GitHub ${res.status} on ${method} ${path}: ${j.message ?? "no message"}`)
  return j
}

const cache = new Map<string, { token: string; exp: number }>()
export const clearTokenCache = () => cache.clear()
/** An installation token for the repo (owner/name): the configured installation, else the one GitHub names for the repo. Cached. */
export async function installationToken(repo: string, o: { app?: AppConfig; fetcher?: typeof fetch; now?: number; pem?: string } = {}): Promise<string> {
  const app = o.app ?? appConfig(),
    fetcher = o.fetcher ?? fetch,
    now = o.now ?? Date.now()
  if (!app) throw new Error("review.app is not configured")
  const jwt = `Bearer ${appJwt(app.appId, o.pem ?? appPem(app), now)}`
  const id = app.installationId ?? String((await call<{ id: number }>(fetcher, "GET", `/repos/${repo}/installation`, jwt)).id)
  const hit = cache.get(id)
  if (hit && hit.exp - 5 * 60_000 > now) return hit.token
  const t = await call<{ token: string; expires_at: string }>(fetcher, "POST", `/app/installations/${id}/access_tokens`, jwt)
  cache.set(id, { token: t.token, exp: Date.parse(t.expires_at) || now + 3600_000 })
  return t.token
}
/** The app's slug and the login its reviews show (`<slug>[bot]`), which the commands pass answers to (botLogin). */
export async function appIdentity(
  o: { app?: AppConfig; fetcher?: typeof fetch; now?: number; pem?: string } = {},
): Promise<{ slug: string; botLogin: string; name: string; permissions: Record<string, string>; events: string[] }> {
  const app = o.app ?? appConfig()
  if (!app) throw new Error("review.app is not configured")
  const j = await call<{ slug: string; name: string; permissions?: Record<string, string>; events?: string[] }>(
    o.fetcher ?? fetch,
    "GET",
    "/app",
    `Bearer ${appJwt(app.appId, o.pem ?? appPem(app), o.now ?? Date.now())}`,
  )
  return { slug: j.slug, botLogin: `${j.slug}[bot]`, name: j.name, permissions: j.permissions ?? {}, events: j.events ?? [] }
}

/** The review the app leaves: fail = request changes, pass = approve, a skip or an error = a plain comment (it decides nothing). */
export const reviewEvent = (verdict: string, skipped: boolean): "REQUEST_CHANGES" | "APPROVE" | "COMMENT" =>
  skipped || verdict === "error" ? "COMMENT" : verdict === "fail" ? "REQUEST_CHANGES" : verdict === "pass" ? "APPROVE" : "COMMENT"
/** The check-run's conclusion for the same outcome. */
export const checkConclusion = (verdict: string, skipped: boolean, accepted = false): "success" | "failure" | "neutral" =>
  accepted ? "success" : skipped ? "neutral" : verdict === "pass" ? "success" : verdict === "error" ? "neutral" : "failure"

/** What the app needs, for `dobby review app` and docs/reviewer.md. */
export const APP_PERMISSIONS: Record<string, string> = { pull_requests: "write", checks: "write", contents: "read", issues: "write", metadata: "read" }
export const APP_EVENTS = ["pull_request", "issue_comment", "pull_request_review_comment"]
/** Missing or too-weak permissions and missing events of a configured app, in plain words. */
export function appGaps(perms: Record<string, string>, events: string[]): string[] {
  const rank = (v?: string) => (v === "write" || v === "admin" ? 2 : v === "read" ? 1 : 0)
  return [
    ...Object.entries(APP_PERMISSIONS)
      .filter(([k, v]) => rank(perms[k]) < rank(v))
      .map(([k, v]) => `permission ${k}: needs ${v === "write" ? "read and write" : "read"}, has ${perms[k] ?? "none"}`),
    ...APP_EVENTS.filter((e) => !events.includes(e)).map((e) => `event ${e} is not subscribed`),
  ]
}

/** `dobby review app`: what to set up on GitHub, and with an app configured, whether it works on each repo. Never prints the key. */
export async function appCommandText(repos: string[], notes: string[], o: { fetcher?: typeof fetch; app?: AppConfig | null; pem?: string } = {}): Promise<string> {
  const app = o.app === undefined ? appConfig() : o.app
  const setup = [
    "Easiest: run `dobby review app create`. It creates your own private app in one browser click and saves the key to your secrets file.",
    "By hand: create a GitHub App (Settings > Developer settings > GitHub Apps > New), install it on your repos, and download a private key.",
    `Permissions: ${Object.entries(APP_PERMISSIONS)
      .map(([k, v]) => `${k.replace("_", " ")} ${v === "write" ? "read and write" : "read"}`)
      .join(", ")}.`,
    `Events: ${APP_EVENTS.join(", ")}. A webhook URL is not needed (Dobby polls).`,
    'Then in your config: "review": { "app": { "appId": "<App ID>", "privateKeyPath": "~/.config/dobby/<app>.pem" } } (installationId is optional).',
  ]
  const tail = [`If a branch rule requires the "${STATUS_NAME}" check, switch it to "${CHECK_NAME}": with the app on, the old status is no longer posted (review.app.keepStatus keeps it).`, ...notes]
  if (!app) return ["Dobby reviews as your own GitHub login (review.app is not set).", ...setup, ...notes].join("\n")
  const out = [`review.app: app ${app.appId}, key ${app.privateKeyPath ? `file ${app.privateKeyPath}` : "in the secrets file"}.`]
  try {
    const me = await appIdentity({ app, fetcher: o.fetcher, pem: o.pem })
    out.push(`✓ GitHub knows the app: ${me.name} (reviews show as ${me.botLogin}; @${me.botLogin} commands are answered).`)
    const gaps = appGaps(me.permissions, me.events)
    out.push(...(gaps.length ? gaps.map((g) => `✗ ${g}`) : ["✓ permissions and events are all there"]))
  } catch (e) {
    return [...out, `✗ ${(e as Error).message}`, ...setup].join("\n")
  }
  for (const r of repos) {
    try {
      await installationToken(r, { app, fetcher: o.fetcher, pem: o.pem })
      out.push(`✓ ${r}: installed, token ok`)
    } catch (e) {
      out.push(`✗ ${r}: ${(e as Error).message.slice(0, 140)} (install the app on it)`)
    }
  }
  return [...out, ...tail].join("\n")
}
