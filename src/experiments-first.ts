// The first six experiments (#1791), as data for the experiments framework (src/experiments.ts). `dobby experiment first` adds the ones not yet in the private config.
// The first arm of each is the control. Each takes 40 tickets per arm (ticketsPerArm), or stops early on the safety stop (src/experiment-stop.ts); the report goes to the owner
// and nothing is promoted without `dobby experiment promote`. A ticket joins one experiment, the first in this list whose scope fits, so they run one after another.
import { baseConfig, type Config, type Experiment } from "./config.ts"
import { oneLower } from "./reviewer/engine.ts"

const PER_ARM = 40

/** `designerEffort` = the Designer's effort today (its role file's `effort:` line, or config `efforts.designer`); the lower arm is one level below it. */
export function firstExperiments(cfg: Config = baseConfig(), designerEffort?: string): Experiment[] {
  const names = (f: (s: Config["sizes"][number]) => boolean) => cfg.sizes.filter(f).map((s) => s.name)
  const large = names((s) => s.tier === "large" && s.action === "build"),
    small = names((s) => s.tier === "small")
  const withModel = (model: string) => cfg.sizes.map((s) => (large.includes(s.name) ? { ...s, model } : s))
  const lower = oneLower(cfg.efforts?.designer ?? designerEffort)
  const build = { roles: ["build"] }
  const list: Experiment[] = [
    // (d) the strong Builder on large builds
    {
      name: "large-build-model",
      arms: [
        { name: "opus", set: { sizes: withModel("opus") } },
        { name: "sonnet", set: { sizes: withModel("sonnet") } },
      ],
      scope: { ...build, sizes: large },
    },
    // (e) one effort level lower for re-review rounds and for the Designer
    {
      name: "effort-one-lower",
      arms: [{ name: "current" }, { name: "one-lower", set: { "review.rereviewEffort": "lower", ...(lower ? { "efforts.designer": lower } : {}) } }],
      scope: { roles: ["design", "review"] },
    },
    // (f) the Tester check: Sonnet or Haiku. Only small-tier tickets differ (the others always get the large-ticket Tester model), and the safety stop is 5 points.
    {
      name: "tester-model",
      arms: [
        { name: "sonnet", set: { "models.checker": "sonnet" } },
        { name: "haiku", set: { "models.checker": "haiku" } },
      ],
      scope: { roles: ["check"], sizes: small },
      stopMargin: 5,
    },
    // (a) graphify: how long its answers are, and graphify at all
    {
      name: "graphify-budget",
      arms: [
        { name: "budget-2000", set: { graphifyQueryBudget: 2000 } },
        { name: "budget-1000", set: { graphifyQueryBudget: 1000 } },
      ],
      scope: build,
    },
    {
      name: "graphify-on-off",
      arms: [
        { name: "graphify-on", set: { "tools.graphify": true } },
        { name: "graphify-off", set: { "tools.graphify": false } },
      ],
      scope: build,
    },
    // (b) the Builder's context ceiling
    {
      name: "context-ceiling",
      arms: [
        { name: "ceiling-180000", set: { builderContextCeiling: 180_000 } },
        { name: "ceiling-300000", set: { builderContextCeiling: 300_000 } },
      ],
      scope: build,
    },
    // (c) a Dobby handoff to a fresh run at the ceiling, or Claude Code's own auto-compaction (no Dobby ceiling)
    {
      name: "handoff-vs-compaction",
      arms: [
        { name: "handoff", set: { builderContextCeiling: 180_000 } },
        { name: "auto-compaction", set: { builderContextCeiling: 0 } },
      ],
      scope: build,
    },
  ]
  return list.filter((e) => !(e.scope?.sizes && !e.scope.sizes.length)).map((e) => ({ ...e, ticketsPerArm: PER_ARM }))
}

/**
 * The flows gate A/B for one project (#2313): arm `observe` (the control, today's mode) against arm `enforce` (gates.flows=enforce on the Tester step), 20 tickets per arm.
 * The report (`dobby experiment report <name>`) has cost and review rounds built in; `post-ship bugs` counts bug tickets or reverts traced to the ticket's PR (needs review.traceMisses on for the repo).
 * A `gates_flows:` line in the project's own file beats the arm, so remove it first.
 */
export function flowsEnforceExperiment(project: string): Experiment {
  return {
    name: `flows-enforce-${project}`.slice(0, 40),
    arms: [{ name: "observe" }, { name: "enforce", set: { "gates.flows": "enforce" } }],
    scope: { projects: [project], roles: ["check"] },
    ticketsPerArm: 20,
    metrics: [
      {
        name: "post-ship bugs",
        sql: "SELECT COUNT(*) FROM misses m JOIN tickets t ON t.id = :ticket WHERE (t.note || ' ') GLOB '*/' || substr(m.repo, instr(m.repo, '/') + 1) || '/pull/' || m.pr || '[^0-9]*'",
      },
    ],
  }
}

/**
 * The Jev merge floor A/B (#2319): arm `floor-0.95` (the control, today's floor) against `floor-0.85`, for the merge-size question only (config jevMergeFloor, read by
 * the ticket graph's size node: scope role "size"), 20 tickets per arm. Compare Opus reviews, post-merge bugs and cost in `dobby experiment report jev-merge-floor`;
 * `post-ship bugs` counts bug tickets or reverts traced to the ticket's PR (needs review.traceMisses on for the repo).
 */
export function jevMergeFloorExperiment(): Experiment {
  return {
    name: "jev-merge-floor",
    arms: [{ name: "floor-0.95" }, { name: "floor-0.85", set: { jevMergeFloor: 0.85 } }],
    scope: { roles: ["size"] },
    ticketsPerArm: 20,
    metrics: [
      { name: "opus reviews", sql: "SELECT COUNT(*) FROM runs WHERE ticket = :ticket AND kind = 'review' AND model LIKE '%opus%'" },
      {
        name: "post-ship bugs",
        sql: "SELECT COUNT(*) FROM misses m JOIN tickets t ON t.id = :ticket WHERE (t.note || ' ') GLOB '*/' || substr(m.repo, instr(m.repo, '/') + 1) || '/pull/' || m.pr || '[^0-9]*'",
      },
    ],
  }
}

/**
 * The oracle check A/B (#2316): arm `off` (the control: review.oracleCheck off) against arm `enforce` (a test whose expected value is built from the result is a high finding), 20 tickets per arm.
 * The report (`dobby experiment report oracle-check`) has cost built in. "weakened caught round 1" counts high test findings of the ticket PR's first review round.
 * "false alarms (dismissed)" counts those the owner then dismissed or made a rule of: Dobby stores no separate "the builder disagreed" mark, so a dismissal is the nearest stored answer.
 * Neither is promoted without `dobby experiment promote`; the owner reads the report first.
 */
export function oracleCheckExperiment(): Experiment {
  const mine =
    "FROM findings f JOIN tickets t ON t.id = :ticket WHERE f.round = 1 AND f.severity = 'high' AND f.kind = 'Missing test' AND (t.note || ' ') GLOB '*/' || substr(f.repo, instr(f.repo, '/') + 1) || '/pull/' || f.pr || '[^0-9]*'"
  return {
    name: "oracle-check",
    arms: [
      { name: "off", set: { "review.oracleCheck": "off" } },
      { name: "enforce", set: { "review.oracleCheck": "enforce" } },
    ],
    scope: { roles: ["review"] },
    ticketsPerArm: 20,
    metrics: [
      { name: "weakened caught round 1", sql: `SELECT COUNT(*) ${mine}` },
      { name: "false alarms (dismissed)", sql: `SELECT COUNT(*) ${mine} AND f.state IN ('dismissed', 'ruled')` },
    ],
  }
}

/**
 * The size-signals A/B (#2320): arm `default` (the control: Jev unsure = the default size) against `signals` (config sizing.fallback "signals": size from the done-rule length, numbered items, files named and the past cost of similar titles),
 * scope role "intake" (the moment a ticket is added), 20 tickets per arm. Only tickets Jev was unsure about differ; the report has cost built in.
 * "large failed on sonnet" counts a large-tier ticket that failed after a build on Sonnet (the case an under-sized ticket falls into). Compare how well size predicts cost per arm with `dobby scoreboard` (cost per size).
 * Nothing is promoted without `dobby experiment promote`; the owner reads the report first.
 */
export function sizeSignalsExperiment(cfg: Config = baseConfig()): Experiment {
  const large =
    cfg.sizes
      .filter((s) => s.tier === "large")
      .map((s) => `'${s.name}'`)
      .join(",") || "''"
  return {
    name: "size-signals",
    arms: [{ name: "default" }, { name: "signals", set: { "sizing.fallback": "signals" } }],
    scope: { roles: ["intake"] },
    ticketsPerArm: 20,
    metrics: [
      {
        name: "large failed on sonnet",
        sql: `SELECT COUNT(*) FROM tickets t WHERE t.id = :ticket AND t.status = 'failed' AND t.size IN (${large}) AND EXISTS (SELECT 1 FROM runs r WHERE r.ticket = t.id AND r.kind = 'build' AND r.model LIKE '%sonnet%')`,
      },
      { name: "sized by signals", sql: "SELECT COUNT(*) FROM tickets WHERE id = :ticket AND size_by = 'signals'" },
    ],
  }
}
