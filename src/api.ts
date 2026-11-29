// Max plan API credits ($100/month by default, api.monthlyCredit). They cover the Messages API and `claude -p` run with the key and the
// workspace header (checked 12 Nov; the 17 Oct note that `claude -p` is not covered was wrong). api.claudeKinds picks the claude() kinds that use them.
// Tool-less text calls (brief, 3-bullet summaries, dedupe) go to the Messages API while credits last;
// everything else, and every API failure, stays on `claude -p` and the plan.
// Key: DOBBY_API_KEY in ~/.config/dobby/secrets.env. Never ANTHROPIC_API_KEY: that would move every `claude -p` off the plan.
import { kvGet as get, kvSet as set, type DB } from "./db.ts"
import { readSecrets } from "./notify.ts"
import { config, zoned } from "./config.ts"
import { price } from "./usage.ts"
import { classifySetup, openCause, setupOn } from "./setup-failure.ts"

const MODELS: Record<string, string> = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" }
const RETRY_MS = 24 * 3600_000 // after "credit balance too low", try the API again a day later: picks up the monthly refill by itself

export type Mode = "auto" | "off"

export const apiKey = () => (process.env.DOBBY_API_KEY ?? readSecrets().DOBBY_API_KEY ?? "").trim()

/** Every place that talks to Anthropic with DOBBY_API_KEY goes through these two: an organisation-level key needs billing.workspaceId (not a secret) sent with each call. */
export const workspaceId = (id = config().billing?.workspaceId) => id?.trim() || ""
export const workspaceHeaders = (id?: string): Record<string, string> => (workspaceId(id) ? { "anthropic-workspace-id": workspaceId(id) } : {})
/** The env a Claude Code process gets for the key: Claude Code sends ANTHROPIC_CUSTOM_HEADERS ("Name: value", one per line) on every request. */
export const claudeKeyEnv = (): Record<string, string> => ({ ANTHROPIC_API_KEY: apiKey(), ...(workspaceId() ? { ANTHROPIC_CUSTOM_HEADERS: `anthropic-workspace-id: ${workspaceId()}` } : {}) })

/** One cheap real call with the key (GET /v1/models). Returns the plain-words problem, or "" when the key works. */
export async function probeKey(key: string, fetcher: typeof fetch = fetch, id?: string): Promise<string> {
  try {
    const res = await fetcher("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", ...workspaceHeaders(id) },
      signal: AbortSignal.timeout(10_000),
    })
    if (res.ok) return ""
    const why = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`
    if (/not scoped to a workspace/i.test(why)) return "This key isn't in a workspace: set billing.workspaceId, or create the key inside a workspace in Console."
    return res.status === 401 ? "Anthropic refused the key (401): check DOBBY_API_KEY." : `Anthropic answered ${res.status}: ${why.slice(0, 150)}`
  } catch (e) {
    return `could not reach Anthropic (${(e as Error).message})` // offline is not a bad key: the row stays ok, see checks.ts
  }
}

/**
 * The credit month (api.creditRenewDay, default 1): the credits renew on that day of each month, or the month's last day when it is
 * shorter (31 in a 30-day month = the 30th; February = the 28th or 29th). start/next are epoch ms at local midnight (the configured
 * timezone); daysLeft counts today through the day before the next renewal (1 on the last day).
 */
export function creditMonth(now = Date.now(), renewDay = config().api?.creditRenewDay ?? 1) {
  const d = zoned(now),
    off = d.getTime() - now,
    y = d.getUTCFullYear(),
    m = d.getUTCMonth()
  const on = (yy: number, mm: number) => Date.UTC(yy, mm, Math.min(renewDay, new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate()))
  const today = Date.UTC(y, m, d.getUTCDate())
  const [s, n] = today >= on(y, m) ? [on(y, m), on(y, m + 1)] : [on(y, m - 1), on(y, m)]
  return { start: s - off, next: n - off, daysLeft: Math.round((n - today) / 86400_000) }
}
const staleMs = () => (config().pacing?.staleMinutes ?? 30) * 60_000 // as the builders' reader (lib usageStaleMs): older = no fresh reading

/**
 * The router (owner, 17 Oct): two pools, the plan (weekly limit, lost if unused) and API credits (lost when the credit month renews).
 * An eligible job goes to the credits only when that saves the plan or the credits: the weekly limit is ahead of pace
 * (more used than the share of the week gone), or it is the last api.lastDays (default 5) days of the credit month. Behind pace = the
 * plan has room that would go to waste, so the job stays on it. No reading, or only a stale one = credits: a stale "behind pace" kept
 * every call on the plan while the credits expired unused.
 */
export function apiWanted(db: DB, now = Date.now()): { api: boolean; why: string } {
  if (config().api?.creditPace === "free") return { api: true, why: "api.creditPace is free: the credits go first" }
  const { daysLeft } = creditMonth(now)
  if (daysLeft <= (config().api?.lastDays ?? 5)) return { api: true, why: `last ${daysLeft} day(s) of the credit month` }
  const w = weeklyPace(db, now)
  return { api: w.ahead ?? true, why: w.why } // no fresh reading = credits
}

/** The newest weekly plan reading against the share of the week gone. ahead is undefined when there is no fresh reading. */
function weeklyPace(db: DB, now: number): { ahead?: boolean; why: string } {
  let t: { at: number; week: number; week_reset: number } | undefined
  try {
    t = db.prepare("SELECT at, week, week_reset FROM usage_ticks ORDER BY at DESC LIMIT 1").get() as typeof t
  } catch {} // no usage table yet
  if (!t?.week_reset) return { why: "no usage reading yet" }
  if (now - t.at > staleMs()) return { why: `no fresh usage reading (the last is ${Math.round((now - t.at) / 3600_000)}h old)` }
  const pace = Math.round(100 * Math.min(1, Math.max(0, 1 - (t.week_reset - now) / (7 * 86400_000))))
  return t.week > pace ? { ahead: true, why: `weekly ${t.week}% is ahead of pace (${pace}%)` } : { ahead: false, why: `weekly ${t.week}% is behind pace (${pace}%): the plan has room` }
}

/** Should this call use API credits? Only tool-less calls, with a key, mode auto, not paused by an empty balance, and the router says so. */
export function useApi(db: DB, args: string[], now = Date.now()): boolean {
  const i = args.indexOf("--tools")
  if (i < 0 || args[i + 1] !== "") return false // needs tools: that is Claude Code, which the credits don't cover
  if (!apiKey() || get(db, "api:mode") === "off") return false
  return Number(get(db, "api:paused_until") ?? 0) <= now && apiWanted(db, now).api
}

/**
 * One Messages API call. ok:false means "fall back to claude -p"; an empty balance also pauses the API for a day.
 * No effort setting is sent: `--effort` is a Claude Code flag, and the Messages API only takes effort on some models
 * (not Haiku, which runs most API-credit calls). A rejected field is a 400, which would push every call back onto the plan.
 * Add `output_config: { effort }` for a model only after checking it against that model's docs.
 */
export async function callApi(db: DB, model: string, prompt: string, fetcher: typeof fetch = fetch, now = Date.now()) {
  try {
    const res = await fetcher("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": apiKey(), "anthropic-version": "2023-06-01", ...workspaceHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ model: MODELS[model] ?? model, max_tokens: 4096, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(120_000),
    })
    const j = (await res.json()) as { content?: { type: string; text?: string }[]; usage?: { input_tokens: number; output_tokens: number }; error?: { message?: string } }
    if (!res.ok) {
      const why = j.error?.message ?? `HTTP ${res.status}`
      if (/credit balance/i.test(why)) {
        set(db, "api:paused_until", String(now + RETRY_MS))
        set(db, "api:last_empty", new Date(now).toISOString())
        if (setupOn()) openCause(db, classifySetup(why)!, now) // setupFailures: one 🩺 setup card, not a quiet failure of every explain call
      }
      return { ok: false as const, reason: `api: ${why.slice(0, 200)}` }
    }
    const text = (j.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("")
    return { ok: true as const, text, input_tokens: j.usage?.input_tokens, output_tokens: j.usage?.output_tokens }
  } catch (e) {
    return { ok: false as const, reason: `api: ${(e as Error).message}` }
  }
}

// ---- Claude Code runs on the credits (api.claudeKinds) ----------------------------------------------------------------
// The credits cover `claude -p` too, with the key plus the workspace header and no OAuth token in its env (checked 12 Nov).

/** The balance the owner read off the Claude Console (`dobby api balance <amount>`), if set in the current credit month (a renewal drops it). */
export function creditBalance(db: DB, now = Date.now()): { amount: number; at: string } | undefined {
  try {
    const b = JSON.parse(get(db, "api:balance") ?? "null") as { amount: number; at: string } | null
    return b && Number.isFinite(b.amount) && b.at >= new Date(creditMonth(now).start).toISOString() ? b : undefined
  } catch {
    return undefined
  }
}

/**
 * Credit spend this credit month: every run billed to the credits (runs.credit), at its reported cost_usd. After `dobby api balance`,
 * it is monthlyCredit minus that balance, plus the runs after it was set (the Console's number is the truth, Dobby's own sum is not).
 */
export function creditSpent(db: DB, now = Date.now()): number {
  const b = creditBalance(db, now),
    from = b ? b.at : new Date(creditMonth(now).start).toISOString()
  const s = (db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) s FROM runs WHERE credit=1 AND at ${b ? ">" : ">="} ?`).get(from) as { s: number }).s
  return b ? Math.max(0, (config().api?.monthlyCredit ?? 100) - b.amount) + s : s
}

/**
 * Pacing so the credits last to the renewal: by now at most api.monthlyCredit (default $100) × the share of the credit month gone may be
 * spent. Kinds earlier in api.claudeKinds get more of that: kind i of n runs on the credits while spend is under allowance × (n − i) / n,
 * so the first kind can use all of it and the last only 1/n. In the last api.lastDays days (default 5) anything left goes (the sweep).
 * api.creditPace: even (default) = the above; week = also past the share whenever the weekly plan is ahead of pace (a fresh reading);
 * free = no monthly pace, the credits go first until used up.
 */
export function creditPace(db: DB, kind: string, now = Date.now()) {
  const monthly = config().api?.monthlyCredit ?? 100,
    cm = creditMonth(now),
    kinds = config().api?.claudeKinds ?? []
  const spent = creditSpent(db, now),
    left = Math.max(0, monthly - spent)
  const allowance = monthly * Math.min(1, Math.max(0, (now - cm.start) / (cm.next - cm.start)))
  const i = kinds.indexOf(kind),
    share = i < 0 ? 0 : (allowance * (kinds.length - i)) / kinds.length
  const sweep = cm.daysLeft <= (config().api?.lastDays ?? 5)
  const mode = config().api?.creditPace ?? "even"
  const free = mode === "free",
    ahead = mode === "week" && !sweep && spent >= share && weeklyPace(db, now).ahead === true
  const ok = i >= 0 && left > 0 && (free || sweep || ahead || spent < share)
  return {
    ok,
    spent,
    left,
    allowance,
    sweep,
    why:
      i < 0
        ? "not in api.claudeKinds"
        : left <= 0
          ? "the month's credits are used up"
          : free
            ? "api.creditPace is free: no monthly pace"
            : sweep
              ? "last days of the credit month: the rest goes"
              : ahead
                ? "past the even share: the weekly plan is ahead of pace"
                : ok
                  ? `$${spent.toFixed(2)} spent, under the pace ($${share.toFixed(2)} for ${kind})`
                  : `$${spent.toFixed(2)} spent: at the pace for ${kind} ($${share.toFixed(2)})`,
  }
}

/** Does this kind of claude() run go on the credits now? A key, mode not off, not paused (a refusal pauses until the renewal), and the pace allows. */
export function creditKind(db: DB, kind: string, now = Date.now()): boolean {
  if (!(config().api?.claudeKinds ?? []).includes(kind) || !apiKey() || get(db, "api:mode") === "off" || Number(get(db, "api:paused_until") ?? 0) > now) return false
  return creditPace(db, kind, now).ok
}

/** api.reviewDepth = deep: a review the depth gate did not pick as deep (level quick, standard or unset) stays on the plan. Default all: nothing is held back. */
export const planOnly = (level: string | undefined, depth = config().api?.reviewDepth ?? "all") => depth === "deep" && level !== "deep"

const AUTH_ENV = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH)|^CLAUDE_CODE_USE_(BEDROCK|VERTEX)$/
/** The env of a credit-billed spawn: every other Claude login removed (an OAuth token would win and bill the plan), then the key and workspace header. */
export function creditEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
  const env = { ...base }
  for (const k of Object.keys(env)) if (AUTH_ENV.test(k)) delete env[k]
  return { ...env, ...claudeKeyEnv() }
}
/** The key never reaches a log line, a run reason or a post. */
/** What a Messages API call cost at list prices (the API reports tokens, not dollars). */
export const apiCost = (model: string, input = 0, output = 0) => {
  const p = price(MODELS[model] ?? model, input)
  return (input * p.in + output * p.out) / 1e6
}
export const redactKey = (s: string, key = apiKey()) => (key && s ? s.split(key).join("[DOBBY_API_KEY]") : s)

/** A refusal of the credits themselves (empty balance, bad key, no workspace): not the work's fault, so the caller reruns it on the plan. */
export const CREDIT_REFUSED = /credit balance|not scoped to a workspace|invalid x-api-key|authentication_error|permission_error|\b(401|403)\b/i
/** Credits refused: pause them until the renewal and tell the owner once per pause. */
export function creditsRefused(db: DB, reason: string, tell: (text: string) => void, now = Date.now()) {
  const until = creditMonth(now).next
  if (Number(get(db, "api:paused_until") ?? 0) >= until) return
  set(db, "api:paused_until", String(until))
  tell(
    `The API credits refused a run (${redactKey(reason).slice(0, 160)}). I moved it to your plan and keep every run there until the credits renew on ${new Date(until).toDateString()}. \`dobby api on\` tries them again sooner.`,
  )
}

/** `dobby api [on|off|status|balance <amount>]`: auto (use credits, fall back on empty) or off (plan only); balance = the credit left, from the Claude Console. */
export function apiCommand(db: DB, arg = "status", now = Date.now(), amount?: string): string {
  if (arg === "balance") {
    const n = Number((amount ?? "").replace(/^\$/, ""))
    if (!amount?.trim() || !Number.isFinite(n) || n < 0) return "Usage: dobby api balance <amount>, the credit left in dollars, e.g. 12.51 (Claude Console, platform.claude.com/settings/billing)."
    set(db, "api:balance", JSON.stringify({ amount: n, at: new Date(now).toISOString() }))
    arg = "status"
  }
  if (arg === "on") {
    set(db, "api:mode", "auto")
    set(db, "api:paused_until", null)
    arg = "status"
  }
  if (arg === "off") {
    set(db, "api:mode", "off")
    return "API credits: off. Every call uses your Claude plan."
  }
  const paused = Number(get(db, "api:paused_until") ?? 0)
  const used = db
    .prepare("SELECT COUNT(*) n, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o FROM runs WHERE model LIKE 'api:%' AND at>=?")
    .get(new Date(now - 30 * 86400_000).toISOString()) as { n: number; i: number; o: number }
  const state = !apiKey()
    ? "no DOBBY_API_KEY in secrets.env, so everything uses your plan"
    : get(db, "api:mode") === "off"
      ? "off (plan only)"
      : paused > now
        ? `credits ran out; on the plan until ${new Date(paused).toLocaleString("en-IN")}, then it tries the API again`
        : `on: text-only calls use API credits when it helps (now: ${apiWanted(db, now).why}), the rest use your plan`
  const cm = creditMonth(now),
    n = (db.prepare("SELECT COUNT(*) n FROM runs WHERE credit=1 AND at >= ?").get(new Date(cm.start).toISOString()) as { n: number }).n
  const kinds = config().api?.claudeKinds ?? [],
    pace = creditPace(db, kinds[0] ?? "", now)
  const renew = new Date(cm.next).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: config().timezone })
  const rd = config().api?.reviewDepth ?? "all",
    mode = config().api?.creditPace ?? "even"
  const modeText = {
    even: "even (spread evenly over the credit month)",
    week: "week (past the even share whenever the weekly plan is ahead of pace)",
    free: "free (no monthly pace, the credits go first until used up)",
  }[mode]
  const bal = creditBalance(db, now),
    setOn = bal ? `, set from the console on ${new Date(bal.at).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: config().timezone })}` : ""
  const lines = [
    `Credit month: renews ${renew} (${cm.daysLeft} day(s) left; api.creditRenewDay). Spent: \$${pace.spent.toFixed(2)} on ${n} runs; about \$${pace.left.toFixed(2)} of \$${config().api?.monthlyCredit ?? 100} left${setOn} (api.monthlyCredit).`,
    kinds.length
      ? `Claude Code runs on the credits (api.claudeKinds, first gets most): ${kinds.join(", ")}. Pace allowance by now: \$${pace.allowance.toFixed(2)}${pace.sweep ? " (last days: the rest goes)" : ""}; now: ${paused > now ? "paused" : pace.why}.`
      : "Claude Code runs stay on the plan (api.claudeKinds is empty).",
    `Credit pace (api.creditPace): ${modeText}.`,
    `Reviews on the credits (api.reviewDepth): ${rd === "deep" ? "deep only (risky paths, big diffs, a second reviewer); quick reviews use your plan" : "all (every review in api.claudeKinds)"}.`,
  ]
  return `API credits: ${state}.\n${lines.join("\n")}\nLast 30 days on the API: ${used.n} calls, ${used.i.toLocaleString("en-IN")} in / ${used.o.toLocaleString("en-IN")} out tokens.`
}
