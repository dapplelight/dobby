// `npm run benchmark`: run Dobby's builder on SWE-bench Lite (a fixed subset: the first --n instances in the dataset's own order),
// score the patches with the official SWE-bench harness, and write the pass rate and cost per task to docs/benchmark.md.
//   npm run benchmark -- [--n 25] [--model sonnet] [--data lite.jsonl] [--out <dir>] [--doc docs/benchmark.md] [--skip-eval]
// Needs: Claude logged in (spends plan or API budget), git, network for the dataset and repos; scoring needs Docker and
// `pip install swebench` (python3 -m swebench.harness.run_evaluation). --skip-eval only builds patches (resolved shows as "not scored").
// Rerun with the same --out and finished instances are reused, so a run cut short by a usage limit continues where it stopped.
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"

export type Instance = { instance_id: string; repo: string; base_commit: string; problem_statement: string }
export type Result = { id: string; model: string; patch: string; cost: number; ms: number; note: string; resolved?: boolean }

/** A cached result is reused only when it was built by the same model (entries from older runs have no model and are rebuilt). */
export const reusable = (r: Result | undefined, model: string): boolean => r?.model === model

const DATASET = "princeton-nlp/SWE-bench_Lite"
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] })

/** The first n instances of a JSONL file, or of the dataset's test split (HF datasets-server serves 100 rows per request). */
export async function load(n: number, file?: string, get: (u: string) => Promise<unknown> = (u) => fetch(u).then((r) => r.json())): Promise<Instance[]> {
  if (file)
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .slice(0, n)
      .map((l) => JSON.parse(l))
  const rows: Instance[] = []
  while (rows.length < n) {
    const j = (await get(`https://datasets-server.huggingface.co/rows?dataset=${DATASET}&config=default&split=test&offset=${rows.length}&length=${Math.min(100, n - rows.length)}`)) as {
      rows?: { row: Instance }[]
    }
    if (!j.rows?.length) break
    rows.push(...j.rows.map((r) => r.row))
  }
  return rows
}

/** The ids the harness resolved, from its report json. */
export const resolvedIds = (report: string): Set<string> => new Set((JSON.parse(report) as { resolved_ids?: string[] }).resolved_ids ?? [])

/** docs/benchmark.md: pass rate and cost per task, one row per instance. */
export function render(model: string, rs: Result[], at: string, scored: boolean): string {
  const done = rs.length,
    ok = rs.filter((r) => r.resolved).length,
    usd = rs.reduce((s, r) => s + r.cost, 0),
    ms = rs.reduce((s, r) => s + r.ms, 0)
  const head = [
    "# Benchmark: SWE-bench Lite",
    "",
    `Dobby's builder on the first ${done} instances of [SWE-bench Lite](https://www.swebench.com), scored by the official harness. Run on ${at.slice(0, 10)} with model \`${model}\`.`,
    "",
    "Reproduce: `npm run benchmark -- --n " + done + " --model " + model + "`",
    "",
    scored ? `- Pass rate: **${ok}/${done} (${done ? ((100 * ok) / done).toFixed(1) : "0.0"}%)**` : "- Pass rate: not scored (ran with --skip-eval)",
    `- Cost per task: **$${done ? (usd / done).toFixed(2) : "0.00"}** ($${usd.toFixed(2)} total)`,
    `- Cost per resolved task: ${ok ? `$${(usd / ok).toFixed(2)}` : "-"}`,
    `- Time per task: ${done ? Math.round(ms / done / 1000) : 0}s`,
    "",
    "| Instance | Resolved | Cost | Time | Note |",
    "|---|---|---|---|---|",
  ]
  return [
    ...head,
    ...rs.map((r) => `| ${r.id} | ${r.resolved === undefined ? "not scored" : r.resolved ? "yes" : "no"} | $${r.cost.toFixed(2)} | ${Math.round(r.ms / 1000)}s | ${r.note.replace(/\|/g, "\\|")} |`),
    "",
  ].join("\n")
}

/** One instance: a detached worktree at base_commit, the builder with the issue text, the diff against base_commit as the patch. */
async function solve(i: Instance, model: string, dir: string, db: import("../src/db.ts").DB): Promise<Result> {
  const { buildPrompt, builderTools, BUILDER_DENY, didNotStart } = await import("../src/graphs/ticket.ts")
  const { claude, loadRole, stopError } = await import("../src/lib.ts")
  const t0 = Date.now(),
    cache = `${dir}/repos/${i.repo.replace("/", "__")}`,
    wt = `${dir}/wt/${i.instance_id}`
  if (!existsSync(cache)) {
    mkdirSync(`${dir}/repos`, { recursive: true })
    execFileSync("git", ["clone", "-q", "--filter=blob:none", `https://github.com/${i.repo}.git`, cache], { stdio: "ignore" })
  }
  git(cache, "worktree", "prune")
  rmSync(wt, { recursive: true, force: true })
  execFileSync("git", ["worktree", "add", "-q", "--detach", wt, i.base_commit], { cwd: cache, stdio: "ignore" })
  try {
    const role = loadRole("builder")
    const prompt =
      buildPrompt(role.body, {
        rules: "Fix the GitHub issue below in this repository. Do not edit or add tests. Leave the fix in the working tree; no PR, no push.",
        id: 0,
        title: i.instance_id,
        doneWhen: "the issue is fixed",
        verify: "no project verify command; run the repo's own tests only if its environment is already installed",
        retry: "",
        work: "",
      }) + `\n\nISSUE:\n${i.problem_statement}`
    const r = await claude(db, {
      project: "swe-bench",
      kind: "build",
      model,
      effort: role.meta.effort,
      cwd: wt,
      prompt,
      args: ["--setting-sources", "project", "--allowedTools", builderTools({ title: i.instance_id, onto: null }).join(","), "--disallowedTools", BUILDER_DENY.join(",")],
    })
    const stop = stopError(r) ?? (didNotStart(r) ? new Error(`Claude did not start: ${r.reason}`) : null)
    if (stop) throw stop // not the model's fault (usage limit): end the run, finished instances are kept
    git(wt, "add", "-A")
    const patch = git(wt, "diff", "--cached", i.base_commit)
    return { id: i.instance_id, model, patch, cost: r.cost ?? 0, ms: Date.now() - t0, note: r.ok ? (patch.trim() ? "" : "no change") : `build failed: ${r.reason ?? "error"}`.slice(0, 100) }
  } finally {
    try {
      git(cache, "worktree", "remove", "--force", wt)
    } catch {
      /* pruned next time */
    }
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2),
    flag = (k: string) => {
      const j = argv.indexOf(`--${k}`)
      return j >= 0 ? argv[j + 1] : undefined
    }
  const n = Number(flag("n") ?? 25),
    model = flag("model") ?? "sonnet",
    skipEval = argv.includes("--skip-eval")
  if (!Number.isInteger(n) || n < 1) throw new Error("usage: npm run benchmark -- [--n 25] [--model sonnet] [--data lite.jsonl] [--out dir] [--doc docs/benchmark.md] [--skip-eval]")
  const { open, DATA } = await import("../src/db.ts")
  const dir = flag("out") ?? `${DATA}/swe-bench`,
    doc = flag("doc") ?? new URL("../docs/benchmark.md", import.meta.url).pathname
  mkdirSync(dir, { recursive: true })
  const db = open(`${dir}/runs.db`),
    cached = `${dir}/results.json`
  // Dobby's own db: every instance passes the builders' pacing gate first, and its spend is logged there (kind eval, no ticket) so the gate sees it
  const main = open(),
    { gateNow } = await import("../src/tick.ts"),
    { logRun } = await import("../src/db.ts")
  const have: Record<string, Result> = existsSync(cached) ? JSON.parse(readFileSync(cached, "utf8")) : {}
  const instances = await load(n, flag("data"))
  // No try/finally: if a build throws (usage limit), finished instances are already saved; scoring and the doc wait for a complete run.
  for (const i of instances) {
    if (reusable(have[i.instance_id], model)) continue
    const g = gateNow(main)
    if (!g.ok) throw new Error(`benchmark stopped: ${g.why}. Finished instances are saved; run the same command again later.`)
    have[i.instance_id] = await solve(i, model, dir, db)
    logRun(main, { project: "swe-bench", kind: "eval", model, ok: !have[i.instance_id].note.startsWith("build failed"), duration_ms: have[i.instance_id].ms, cost_usd: have[i.instance_id].cost })
    writeFileSync(cached, JSON.stringify(have)) // after every instance
    console.log(`${i.instance_id}: $${have[i.instance_id].cost.toFixed(2)} ${have[i.instance_id].note || "patch ready"}`)
  }
  const rs = instances.map((i) => have[i.instance_id]).filter(Boolean)
  if (rs.length && !skipEval) {
    const preds = `${dir}/predictions.jsonl`,
      name = `dobby-${model}`
    writeFileSync(preds, rs.map((r) => JSON.stringify({ instance_id: r.id, model_name_or_path: name, model_patch: r.patch })).join("\n") + "\n")
    const ids = rs.filter((r) => r.patch.trim()).map((r) => r.id) // an empty patch is unresolved without a container
    const e = ids.length
      ? spawnSync("python3", ["-m", "swebench.harness.run_evaluation", "--dataset_name", DATASET, "--predictions_path", preds, "--max_workers", "4", "--run_id", "dobby", "--instance_ids", ...ids], {
          cwd: dir,
          stdio: "inherit",
        })
      : { status: 0 }
    const report = `${dir}/${name}.dobby.json`
    if (e.status !== 0 || (ids.length && !existsSync(report))) throw new Error("scoring failed: is Docker running and `pip install swebench` done? Rerun the same command, the patches are kept.")
    const res = ids.length ? resolvedIds(readFileSync(report, "utf8")) : new Set<string>()
    for (const r of rs) r.resolved = res.has(r.id)
  }
  if (rs.length) {
    writeFileSync(doc, render(model, rs, new Date().toISOString(), !skipEval))
    console.log(`wrote ${doc}`)
  }
}
