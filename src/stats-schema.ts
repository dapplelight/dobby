// The one list of what opt-in crash reports and usage stats may send (docs/manual/stats.md is generated from it). The client (src/stats.ts),
// the Worker (stats-worker/) and scripts/gen-docs.ts all import this file. An event with a field or value that is not here is not valid, so it is never sent
// and the Worker answers 400. Every field has a short description: that text is the manual.
import { z } from "zod"

const STEPS = ["checks", "repos", "chat", "tools", "settings", "jobs", "first_ticket"] as const
export const REASONS = ["gh_missing", "gh_signed_out", "claude_missing", "claude_signed_out", "git_missing", "node_old", "no_repos", "tests_failed", "skipped", "other"] as const
export const HELP_KINDS = ["no-commands", "verify-failed", "check"] as const
const PLANS = ["pro", "max", "max20", "api", "unknown"] as const
export const ROLES = [
  "builder",
  "checker",
  "qa",
  "tester",
  "reviewer",
  "lead",
  "product-manager",
  "area-pm",
  "coach",
  "scout",
  "front-desk",
  "chief-of-staff",
  "designer",
  "onboarder",
  "program-manager",
] as const
export const FEATURES = ["dashboard", "mcp_stdio", "mcp_http", "discord_buttons", "brief_sent", "deploy_tap", "role_override", "config_set"] as const

export const FAIL_REASONS = ["verify_failed", "conflict", "quota", "review_rounds", "timeout", "other"] as const
// Fixed lists for the gate and setup-failure counts. Copies of GATE_NAMES (src/gates.ts) and the classifySetup ids (src/setup-failure.ts): the Worker cannot import those files, tests/stats.test.ts keeps them in step.
export const GATE_CATEGORIES = [
  "testGuard",
  "testGuardBuild",
  "checkEdits",
  "coverage",
  "proof",
  "doneWhen",
  "app",
  "flows",
  "externalCheck",
  "verify",
  "traceMisses",
  "requireCheck",
  "needsPerson",
] as const
export const SETUP_CAUSES = ["cert", "credits", "rule", "token", "project", "ci"] as const
// Fixed lists for the cost, speed and sizing fields. A model name is sorted into one of MODEL_TIERS (the name itself is never sent).
export const MODEL_TIERS = ["haiku", "sonnet", "opus", "other"] as const
export const STAGES = ["build", "verify", "review", "merge"] as const
// Fixed lists for the feature-use fields. Copies of the config keys (chat.*), the provider and harness ids (src/providers/presets.ts) and the pipeline check names (src/health.ts): tests/stats.test.ts keeps them in step.
export const ROLES_ON = ["scout", "coach", "cos", "lessons", "standup"] as const
export const CHAT_KINDS = ["ticketThreads", "statusLine", "commentary", "fixRounds", "deployedPost", "morningCards", "eveningDigest", "usagePost", "selfFixNotes", "stuckPings"] as const
export const PROVIDER_IDS = [
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "deepseek",
  "xai",
  "groq",
  "mistral",
  "together",
  "fireworks",
  "deepinfra",
  "zai",
  "moonshot",
  "qwen",
  "minimax",
  "nvidia",
  "huggingface",
  "vercel",
  "bedrock",
  "vertex",
  "azure",
  "ollama",
  "lmstudio",
  "llamacpp",
  "vllm",
  "custom",
  "claude-code",
  "codex-cli",
  "gemini-cli",
] as const
export const CONNECTORS = ["discord", "slack", "telegram", "mcp", "coderabbit", "greptile", "copilot"] as const
export const HEALTH_CHECKS = [
  "jobs",
  "fixing",
  "stuck",
  "reviews",
  "cap",
  "merge_block_scan",
  "merge_block",
  "running",
  "builds",
  "idle",
  "dist",
  "dist_build",
  "tick_log",
  "listener_log",
  "project_files",
  "claude",
  "usage",
  "graph_db",
  "dobby_db",
  "disk",
] as const
// Fixed lists for the skills field. BUNDLED_SKILLS = the folder names in skills/ (tests/stats.test.ts keeps them in step); PUBLIC_SKILLS = well-known public skills, extend it here. A skill not on either list is only counted, never named.
export const BUNDLED_SKILLS = [
  "android-aso",
  "competitor-profiling",
  "create-prd",
  "customer-journey-map",
  "diagnosing-bugs",
  "dobby-setup",
  "evaluation",
  "find-bugs",
  "harness-engineering",
  "heuristic-evaluation",
  "interview-me",
  "outcome-roadmap",
  "pre-mortem",
  "prioritization-frameworks",
  "product-brainstorming",
  "react-native-best-practices",
  "release-notes",
  "retro",
  "review-management",
  "security-review",
  "sentiment-analysis",
  "sprint-plan",
  "test-driven-development",
  "verification-before-completion",
  "writing-for-agents",
] as const
export const PUBLIC_SKILLS = [
  "skill-creator",
  "frontend-design",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "webapp-testing",
  "mcp-builder",
  "brand-guidelines",
  "canvas-design",
  "algorithmic-art",
  "doc-coauthoring",
  "internal-comms",
  "slack-gif-creator",
  "theme-factory",
  "web-artifacts-builder",
  "brainstorming",
  "systematic-debugging",
  "writing-plans",
  "executing-plans",
  "using-superpowers",
  "requesting-code-review",
  "receiving-code-review",
  "finishing-a-development-branch",
  "using-git-worktrees",
  "subagent-driven-development",
  "dispatching-parallel-agents",
  "writing-skills",
] as const
export const SKILL_NAMES = [...BUNDLED_SKILLS, ...PUBLIC_SKILLS] as const
export const SKILL_COUNT = ["0", "1-2", "3-5", "6-10", "11+"] as const
export const skillBucket = (n: number): (typeof SKILL_COUNT)[number] => (n <= 0 ? "0" : n <= 2 ? "1-2" : n <= 5 ? "3-5" : n <= 10 ? "6-10" : "11+")
export const DASH_ACTIONS = ["approve", "decline", "hint", "take_over"] as const
// Fixed lists for the A/B experiment fields. EXPERIMENT_KEYS = the top-level settings of the config (Object.keys of Schema.shape in src/config.ts, minus the internal "migrated"): tests/stats.test.ts keeps them in step.
export const EXPERIMENT_KEYS = [
  "timezone",
  "timezoneLabel",
  "quietHours",
  "eveningPostHour",
  "github",
  "board",
  "clientNames",
  "clientProjects",
  "clientWords",
  "publicWords",
  "frontDeskDenyMcp",
  "watchJobs",
  "paths",
  "tools",
  "chat",
  "discord",
  "providers",
  "review",
  "ticketBudget",
  "sizes",
  "pacing",
  "runErrors",
  "usageSource",
  "usageAlerts",
  "eval",
  "evalReview",
  "check",
  "verifyBoard",
  "usageReport",
  "inbox",
  "triage",
  "notify",
  "mcp",
  "standup",
  "watch",
  "blockedTitles",
  "blockedRouting",
  "selfProject",
  "coach",
  "lessons",
  "models",
  "efforts",
  "graphifyQueryBudget",
  "jevMergeFloor",
  "pm",
  "lead",
  "onboard",
  "stats",
  "privacy",
  "retryLimit",
  "retry",
  "builders",
  "split",
  "sizing",
  "goals",
  "autoUpdate",
  "transcriptRetentionDays",
  "tmpRetentionHours",
  "backups",
  "sandboxTmpDir",
  "tmpPrefixes",
  "tmpWarnEntries",
  "needsYouCleanMinutes",
  "shipMergedPrs",
  "shipMergedMinutes",
  "builderContextCeiling",
  "ceilingSplitAfter",
  "dedupeReads",
  "handoffAtContext",
  "handoffMaxOverlap",
  "handoffMaxRuns",
  "splitBeforeBuild",
  "guardMode",
  "guard",
  "shipPreflight",
  "sameFailure",
  "qaBrowser",
  "qaWidths",
  "qaPath",
  "qaShotBase",
  "harnessInstall",
  "build",
  "setupFailures",
  "builder",
  "verify",
  "worktrees",
  "trace",
  "dashboard",
  "installDomains",
  "verifyCoverage",
  "freshRetries",
  "flakeRerunCmd",
  "gates",
  "appStart",
  "appUrl",
  "appWaitSeconds",
  "appEnv",
  "flowsDir",
  "flowTimeoutSeconds",
  "flowsOnlyTouched",
  "askBuilderForFlow",
  "sendScreenshotToBuilder",
  "externalCheck",
  "externalCheckReport",
  "externalCheckTimeoutSeconds",
  "cacheTtl",
  "promptLayout",
  "builderSkills",
  "builderChecklist",
  "selfCheck",
  "fixRoundScope",
  "builderVerify",
  "verifySkillTicketAfter",
  "verifyStressRuns",
  "verifyMaxSeconds",
  "verifySkillBootstrap",
  "reviewResumeOnMaxTurns",
  "buildSkipHooks",
  "recoverOutput",
  "deployOnFailure",
  "deployFrom",
  "mergeChecks",
  "merge",
  "reviewCap",
  "reviewPace",
  "billing",
  "api",
  "costComment",
  "backgroundJobs",
  "doneWhenRequired",
  "doneWhenModel",
  "tooVagueAction",
  "proofOnPr",
  "proofInNotification",
  "featureMapToTester",
  "feedback",
  "checkOutputMax",
  "safety",
  "experiments",
  "expStopMargin",
  "expStopAfter",
  "watchExperiment",
] as const
export const EXPERIMENT_ENDS = ["promoted", "stopped_early", "out_of_tickets"] as const
export const GAPS = ["worse", "0-5", "5-15", "15+"] as const
export const ARM_TICKETS = ["<10", "10-19", "20-39", "40+"] as const
export const PAGES = ["home", "work", "goals", "activity", "reviews", "usage", "team", "settings", "ticket", "setup"] as const
export const COMMANDS = ["init", "add", "status", "queue", "retry", "approve", "decline", "merge", "deploy", "dashboard", "mcp", "listen", "start", "stats", "scoreboard", "receipt"] as const

const d = <T extends z.ZodTypeAny>(s: T, text: string) => s.describe(text)
const bucket = <T extends [string, ...string[]]>(vals: T, text: string) => d(z.enum(vals), text)
export const COUNT: ["0", "1-2", "3-5", "6+"] = ["0", "1-2", "3-5", "6+"]
export const countBucket = (n: number): (typeof COUNT)[number] => (n <= 0 ? "0" : n <= 2 ? "1-2" : n <= 5 ? "3-5" : "6+")
const counts = (keys: readonly string[], text: string) =>
  d(
    z
      .object(Object.fromEntries(keys.map((k) => [k, z.enum(COUNT).optional()])) as z.ZodRawShape)
      .strict()
      .optional(),
    text,
  )
const pair = (a: string, b: string, text: string) =>
  d(
    z
      .object({ [a]: z.enum(COUNT), [b]: z.enum(COUNT) })
      .strict()
      .optional(),
    text,
  )
const tens = (text: string) =>
  d(
    z
      .number()
      .int()
      .min(0)
      .max(100)
      .refine((n) => n % 10 === 0, "a multiple of 10"),
    text,
  )

/** On every event. */
const Base = {
  install: d(z.string().uuid(), "random id made when you said yes; `dobby stats reset-id` makes a new one"),
  v: d(z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/), "Dobby version"),
  os: d(z.enum(["darwin", "linux"]), "operating system"),
  node: d(z.number().int().min(1).max(99), "Node major version"),
  day: d(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), "UTC date, no time"),
}
const ev = <N extends string, P extends z.ZodRawShape>(name: N, props?: P) => z.object({ ...Base, name: z.literal(name), ...(props ? { props: z.object(props).strict() } : {}) }).strict()

export const Event = z.discriminatedUnion("name", [
  ev("setup_started"),
  ev("setup_step", { step: d(z.enum(STEPS), "which setup step"), ok: d(z.boolean(), "whether it passed"), reason: d(z.enum(REASONS).optional(), "why it did not pass, from a fixed list") }),
  ev("setup_done"),
  ev("first_ticket"),
  ev("first_pr"),
  ev("first_merge"),
  ev("first_week_report"),
  ev("setup_help", {
    kind: d(z.enum(HELP_KINDS), "what the help was asked about: a repo with no commands, a repo that failed to verify, or a failed machine check"),
    ok: d(z.boolean(), "whether Claude gave an answer that could be read"),
  }),
  ev("heartbeat", {
    plan: d(z.enum(PLANS), "your Claude plan, from billing.planUsd (20 pro, 100 max, 200 max20) or api in API-key mode"),
    projects: bucket(["0", "1", "2-3", "4+"], "how many projects, as a range"),
    shipped: bucket(COUNT, "tickets shipped in the last 24 hours, as a range"),
    sent_back: bucket(["0", "<25", "25-50", "50+"], "share of pull requests the reviewer sent back in the last 7 days, in percent, as a range"),
    safety: d(z.enum(["strict", "balanced", "autonomous"]), "safety.preset"),
    review_auto: d(z.enum(["off", "drafts", "on"]), "review.auto"),
    merges_paused: d(z.boolean(), "whether merging is paused"),
    chat: d(z.enum(["terminal", "discord"]), "where Dobby asks you things"),
    week_cap: tens("pacing.weekCap, rounded down to a multiple of 10"),
    week_used: d(tens("share of the weekly plan used when the last week reset, rounded down to a multiple of 10").optional(), "absent when no reading exists"),
    features: d(
      z.object(Object.fromEntries(FEATURES.map((f) => [f, z.boolean()])) as Record<(typeof FEATURES)[number], z.ZodBoolean>).strict(),
      `which of these were used in the last 24 hours: ${FEATURES.join(", ")}`,
    ),
    outcomes: d(
      z
        .object({ shipped: z.enum(COUNT), failed: z.enum(COUNT), declined: z.enum(COUNT), waiting: z.enum(COUNT) })
        .strict()
        .optional(),
      "tickets that ended each way in the last 7 days, as ranges",
    ),
    fail_reasons: d(
      z
        .object(
          Object.fromEntries(FAIL_REASONS.map((r) => [r, z.enum(COUNT).optional()])) as unknown as Record<
            (typeof FAIL_REASONS)[number],
            z.ZodOptional<z.ZodEnum<{ "0": "0"; "1-2": "1-2"; "3-5": "3-5"; "6+": "6+" }>>
          >,
        )
        .strict()
        .optional(),
      "failed or waiting tickets in the last 7 days by cause, sorted from a fixed list (the note text itself is never sent); only causes that happened",
    ),
    verify_failed: bucket(["0", "<25", "25-50", "50+"], "share of test runs (verify) that failed in the last 7 days, in percent, as a range; absent when none ran").optional(),
    verify_main_broken: d(z.enum(COUNT).optional(), "test runs in the last 7 days that passed only because the same tests already fail on the main branch, as a range"),
    test_coverage: bucket(["0", "<50", "50-99", "100"], "share of projects that have a test command, in percent, as a range; absent with no projects").optional(),
    conflicts: d(z.enum(COUNT).optional(), "tickets made in the last 7 days to resolve a merge conflict, as a range"),
    stuck: d(z.enum(COUNT).optional(), "tickets stuck in fixing for over 24 hours right now, as a range"),
    blocked_twice: d(z.enum(COUNT).optional(), "tickets right now whose builder answered BLOCKED for the same reason twice, as a range"),
    setup_causes: counts(SETUP_CAUSES, `tickets that waited on a machine or setup problem in the last 7 days by cause, from a fixed list: ${SETUP_CAUSES.join(", ")}; only causes that happened`),
    setup_auto_fixed: d(z.enum(COUNT).optional(), "tickets that went back in the queue by themselves after a setup problem cleared, in the last 7 days, as a range"),
    findings: d(
      z
        .object({ applied: z.enum(COUNT), dismissed: z.enum(COUNT), missed: z.enum(COUNT) })
        .strict()
        .optional(),
      "review findings in the last 7 days as ranges: applied (fixed), dismissed, and missed (a bug traced back to a pull request the review passed)",
    ),
    gate_blocks: counts(GATE_CATEGORIES, `times a safety gate blocked something in the last 7 days by gate, from a fixed list: ${GATE_CATEGORIES.join(", ")}; only gates that blocked`),
    gate_overrides: d(z.enum(COUNT).optional(), "times you overrode a safety gate block with Allow once in the last 7 days, as a range"),
    review_rounds: d(z.enum(["none", "1", "2", "3+"]).optional(), "reviews per pull request, typical value over the last 7 days"),
    first_merge_days: d(z.enum(["never", "same_day", "within_week", "later"]).optional(), "time from the first ticket to the first merge"),
    install_age_days: d(z.enum(["0", "1-6", "7-29", "30+"]).optional(), "days since the first usage report was prepared, as a range"),
    install_method: d(z.enum(["npm", "git"]).optional(), "installed from npm or from a git clone"),
    merge_checks: d(z.enum(["all", "required"]).optional(), "mergeChecks setting"),
    deploy_mode: d(z.enum(["ask", "auto"]).optional(), "deploy setting"),
    billing: d(z.enum(["plan", "apiKey"]).optional(), "whether runs use a plan sign-in or an API key"),
    chat_backend: d(z.enum(["terminal", "discord", "slack", "telegram"]).optional(), "where Dobby asks you things, more exact than chat"),
    commands: d(z.array(z.enum(COMMANDS)).max(COMMANDS.length).optional(), "which of these dobby commands ran in the last 24 hours (names only, never arguments)"),
    pages: d(z.array(z.enum(PAGES)).max(PAGES.length).optional(), "which dashboard pages were opened in the last 24 hours"),
    cost_per_ticket: d(
      z.enum(["<1", "1-3", "3-10", "10+"]).optional(),
      "median cost of a ticket shipped in the last 7 days, in US dollars, as a range; absent when none shipped with a cost on record",
    ),
    model_picks: counts(
      MODEL_TIERS,
      `tickets in the last 7 days whose Builder model Dobby picked automatically, by model tier, from a fixed list: ${MODEL_TIERS.join(", ")}; only tiers that were used (the model name itself is never sent)`,
    ),
    model_cheaper_enough: d(
      z.enum(["0", "<50", "50-89", "90+"]).optional(),
      "share of automatically picked tickets shipped in the last 7 days that never needed a stronger model than the first pick, in percent, as a range; absent when none",
    ),
    time_to_pr: d(z.enum(["<1h", "1-4h", "4-24h", "24h+"]).optional(), "median time from ticket made to its first review, for tickets shipped in the last 7 days, as a range; absent when none"),
    slowest_stage: d(z.enum(STAGES).optional(), `the stage that took the most time across tickets shipped in the last 7 days, from a fixed list: ${STAGES.join(", ")}`),
    size_wrong: d(
      z.enum(["0", "<25", "25-50", "50+"]).optional(),
      "share of tickets made in the last 7 days whose size was changed afterwards (by you, a split or the context limit), in percent, as a range; absent when no tickets",
    ),
    pace_holds: d(z.enum(COUNT).optional(), "times in the last 7 days that waiting work was held because of the plan's usage limit or pacing caps, as a range"),
    roles_on: d(z.array(z.enum(ROLES_ON)).max(ROLES_ON.length).optional(), `which of these roles are switched on: ${ROLES_ON.join(", ")}`),
    chat_kinds: d(z.array(z.enum(CHAT_KINDS)).max(CHAT_KINDS.length).optional(), `which optional chat message kinds are on (chat.* settings): ${CHAT_KINDS.join(", ")}`),
    taps_answered: d(z.enum(COUNT).optional(), "chat button taps answered in the last 7 days, as a range"),
    providers: d(
      z.array(z.enum(PROVIDER_IDS)).max(PROVIDER_IDS.length).optional(),
      "which model providers and harnesses are set up in the providers settings, from the preset list (a name that is not on the list is never sent)",
    ),
    connectors: d(z.array(z.enum(CONNECTORS)).max(CONNECTORS.length).optional(), `which connector types are in use: the chat app, MCP, an external reviewer; from ${CONNECTORS.join(", ")}`),
    update: pair("ok", "failed", "automatic updates in the last 7 days that installed or failed, as ranges; absent when none ran"),
    migrate: pair("ok", "failed", "dobby migrate runs in the last 7 days that worked or failed, as ranges; absent when none ran"),
    health_fails: d(z.array(z.enum(HEALTH_CHECKS)).max(HEALTH_CHECKS.length).optional(), `pipeline health checks failing at the last hourly run, from a fixed list: ${HEALTH_CHECKS.join(", ")}`),
    retry: pair("used", "shipped", "dobby retry runs in the last 7 days, and how many of those tickets have since shipped, as ranges; absent when none ran"),
    dashboard_actions: counts(DASH_ACTIONS, `dashboard actions taken in the last 7 days, as ranges: ${DASH_ACTIONS.join(", ")} (take_over = take-over); only actions that happened`),
    experiment_keys: d(
      z.array(z.enum(EXPERIMENT_KEYS)).max(EXPERIMENT_KEYS.length).optional(),
      "which Dobby settings your A/B experiments test, by the setting's top-level name from the list of Dobby's own settings (never an experiment name, an arm name, a value or any prompt text); absent when you have no experiments",
    ),
    experiments: pair("built_in", "custom", "A/B experiments in your config, built in with Dobby or made by you, as ranges; absent when none"),
    experiment_ends: counts(
      EXPERIMENT_ENDS,
      `how experiments that ended in the last 7 days ended, as ranges: ${EXPERIMENT_ENDS.join(", ")} (stopped_early = stopped by you or by the safety stop; out_of_tickets = every arm got its tickets); only ones that happened`,
    ),
    experiment_win: d(
      z
        .object({ shipped: z.enum(GAPS).optional(), sent_back: z.enum(GAPS).optional(), cost: z.enum(GAPS).optional() })
        .strict()
        .optional(),
      "how far the winning arm beat the first arm (the control) in experiments that ended in the last 7 days, as a range of points (shipped rate, sent-back rate) or percent (cost per ticket); worse = the winner did worse; absent when no experiment had a winner",
    ),
    experiment_tickets: d(z.enum(ARM_TICKETS).optional(), "tickets in the smallest arm when experiments that ended in the last 7 days ended, as a range"),
    skills: d(
      z
        .object({
          installed: d(
            z.object(Object.fromEntries(SKILL_NAMES.map((k) => [k, z.boolean()])) as Record<(typeof SKILL_NAMES)[number], z.ZodBoolean>).strict(),
            "whether each skill on the fixed list is installed (Dobby's own and well-known public ones, matched by folder name)",
          ),
          used: d(z.array(z.enum(SKILL_NAMES)).max(SKILL_NAMES.length).optional(), "which of Dobby's own skills a role that ran in the last 24 hours uses; absent when none"),
          other: d(z.enum(SKILL_COUNT), "how many other skills you have installed (your own, private or any not on the list), as a range; they are never named"),
        })
        .strict()
        .optional(),
      "which skills are installed, found from folder names only in your Claude skills folder and your projects' .claude/skills; file contents are never read",
    ),
    roles: d(
      z
        .object(
          Object.fromEntries(ROLES.map((r) => [r, bucket(COUNT, "runs in the last 24 hours, as a range").optional()])) as unknown as Record<
            (typeof ROLES)[number],
            z.ZodOptional<z.ZodEnum<{ "0": "0"; "1-2": "1-2"; "3-5": "3-5"; "6+": "6+" }>>
          >,
        )
        .strict(),
      "runs per role in the last 24 hours, as a range; only roles that ran",
    ),
  }),
  ev("crash", {
    kind: d(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), "the error's class name, like TypeError"),
    where: d(z.array(z.string().regex(/^[\w-][\w./-]{0,119}:\d{1,6}$/)).max(8), "file:line of frames inside Dobby's own package, paths relative to the package; other frames are dropped"),
    command: d(z.string().regex(/^[a-z][a-z0-9-]{0,40}$/), "the dobby subcommand or job that failed"),
    code: d(
      z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,40}$/)
        .optional(),
      "Dobby's own error code, if the error had one",
    ),
  }),
])
export type StatsEvent = z.infer<typeof Event>
export type EventName = StatsEvent["name"]

/** The shapes the Worker and the docs walk. */
const EVENT_NAMES = ["setup_started", "setup_step", "setup_done", "first_ticket", "first_pr", "first_merge", "first_week_report", "setup_help", "heartbeat", "crash"] as const
const FUNNEL = ["setup_started", "setup_step", "setup_done", "first_ticket", "first_pr", "first_merge", "first_week_report"] as const
export const MAX_BODY = 16 * 1024
export const MAX_CRASHES_PER_DAY = 10
export const MAX_EVENTS_PER_INSTALL_PER_DAY = 200

/** One line per event for the manual: when it is sent. */
export const WHEN: Record<EventName, string> = {
  setup_started: "once, when `dobby init` starts (usage stats)",
  setup_step: "once per setup step (usage stats)",
  setup_done: "once, when `dobby init` finishes (usage stats)",
  first_ticket: "once, the first time a ticket exists (usage stats)",
  first_pr: "once, the first time a ticket has a pull request (usage stats)",
  first_merge: "once, the first time a ticket has merged (usage stats)",
  first_week_report: "once, the first time the 7-day scoreboard or receipt was read (usage stats)",
  setup_help: "once, the first time you click Ask Claude in setup (usage stats)",
  heartbeat: "at most once a day (usage stats)",
  crash: "when Dobby fails with an unexpected error, at most 10 a day (crash reports)",
}

/** [event, field, type, description] for the manual. */
export function fieldRows(): { event: string; field: string; type: string; text: string }[] {
  const type = (s: z.ZodTypeAny): string => {
    while (s instanceof z.ZodOptional) s = s.unwrap() as z.ZodTypeAny
    if (s instanceof z.ZodEnum) return (s.options as string[]).join(" \\| ")
    if (s instanceof z.ZodBoolean) return "true \\| false"
    if (s instanceof z.ZodNumber) return "number"
    if (s instanceof z.ZodArray) return "list of text"
    if (s instanceof z.ZodObject) return "object"
    return "text"
  }
  const text = (s: z.ZodTypeAny): string => s.description ?? (s instanceof z.ZodOptional ? text(s.unwrap() as z.ZodTypeAny) : "")
  const rows: { event: string; field: string; type: string; text: string }[] = []
  const common = Event.options[0].shape as Record<string, z.ZodTypeAny>
  for (const k of ["install", "v", "os", "node", "day"]) rows.push({ event: "every event", field: k, type: type(common[k]), text: text(common[k]) })
  for (const o of Event.options) {
    const name = (o.shape.name as z.ZodLiteral<string>).value
    const props = (o.shape as Record<string, z.ZodTypeAny>).props as z.ZodObject<z.ZodRawShape> | undefined
    if (!props) {
      rows.push({ event: name, field: "", type: "", text: "no other fields" })
      continue
    }
    for (const [k, v] of Object.entries(props.shape as Record<string, z.ZodTypeAny>)) rows.push({ event: name, field: `props.${k}`, type: type(v), text: text(v) })
  }
  return rows
}
