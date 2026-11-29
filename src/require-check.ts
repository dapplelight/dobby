// review.requireCheck (per repo through review.repos): GitHub itself blocks a merge until Dobby's review gate passed, through a
// repository ruleset of Dobby's own, named RULESET, on the default branch. "off" (default) = no ruleset, and Dobby's own one is removed;
// "public" = public repos; "where-possible" = public repos and private ones on a paid plan (rulesets on private repos need Pro, Team or
// Enterprise). Uses the owner's gh login. Only Dobby's own ruleset is ever created, changed or removed: other rules are never touched.
import type { DB } from "./db.ts"

export const RULESET = "Dobby review gate"
export const FREE_NOTE = "private repo on GitHub Free: merge block needs Pro; Dobby still gates its own merges"
export type Gh = (args: string[], body?: object) => { ok: boolean; out: string }
type Ruleset = { id: number; name: string }

const json = <T>(r: { ok: boolean; out: string }): T | null => {
  try {
    return r.ok ? (JSON.parse(r.out) as T) : null
  } catch {
    return null
  }
}
const forbidden = (r: { ok: boolean; out: string }) => !r.ok && /\b403\b|forbidden|must have admin|resource not accessible/i.test(r.out)

/** Can this repo carry the ruleset under the setting? Visibility from the repo, plan from its owner (user or organisation). */
function supported(gh: Gh, slug: string, setting: string): { ok: boolean; why: string } {
  if (setting === "off") return { ok: false, why: "review.requireCheck is off" }
  const repo = json<{ private: boolean; owner: { login: string; type: string } }>(gh([`repos/${slug}`]))
  if (!repo) return { ok: false, why: "could not read the repo" }
  if (!repo.private) return { ok: true, why: "public repo" }
  if (setting !== "where-possible") return { ok: false, why: "private repo (review.requireCheck is public)" }
  const plan = json<{ plan?: { name?: string } }>(gh([repo.owner.type === "Organization" ? `orgs/${repo.owner.login}` : "user"]))?.plan?.name?.toLowerCase()
  return plan && plan !== "free" ? { ok: true, why: `private repo on GitHub ${plan}` } : { ok: false, why: FREE_NOTE }
}

/**
 * Make the repo match the setting: Dobby's ruleset requires `check` ("Dobby Review" with review.app, else "Claude Review") on the default
 * branch when supported; it is removed when not. Idempotent. Returns one plain line, or "" when nothing changed.
 * With `db`, kv ruleset:made:<slug> follows whether Dobby's ruleset exists on the repo, whoever ran the sync (daily scan or `dobby review app`).
 */
export function syncRuleset(gh: Gh, slug: string, setting: string, check: string, db?: DB): string {
  const mark = (on: boolean) => {
    if (db) on ? db.prepare("INSERT OR REPLACE INTO kv VALUES (?, '1')").run(`ruleset:made:${slug}`) : db.prepare("DELETE FROM kv WHERE k=?").run(`ruleset:made:${slug}`)
  }
  const list = gh([`repos/${slug}/rulesets`, "--paginate"])
  // GitHub answers 403 "Upgrade to GitHub Pro" for a private repo on Free: no rulesets can exist, so it is the plan, not missing admin.
  if (!list.ok && /upgrade to github pro/i.test(list.out)) return setting === "off" ? "" : `${slug}: ${FREE_NOTE}`
  if (forbidden(list)) return `GitHub refused to show the rulesets of ${slug} (403): your gh login needs admin on it for review.requireCheck.`
  const mine = (json<Ruleset[]>(list) ?? []).find((r) => r.name === RULESET)
  const can = supported(gh, slug, setting)
  if (!can.ok) {
    if (!mine) return can.why === FREE_NOTE ? `${slug}: ${FREE_NOTE}` : ""
    const del = gh(["-X", "DELETE", `repos/${slug}/rulesets/${mine.id}`])
    if (del.ok) mark(false)
    return del.ok ? `${slug}: removed Dobby's merge-block ruleset (${can.why})` : `${slug}: could not remove Dobby's ruleset: ${del.out.slice(0, 120)}`
  }
  const body = {
    name: RULESET,
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    rules: [{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: check }] } }],
  }
  if (mine) {
    mark(true)
    const cur = json<{ rules?: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[] }>(gh([`repos/${slug}/rulesets/${mine.id}`]))
    const ctx = cur?.rules?.find((r) => r.type === "required_status_checks")?.parameters?.required_status_checks?.map((c) => c.context) ?? []
    if (ctx.length === 1 && ctx[0] === check) return ""
    const put = gh(["-X", "PUT", `repos/${slug}/rulesets/${mine.id}`], body)
    return forbidden(put)
      ? `GitHub refused to change Dobby's ruleset on ${slug} (403).`
      : put.ok
        ? `${slug}: Dobby's ruleset now requires "${check}"`
        : `${slug}: could not update Dobby's ruleset: ${put.out.slice(0, 120)}`
  }
  const post = gh(["-X", "POST", `repos/${slug}/rulesets`], body)
  if (forbidden(post)) return `GitHub refused to add a ruleset on ${slug} (403): your gh login needs admin on it for review.requireCheck.`
  if (post.ok) mark(true)
  return post.ok ? `${slug}: GitHub now blocks merges until "${check}" passes (ruleset "${RULESET}", ${can.why})` : `${slug}: could not add the ruleset: ${post.out.slice(0, 120)}`
}

/** Once a day per repo (and at once after the setting or the gate name changes): sync, and keep the line for health and `dobby review app`. */
export function syncDaily(db: DB, gh: Gh, slug: string, setting: string, check: string, now = Date.now()): string {
  const key = `ruleset:${slug}`,
    stamp = `${new Date(now).toISOString().slice(0, 10)}|${setting}|${check}`
  if ((db.prepare("SELECT v FROM kv WHERE k=?").get(key) as { v: string } | undefined)?.v?.startsWith(stamp)) return ""
  const made = db.prepare("SELECT 1 FROM kv WHERE k=?").get(`ruleset:made:${slug}`)
  if (setting === "off" && !made) return "" // never added one here: nothing to remove, no API call
  const line = syncRuleset(gh, slug, setting, check, db)
  db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?)").run(key, `${stamp}|${line}`)
  return line
}
/**
 * Once: record ruleset:made for every repo of the owner's accounts that already carries Dobby's ruleset (made before `dobby review app`
 * and later syncs recorded it, on a repo the scan list may not hold). Re-runs until the repo list could be read.
 * ponytail: one rulesets call per repo, once; the kv flag stops repeats.
 */
export function backfillGated(db: DB, gh: Gh, accounts: string[]): void {
  if (db.prepare("SELECT 1 FROM kv WHERE k='ruleset:backfilled'").get()) return
  const mine = new Set(accounts)
  const listed = gh(["--paginate", "user/repos?affiliation=owner,organization_member&per_page=100", "--jq", ".[] | select(.archived | not) | .full_name"])
  if (!listed.ok) return
  for (const slug of listed.out
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => /^[\w.-]+\/[\w.-]+$/.test(s) && mine.has(s.split("/")[0].toLowerCase()))) {
    const rs = gh([`repos/${slug}/rulesets`, "--paginate"])
    if ((json<Ruleset[]>(rs) ?? []).some((r) => r.name === RULESET)) db.prepare("INSERT OR IGNORE INTO kv VALUES (?, '1')").run(`ruleset:made:${slug}`)
  }
  db.prepare("INSERT OR REPLACE INTO kv VALUES ('ruleset:backfilled', '1')").run()
}

/** The kept lines that say something is not as asked (403, Free plan), for health. */
export const rulesetNotes = (db: DB) =>
  (db.prepare("SELECT v FROM kv WHERE k LIKE 'ruleset:%' AND k NOT LIKE 'ruleset:made:%'").all() as { v: string }[]).map((r) => r.v.split("|").slice(3).join("|")).filter((l) => /403|Free/.test(l))

/** Repos carrying Dobby's ruleset that review-scan does not cover (no local clone): their required check can never pass. Needs the scan's repo list (kv review:repos); none yet = nothing to say. */
export function unscanned(db: DB): string[] {
  const seen = (db.prepare("SELECT v FROM kv WHERE k='review:repos'").get() as { v: string } | undefined)?.v
  if (!seen) return []
  const have = new Set((JSON.parse(seen) as { repos: { slug: string }[] }).repos.map((r) => r.slug))
  return (db.prepare("SELECT k FROM kv WHERE k LIKE 'ruleset:made:%'").all() as { k: string }[]).map((x) => x.k.slice("ruleset:made:".length)).filter((s) => !have.has(s))
}
