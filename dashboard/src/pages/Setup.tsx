// Setup (`dobby init --ui`): one page of numbered steps, top to bottom. The server holds the state and pushes it over /api/events ("setup").
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Toaster, toast } from "@dapplelight/signet-ui/components/toast"
import { useEffect, useState, type ReactNode } from "react"
import { plural } from "../../design/format.ts"
import { ActBtn, Btn, ErrorState, Mark, Rows } from "../components/ui.tsx"
import { get, postSetup, type SetupState, type SetupVerify } from "../lib/api.ts"

const KEY = ["/api/setup/state"]
type Repo = SetupState["repos"][number]

function useSetup() {
  const qc = useQueryClient()
  const q = useQuery<SetupState>({ queryKey: KEY, queryFn: () => get<SetupState>("/api/setup/state") })
  useEffect(() => {
    const es = new EventSource("/api/events")
    es.addEventListener("setup", (e) => {
      try {
        qc.setQueryData(KEY, JSON.parse((e as MessageEvent).data))
      } catch {
        /* a bad frame: the next one fixes it */
      }
    })
    return () => es.close()
  }, [qc])
  return q
}

/** One POST to a setup step: busy while it runs, the server's line as a toast, fresh state after. */
function useStep() {
  const qc = useQueryClient()
  const [busy, setBusy] = useState<string | null>(null)
  const run = async (step: string, body: Record<string, unknown> = {}) => {
    setBusy(step + JSON.stringify(body))
    try {
      const r = await postSetup(step, body)
      if (r.message) (r.ok ? toast.success : toast.error)(r.message)
      void qc.invalidateQueries({ queryKey: KEY })
      return r
    } finally {
      setBusy(null)
    }
  }
  return { run, busy: (step: string, body: Record<string, unknown> = {}) => busy === step + JSON.stringify(body), any: busy !== null }
}

export default function Setup() {
  const q = useSetup()
  const s = q.data
  return (
    <main className="mx-auto max-w-3xl px-5 py-12 md:py-20">
      <p className="t-meta mb-2">Dobby setup</p>
      <h1 className="t-page">Get Dobby ready on this Mac</h1>
      <p className="t-body mt-3 max-w-[60ch]">
        Each step saves as you go. You can close this page and run <span className="mono">dobby init --ui</span> again to pick up where you left off.
      </p>
      <div className="mt-12">
        {q.error && !s ? (
          <ErrorState error={q.error} retry={() => void q.refetch()} />
        ) : !s ? (
          <Rows n={8} />
        ) : s.finished ? (
          <Done s={s} />
        ) : (
          <ol className="space-y-14">
            <Step n={1} title="Check this machine" done={!!s.checks && !s.blocking.length}>
              <Checks s={s} />
            </Step>
            <Step n={2} title="Crash reports and usage stats" done={s.stats.answered}>
              <Stats s={s} />
            </Step>
            <Step n={3} title="Pick your repos" done={Object.values(s.verify).some((v) => v.state === "ok")}>
              <Repos s={s} />
            </Step>
            <Step n={4} title="Where Dobby asks you things">
              <Chat s={s} />
            </Step>
            <Step n={5} title="Helper tools">
              <Tools s={s} />
            </Step>
            <Step n={6} title="How careful Dobby is" done={s.settingsSaved}>
              <SettingsStep s={s} />
            </Step>
            <Step n={7} title="Keep Dobby running" done={s.jobs.state === "installed"}>
              <Jobs s={s} />
            </Step>
            <Step n={8} title="A first ticket" done={!!s.ticket}>
              <FirstTicket s={s} />
            </Step>
            <Step n={9} title="Finish">
              <Finish s={s} />
            </Step>
          </ol>
        )}
      </div>
      <Toaster position="bottom-right" />
    </main>
  )
}

function Step({ n, title, done, children }: { n: number; title: string; done?: boolean; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-x-4">
      <span
        aria-hidden
        className={`mono flex size-8 items-center justify-center rounded-full text-sm ${done ? "bg-primary text-[var(--primary-fg)]" : "border border-border-strong text-text-secondary"}`}
      >
        {n}
      </span>
      <section aria-labelledby={`step-${n}`}>
        <h2 id={`step-${n}`} className="t-section">
          {title}
          {done ? <span className="sr-only"> (done)</span> : null}
        </h2>
        <div className="mt-4">{children}</div>
      </section>
    </li>
  )
}

function Checks({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  const [answer, setAnswer] = useState<Record<string, string>>({})
  if (!s.checks)
    return (
      <>
        <p className="t-body mb-4">Dobby looks for Node, git, the GitHub CLI and Claude Code, and checks each is signed in.</p>
        <ActBtn kind="primary" busy={busy("check")} onClick={() => void run("check")}>
          Check this machine
        </ActBtn>
      </>
    )
  const bad = s.checks.filter((c) => !c.ok)
  return (
    <>
      {s.markerWarnings.map((w) => (
        <p key={w} className="mb-2 font-medium broken">
          {w}
        </p>
      ))}
      <p className="t-body mb-3">
        {s.blocking.length
          ? `${plural(s.blocking.length, "thing")} must be fixed before Dobby can work.`
          : bad.length
            ? `Ready. ${plural(bad.length, "optional thing")} missing.`
            : `All ${s.checks.length} checks pass.`}
      </p>
      <ul className="rows">
        {[...bad, ...s.checks.filter((c) => c.ok)].map((c) => (
          <li key={c.name} className="py-2.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-[0.9375rem] text-text-primary">{c.name}</span>
              <Mark state={c.ok ? "pass" : "fail"} word={c.ok ? "OK" : c.required ? "Needs fixing" : "Missing"} />
            </div>
            <p className="t-small mt-0.5 break-words">{c.detail}</p>
            {!c.ok && c.fix ? (
              <p className="mt-1 text-sm text-text-secondary">
                Fix: <span className="mono text-[0.8125rem]">{c.fix}</span>
              </p>
            ) : null}
            {!c.ok && s.help.ok ? (
              <ActBtn
                size="sm"
                kind="ghost"
                className="-ml-3 mt-1"
                busy={busy("help", { kind: "check", check: c.name })}
                onClick={() => void run("help", { kind: "check", check: c.name }).then((r) => setAnswer({ ...answer, [c.name]: helpText(r) }))}
              >
                Ask Claude how to fix it
              </ActBtn>
            ) : null}
            {answer[c.name] ? <p className="t-body mt-2 rounded-lg bg-bg-surface p-3">{answer[c.name]}</p> : null}
          </li>
        ))}
      </ul>
      <Btn className="mt-4" onClick={() => void run("check")} disabled={busy("check")}>
        Check again
      </Btn>
    </>
  )
}
const helpText = (r: Record<string, unknown>) => {
  const sg = r.suggestion as { cause?: string; fix?: string } | null
  return sg ? [sg.cause, sg.fix].filter(Boolean).join(" ") : String(r.message ?? "")
}

function Stats({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  const [crashes, setCrashes] = useState(false),
    [usage, setUsage] = useState(false)
  if (s.stats.forced) return <p className="t-body">{s.stats.forced}: both stay off.</p>
  if (s.stats.answered) return <p className="t-body">Saved. Change it later in Settings, under Usage stats.</p>
  return (
    <>
      <p className="t-body mb-4">
        Both are off unless you tick them, and they only help improve Dobby. Nothing is sent about your code or tickets. You can turn them off any time in Settings or with dobby stats off.
      </p>
      <label className="flex items-start gap-3 py-1.5">
        <input type="checkbox" className="mt-1 size-4 accent-[var(--primary)]" checked={crashes} onChange={(e) => setCrashes(e.target.checked)} />
        <span className="t-body">Send crash reports</span>
      </label>
      <label className="flex items-start gap-3 py-1.5">
        <input type="checkbox" className="mt-1 size-4 accent-[var(--primary)]" checked={usage} onChange={(e) => setUsage(e.target.checked)} />
        <span className="t-body">Send anonymous usage stats</span>
      </label>
      <ActBtn kind="primary" className="mt-3" busy={busy("stats", { crashes, usage })} onClick={() => void run("stats", { crashes, usage })}>
        Save
      </ActBtn>
    </>
  )
}

function Repos({ s }: { s: SetupState }) {
  const { run, busy, any } = useStep()
  const [roots, setRoots] = useState<string | null>(null)
  const [path, setPath] = useState("")
  const [picked, setPicked] = useState<string[] | null>(null)
  const sel = picked ?? s.repos.filter((r) => !s.verify[r.name]).map((r) => r.name)
  const rootText = roots ?? s.roots.join("\n")
  return (
    <>
      <p className="t-body mb-3">Folders Dobby looks in for git repos with a GitHub remote, one per line.</p>
      <textarea className="field mono h-20 text-sm" value={rootText} onChange={(e) => setRoots(e.target.value)} aria-label="Folders to look in" />
      {s.commonRoots.filter((r) => !s.roots.includes(r)).length ? (
        <p className="t-small mt-1.5">
          Common:{" "}
          {s.commonRoots
            .filter((r) => !s.roots.includes(r))
            .map((r) => (
              <button key={r} type="button" className="mono mr-2 underline-offset-2 hover:text-text-primary hover:underline" onClick={() => setRoots(`${rootText}\n${r}`.trim())}>
                {r}
              </button>
            ))}
        </p>
      ) : null}
      <ActBtn
        size="sm"
        className="mt-3"
        busy={busy("repos/roots", {
          roots: rootText
            .split("\n")
            .map((x) => x.trim())
            .filter(Boolean),
        })}
        onClick={() =>
          void run("repos/roots", {
            roots: rootText
              .split("\n")
              .map((x) => x.trim())
              .filter(Boolean),
          }).then(() => setRoots(null))
        }
      >
        Look in these folders
      </ActBtn>
      <form
        className="mt-6 flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (path.trim()) void run("repos/add", { path: path.trim() }).then((r) => r.ok && setPath(""))
        }}
      >
        <input className="field mono min-w-0 flex-1 basis-64 text-sm" placeholder="~/code/one-repo" value={path} onChange={(e) => setPath(e.target.value)} aria-label="Add one repo by path" />
        <ActBtn size="sm" type="submit" onClick={() => {}}>
          Add repo
        </ActBtn>
      </form>
      {s.repos.length ? (
        <>
          <ul className="rows mt-6">
            {s.repos.map((r) => (
              <RepoRow key={r.name} r={r} v={s.verify[r.name]} checked={sel.includes(r.name)} toggle={(on) => setPicked(on ? [...sel, r.name] : sel.filter((x) => x !== r.name))} help={s.help} />
            ))}
          </ul>
          <ActBtn
            kind="primary"
            className="mt-4"
            disabled={!sel.length || any}
            busy={busy("repos/verify", { names: sel })}
            onClick={() => void run("repos/verify", { names: sel }).then(() => setPicked(null))}
          >
            Check {plural(sel.length, "repo")}: install and test
          </ActBtn>
        </>
      ) : (
        <p className="t-small mt-6">No repos found yet. Add a folder above, or one repo by path.</p>
      )}
      {s.skipped.length ? (
        <details className="mt-6">
          <summary className="t-meta cursor-pointer">{plural(s.skipped.length, "repo")} left out</summary>
          <ul className="mt-2 space-y-2 text-sm text-text-secondary">
            {s.skipped.map((x) => (
              <li key={x.text}>
                {x.text}
                {x.fix ? <span className="t-small block">{x.fix}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  )
}

const VERIFY: Record<SetupVerify["state"], string> = { waiting: "Waiting", running: "Checking", ok: "Ready", failed: "Failed" }

function RepoRow({ r, v, checked, toggle, help }: { r: Repo; v?: SetupVerify; checked: boolean; toggle: (on: boolean) => void; help: SetupState["help"] }) {
  const { run, busy } = useStep()
  const [cmds, setCmds] = useState<{ install: string; test: string } | null>(null)
  const [why, setWhy] = useState("")
  const ask = async (kind: string) => {
    const res = await run("help", { kind, repo: r.name })
    const sg = res.suggestion as { install?: string; test?: string; cause?: string; fix?: string } | null
    if (sg) {
      setCmds({ install: sg.install ?? r.install, test: sg.test ?? r.test ?? "" })
      setWhy([sg.cause, sg.fix].filter(Boolean).join(" "))
    }
  }
  return (
    <li className="py-3.5">
      <div className="flex items-start gap-3">
        {!v ? (
          <input type="checkbox" className="mt-1.5 size-4 accent-[var(--primary)]" checked={checked} onChange={(e) => toggle(e.target.checked)} aria-label={`Check ${r.name}`} />
        ) : (
          <span className="size-4" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span className="t-row">{r.name}</span>
            {v ? (
              <span className={`text-sm font-medium ${v.state === "failed" ? "broken" : "text-text-secondary"}`}>
                {VERIFY[v.state]}
                {v.state === "running" && v.step ? `: ${v.step}` : ""}
                {v.testsOff ? ", tests off" : ""}
                {v.secs != null ? ` · ${v.secs}s` : ""}
              </span>
            ) : null}
          </div>
          <p className="t-small mt-0.5">
            <span className="mono">{r.path}</span> · {r.pm} ·{" "}
            {r.test ? (
              <>
                tests: <span className="mono">{r.test}</span>
              </>
            ) : (
              "no test command found"
            )}
          </p>
          {r.fork ? (
            <fieldset className="mt-2">
              <legend className="t-small">{r.fork.question}</legend>
              <div className="mt-1 flex flex-wrap gap-4">
                {r.fork.options.map((o) => (
                  <label key={o.value} className="flex items-center gap-2 text-sm text-text-secondary">
                    <input
                      type="radio"
                      name={`fork-${r.name}`}
                      className="accent-[var(--primary)]"
                      checked={r.fork!.use === o.value}
                      onChange={() => void run("repos/fork", { name: r.name, use: o.value })}
                    />
                    {o.label}
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
          {v?.state === "failed" ? (
            <div className="mt-2">
              <p className="text-sm text-text-secondary">
                <span className="mono text-[0.8125rem]">{v.command}</span> failed.{v.fix ? ` ${v.fix}` : ""}
              </p>
              {v.last ? (
                <details className="mt-1">
                  <summary className="t-small cursor-pointer">Output</summary>
                  <pre className="pre mt-1 max-h-48 overflow-auto">{v.last}</pre>
                </details>
              ) : null}
            </div>
          ) : null}
          {v?.notes.map((x) => (
            <p key={x} className="t-small mt-1">
              {x}
            </p>
          ))}
          {why ? <p className="t-body mt-2 rounded-lg bg-bg-surface p-3">{why}</p> : null}
          {cmds ? (
            <form
              className="mt-3 grid gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                void run("repos/commands", { name: r.name, ...cmds }).then((x) => x.ok && setCmds(null))
              }}
            >
              <label className="t-small">
                Install
                <input className="field mono mt-1 text-sm" value={cmds.install} onChange={(e) => setCmds({ ...cmds, install: e.target.value })} />
              </label>
              <label className="t-small">
                Test
                <input className="field mono mt-1 text-sm" value={cmds.test} onChange={(e) => setCmds({ ...cmds, test: e.target.value })} />
              </label>
              <div className="flex gap-2">
                <ActBtn size="sm" kind="primary" type="submit" onClick={() => {}}>
                  Check with these
                </ActBtn>
                <Btn size="sm" kind="ghost" onClick={() => setCmds(null)}>
                  Cancel
                </Btn>
              </div>
            </form>
          ) : null}
          {(v?.state === "failed" || (!r.test && !v)) && !cmds ? (
            <div className="mt-2 flex flex-wrap gap-2">
              <ActBtn size="sm" onClick={() => setCmds({ install: r.install, test: r.test ?? "" })}>
                Set commands
              </ActBtn>
              {help.ok ? (
                <ActBtn
                  size="sm"
                  kind="ghost"
                  busy={busy("help", { kind: v?.state === "failed" ? "verify-failed" : "no-commands", repo: r.name })}
                  onClick={() => void ask(v?.state === "failed" ? "verify-failed" : "no-commands")}
                >
                  Ask Claude
                </ActBtn>
              ) : null}
              {v?.state === "failed" ? (
                <ActBtn size="sm" kind="ghost" onClick={() => void run("repos/add-anyway", { name: r.name })}>
                  Add with tests off
                </ActBtn>
              ) : null}
            </div>
          ) : null}
          {v && v.state !== "running" ? (
            <ActBtn size="sm" kind="ghost" className="-ml-3 mt-1" onClick={() => void run("repos/skip", { name: r.name })}>
              Leave it out
            </ActBtn>
          ) : null}
        </div>
      </div>
    </li>
  )
}

function Chat({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  const tok = s.terminal.find((t) => /discord/i.test(t.name))
  return (
    <>
      <p className="t-body mb-4">Dobby asks before anything merges or goes live. It can ask in the terminal, or in Discord channels it makes for you.</p>
      <div className="flex flex-wrap gap-2">
        <ActBtn busy={busy("chat", { chat: "terminal" })} onClick={() => void run("chat", { chat: "terminal" })}>
          Terminal
        </ActBtn>
        <ActBtn
          disabled={!s.chat.discordToken}
          title={s.chat.discordToken ? undefined : "Set DISCORD_BOT_TOKEN first"}
          busy={busy("chat", { chat: "discord" })}
          onClick={() => void run("chat", { chat: "discord" })}
        >
          Discord
        </ActBtn>
      </div>
      {!s.chat.discordToken ? (
        <p className="t-small mt-3">
          Discord needs a bot token, which only the terminal takes
          {tok ? (
            <>
              : <span className="mono">{tok.command}</span>
            </>
          ) : (
            "."
          )}
        </p>
      ) : null}
      {s.terminal
        .filter((t) => t !== tok)
        .map((t) => (
          <p key={t.name} className="t-small mt-2">
            {t.why}: <span className="mono">{t.command}</span>
          </p>
        ))}
    </>
  )
}

function Tools({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  return (
    <ul className="rows">
      {s.tools.map((t) => (
        <li key={t.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
          <span className="min-w-0">
            <span className="text-[0.9375rem] text-text-primary">{t.name}</span>
            <span className="t-small block">
              {t.what}
              {t.note ? ` · ${t.note}` : ""}
            </span>
          </span>
          {t.found || s.installed[t.name] ? (
            <span className="t-small">Installed</span>
          ) : t.install ? (
            <ActBtn size="sm" busy={busy("tools/install", { name: t.name })} onClick={() => void run("tools/install", { name: t.name })}>
              Install
            </ActBtn>
          ) : (
            <span className="t-small">Not found</span>
          )}
        </li>
      ))}
    </ul>
  )
}

const PRESET = [
  ["strict", "Strict", "You approve every merge and deploy."],
  ["balanced", "Balanced", "Safe changes merge after review; risky ones wait for you."],
  ["autonomous", "Autonomous", "Dobby merges anything that passes review."],
] as const
function SettingsStep({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  const [preset, setPreset] = useState("balanced"),
    [auto, setAuto] = useState("drafts"),
    [deploy, setDeploy] = useState("ask"),
    [weekCap, setCap] = useState(s.weekCap || 90),
    [owner, setOwner] = useState("login")
  const body = { preset, auto, deploy, weekCap, ...(s.ownerMismatch ? { owner } : {}) }
  return (
    <>
      <fieldset>
        <legend className="t-group mb-2">Safety level</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {PRESET.map(([v, l, d]) => (
            <label key={v} className={`cursor-pointer rounded-xl border p-4 ${preset === v ? "border-primary bg-bg-surface" : "border-border-default"}`}>
              <input type="radio" name="preset" value={v} className="sr-only" checked={preset === v} onChange={() => setPreset(v)} />
              <span className="t-row block">{l}</span>
              <span className="t-small mt-1 block">{d}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="mt-6 grid gap-4 sm:grid-cols-3">
        <label className="label">
          Automatic reviews of your own PRs
          <select className="field mt-1.5" value={auto} onChange={(e) => setAuto(e.target.value)}>
            <option value="off">Off</option>
            <option value="drafts">Drafts only</option>
            <option value="on">On</option>
          </select>
        </label>
        <label className="label">
          After a merge
          <select className="field mt-1.5" value={deploy} onChange={(e) => setDeploy(e.target.value)}>
            <option value="ask">Ask before deploying</option>
            <option value="auto">Deploy on its own</option>
          </select>
        </label>
        <label className="label">
          Stop at (% of the week)
          <input className="field mt-1.5 tnum" type="number" min={10} max={100} value={weekCap} onChange={(e) => setCap(Number(e.target.value))} />
        </label>
      </div>
      {s.ownerMismatch ? (
        <fieldset className="mt-6">
          <legend className="text-sm font-medium broken">
            config.json says {s.ownerMismatch.configured}, but GitHub is signed in as {s.ownerMismatch.login}.
          </legend>
          <div className="mt-2 flex flex-wrap gap-4 text-sm text-text-secondary">
            <label className="flex items-center gap-2">
              <input type="radio" name="owner" className="accent-[var(--primary)]" checked={owner === "login"} onChange={() => setOwner("login")} />
              Use {s.ownerMismatch.login}
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="owner" className="accent-[var(--primary)]" checked={owner === "keep"} onChange={() => setOwner("keep")} />
              Keep {s.ownerMismatch.configured}
            </label>
          </div>
        </fieldset>
      ) : null}
      <ActBtn kind="primary" className="mt-6" disabled={!s.checks} title={s.checks ? undefined : "Check this machine first"} busy={busy("settings", body)} onClick={() => void run("settings", body)}>
        {s.settingsSaved ? "Save again" : "Save settings"}
      </ActBtn>
      {s.settingsSaved && s.mergesPaused ? <p className="t-small mt-2">Merges stay paused until you have seen the first one.</p> : null}
    </>
  )
}

function Jobs({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  if (s.jobs.state === "installed")
    return (
      <ul className="rows">
        {s.jobs.rows.map((r) => (
          <li key={r.name} className="flex justify-between gap-3 py-2">
            <span className="mono text-sm">{r.name}</span>
            <Mark state={r.ok ? "pass" : "fail"} word={r.ok ? "Running" : r.detail} />
          </li>
        ))}
      </ul>
    )
  return (
    <>
      <p className="t-body mb-3">Background jobs keep Dobby working when the terminal is closed:</p>
      <ul className="mb-4 space-y-1 text-sm text-text-secondary">
        {s.jobList.map((j) => (
          <li key={j.name}>
            <span className="mono">{j.name}</span>: {j.what}
          </li>
        ))}
      </ul>
      {s.jobs.state === "later" ? (
        <p className="t-small mb-3">
          Skipped. Run <span className="mono">dobby jobs install</span> when ready.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <ActBtn
          kind="primary"
          disabled={!s.jobsAvailable}
          title={s.jobsAvailable ? undefined : `Not available on ${s.platform}: run dobby start in a terminal`}
          busy={busy("jobs", { install: true })}
          onClick={() => void run("jobs", { install: true })}
        >
          Start the jobs
        </ActBtn>
        {s.jobs.state !== "later" ? (
          <ActBtn kind="ghost" onClick={() => void run("jobs", { install: false })}>
            Later
          </ActBtn>
        ) : null}
      </div>
    </>
  )
}

function FirstTicket({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  const [title, setTitle] = useState("")
  if (s.ticket) return <p className="t-body">Queued: {s.ticket}</p>
  return (
    <>
      <p className="t-body mb-3">A small, clear ticket is the best first test. Dobby can pick one from your open GitHub issues.</p>
      {s.candidates === null ? (
        <ActBtn busy={busy("first-ticket/find")} onClick={() => void run("first-ticket/find")}>
          Find a small issue
        </ActBtn>
      ) : !s.candidates.length ? (
        <p className="t-small">No open issue is small and clear enough.</p>
      ) : (
        <ul className="rows mb-4">
          {s.candidates.map((c) => (
            <li key={`${c.project}${c.number}`} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <span className="min-w-0">
                <span className="text-[0.9375rem] text-text-primary">{c.title}</span>
                <span className="t-small block">
                  {c.project} · issue <span className="mono">{c.number}</span>
                </span>
              </span>
              <ActBtn size="sm" busy={busy("first-ticket", { issue: c.number, project: c.project })} onClick={() => void run("first-ticket", { issue: c.number, project: c.project })}>
                Use this
              </ActBtn>
            </li>
          ))}
        </ul>
      )}
      <form
        className="mt-4 flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (title.trim()) void run("first-ticket", { title: title.trim() })
        }}
      >
        <input
          className="field min-w-0 flex-1 basis-64"
          placeholder="Or write one: Fix the typo on the about page"
          maxLength={300}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          aria-label="First ticket title"
        />
        <ActBtn type="submit" onClick={() => {}}>
          Queue it
        </ActBtn>
      </form>
      <Btn kind="ghost" className="-ml-3 mt-2" onClick={() => void run("first-ticket", { skip: true })}>
        Skip
      </Btn>
    </>
  )
}

function Finish({ s }: { s: SetupState }) {
  const { run, busy } = useStep()
  const ready = Object.values(s.verify).filter((v) => v.state === "ok").length
  return (
    <>
      <p className="t-body mb-4">{ready ? `${plural(ready, "repo")} ready.` : "No repo is ready yet: fix a failing command, set the test command, or add one with tests off."}</p>
      <ActBtn kind="primary" disabled={!ready} busy={busy("finish")} onClick={() => void run("finish")}>
        Finish setup
      </ActBtn>
    </>
  )
}

function Done({ s }: { s: SetupState }) {
  return (
    <div>
      <h2 className="t-section">Setup is done.</h2>
      <p className="t-body mt-3">Dobby saved its files here:</p>
      <dl className="mt-3 grid grid-cols-[8rem_minmax(0,1fr)] gap-y-2 text-sm">
        <dt className="text-text-muted">Settings</dt>
        <dd className="mono break-all">{s.saved.config}</dd>
        <dt className="text-text-muted">Projects</dt>
        <dd className="mono break-all">{s.saved.projects}</dd>
        <dt className="text-text-muted">Data</dt>
        <dd className="mono break-all">{s.saved.data}</dd>
      </dl>
      {s.dobbyCommand ? (
        <p className="t-small mt-4">
          {s.dobbyCommand.why}: <span className="mono">{s.dobbyCommand.command}</span>
        </p>
      ) : null}
      <p className="t-body mt-6">
        Open the dashboard any time with <span className="mono">dobby dashboard open</span>.
      </p>
    </div>
  )
}
