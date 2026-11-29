// The last line of `dobby doctor`: what works, in one plain line.
type Row = { name: string; ok: boolean; required?: boolean }
export type SummaryInput = {
  base: Row[] // the machine checks (tools, sign-ins, config, jobs)
  rows: Row[] // the pipeline checks
  projects: { deploy?: string | null }[]
  paused: { builders: boolean; merges: boolean } // from the pause system (src/pause.ts)
}
const BUILD_ROWS = ["claude session", "origin/base"] // the pipeline rows that stop a build from starting or opening a PR

export function doctorSummary(i: SummaryInput): string {
  const broken = [...i.base.filter((r) => r.required && !r.ok), ...i.rows.filter((r) => BUILD_ROWS.includes(r.name) && !r.ok)].map((r) => r.name)
  const build = !i.projects.length
    ? "No project yet: run dobby init"
    : broken.length
      ? `Not ready to build: fix ${[...new Set(broken)].join(", ")}`
      : i.paused.builders
        ? "Ready, but builders are paused"
        : "Ready to build and open PRs"
  const deploy = i.projects.some((p) => p.deploy) ? "deploy set up" : "deploy not set up"
  return `${build} · ${i.paused.merges ? "merges paused" : "merges on"} · ${deploy}`
}
