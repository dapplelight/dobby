// Leaf module (no imports): config-edit.ts reads these at load, so they cannot live in appcheck.ts (import cycle via experiments.ts).
export type AppCfg = {
  start: string
  url: string
  waitSeconds: number
  env: Record<string, string>
  flowsDir: string
  flowTimeoutSeconds: number
  onlyTouched: boolean
  askBuilder: "off" | "ui-tickets" | "all"
  sendShot: boolean
  outMax: number
  builderVerify: "off" | "on"
  skillTicketAfter: number
  stressRuns: number
  maxSeconds: number
  skillBootstrap: "auto" | "ask" | "off"
  promptLayout: "cached" | "inline"
  builderSkills: "off" | "on"
  builderChecklist: boolean
  selfCheck: boolean
  fixRoundScope: "full" | "findings"
  qaPath: string
  external: string
  externalReport: string
  externalSeconds: number
}
export const APP_DEFAULTS: AppCfg = {
  start: "",
  url: "http://localhost:3000",
  waitSeconds: 60,
  env: {},
  flowsDir: "e2e/flows",
  flowTimeoutSeconds: 30,
  onlyTouched: true,
  askBuilder: "ui-tickets",
  sendShot: false,
  outMax: 4000,
  builderVerify: "off",
  skillTicketAfter: 3,
  stressRuns: 5,
  maxSeconds: 300,
  skillBootstrap: "auto",
  promptLayout: "cached",
  builderSkills: "off",
  builderChecklist: false,
  selfCheck: false,
  fixRoundScope: "full",
  qaPath: "/",
  external: "",
  externalReport: ".visual/report.json",
  externalSeconds: 120,
}
