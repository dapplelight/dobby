// A size whose model is "auto" (config sizes, or `size_<name>: model=auto` in a project's dobby.md) gets its Builder model per ticket:
// Jev picks one of build.autoModels (default sonnet, opus) from the title and done rule before the first build, when build.jevModel (or the
// project's `jev_model`) is on. Jev unsure (under build.jevModelFloor, default 0.8), an error, or the switch off = build.autoFallback (default sonnet).
// A ticket that failed a build or review on a model moves one step up build.autoModels for its next build. The pick is kept in kv `modelpick:<id>`.
import type { DB } from "./db.ts"
import { kvGet, kvSet, timeline } from "./db.ts"
import { config } from "./config.ts"
import { ask } from "./jev.ts"
import { loadProjects } from "./lib.ts"
import { sizeOf } from "./sizes.ts"

const AUTO = "auto"
type ModelPick = { model: string; why: "jev" | "unsure" | "error" | "off"; conf?: number; floor?: number; from?: string; after?: "build" | "review" }
type T = { id: number; project: string; size: string; title: string; done_when: string }

const autoModels = () => config().build?.autoModels ?? ["sonnet", "opus"]
const fallbackModel = () => config().build?.autoFallback ?? "sonnet"
const floorOf = () => config().build?.jevModelFloor ?? 0.8
/** Is Jev asked for a model on this project's tickets? The project's `jev_model` line wins over build.jevModel; a project with `jev: off` never sends its text to Jev. */
const jevModelOn = (project: string) => {
  const p = loadProjects()[project]
  return p?.jev !== false && (p?.jevModel ?? config().build?.jevModel === "on")
}
/** The size's model setting for this ticket ("auto", a model name, or undefined). */
export const sizeModel = (t: Pick<T, "size" | "project">) => sizeOf(t.size, t.project)?.model
const isAuto = (t: Pick<T, "size" | "project">) => sizeModel(t) === AUTO

const readPick = (db: DB, id: number): ModelPick | undefined => {
  try {
    return JSON.parse(kvGet(db, `modelpick:${id}`) ?? "") as ModelPick
  } catch {
    return undefined
  }
}

/** The Builder model the size asks for: a fixed model as is; auto = the kept pick, else the fallback (nothing picked yet). Undefined = the size names none. */
export const modelFor = (db: DB, t: T): string | undefined => {
  const m = sizeModel(t)
  return m === AUTO ? (readPick(db, t.id)?.model ?? fallbackModel()) : m
}

/** What failed on `model` for this ticket: a build run that was not ok, else (`retried`: this build follows a failed verify, Tester check or review) a review. */
const failedOn = (db: DB, id: number, model: string, retried: boolean): "build" | "review" | undefined =>
  timeline(db, id).some((s) => s.kind === "build" && !s.ok && !!s.model?.includes(model)) ? "build" : retried ? "review" : undefined

/**
 * The Builder model for the next build of an auto-size ticket, picking (Jev or the fallback) on the first call and moving up one step after a failure.
 * undefined = the size is not auto, nothing changes. `log` is the step-log line when this call decided or changed something.
 */
export async function pickModel(db: DB, t: T, o: { fetcher?: typeof fetch; retried?: boolean } = {}): Promise<{ model: string; log?: string } | undefined> {
  if (!isAuto(t)) return undefined
  let pick = readPick(db, t.id),
    log: string | undefined
  const had = !!pick
  if (!pick) {
    const list = autoModels(),
      fb = fallbackModel()
    if (!jevModelOn(t.project)) pick = { model: fb, why: "off" }
    else {
      const a = await ask(
        `Ticket: ${t.title}\nDone when: ${t.done_when}`,
        {
          model: {
            type: "choice",
            question: `Which model should build this coding task? Pick the cheapest that can do it well: ${list[0]} for routine, well-specified work that touches few files; ${list.at(-1)} for hard work (tricky logic, many files, security, data, migrations, a vague spec). Options run weakest to strongest.`,
            options: list,
            fallback: fb,
          },
        },
        o.fetcher,
        floorOf(),
      )
      const m = a.model,
        conf = typeof m.seen?.confidence === "number" ? m.seen.confidence : undefined
      pick = m.fromJev ? { model: String(m.value), why: "jev", conf } : { model: fb, why: m.seen ? "unsure" : "error", ...(conf !== undefined ? { conf, floor: floorOf() } : {}) }
    }
    log =
      pick.why === "jev"
        ? `model ${pick.model} (Jev ${pick.conf!.toFixed(2)})`
        : `model ${pick.model} (fallback: ${pick.why === "off" ? "Jev model picks are off" : pick.why === "unsure" ? "Jev was unsure" : "Jev did not answer"})`
  }
  // one step up after a failure on the current model (only on a kept pick: a pick made just now has not failed yet)
  const list = autoModels(),
    at = list.indexOf(pick.model),
    failed = failedOn(db, t.id, pick.model, !!o.retried)
  if (had && failed && at >= 0 && at < list.length - 1) {
    pick = { ...pick, model: list[at + 1], from: pick.model, after: failed }
    log = `model ${pick.from} → ${pick.model}: ${failed} failed on ${pick.from}`
  }
  kvSet(db, `modelpick:${t.id}`, JSON.stringify(pick))
  return { model: pick.model, log }
}

/** The "model:" header line of `dobby show` for an auto-size ticket; "" for a fixed model (show stays as it was). */
export function modelLine(db: DB, t: T): string {
  if (!isAuto(t)) return ""
  const p = readPick(db, t.id),
    c = (x?: number) => (x === undefined ? "" : x.toFixed(2))
  const text = !p
    ? "auto, picked before the first build"
    : p.from
      ? `${p.model}, moved up from ${p.from} after a failed ${p.after}`
      : p.why === "jev"
        ? `${p.model}, picked by Jev (confidence ${c(p.conf)})`
        : p.why === "unsure"
          ? `${p.model}, fallback: Jev was unsure (${c(p.conf)}, needs ${c(p.floor)})`
          : p.why === "off"
            ? `${p.model}, fallback: Jev model picks are off`
            : `${p.model}, fallback: Jev did not answer`
  return `  model: ${text}\n`
}
