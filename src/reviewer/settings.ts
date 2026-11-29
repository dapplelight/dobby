// Reviewer settings: the `review` section of the config. Standalone (zod + node only) so src/reviewer/ can leave Dobby later.
//
// DEFAULTS below are what runs with no `review` section; any `review.*` key turns one piece on or retunes it, and
// `review.repos["owner/name"]` overrides those for one repo. Safety limits stay on by default: commands only from users with
// write access, a full-review cap per PR per day, 4 auto reviews per scan, and `fix` only queues a builder ticket (never pushes).
import { matchesGlob } from "node:path"
import { z } from "zod"

const fields = {
  // on = auto-review every open PR, drafts too; drafts = auto-review all but drafts (what Dobby always did); off = only on request
  auto: z.enum(["on", "drafts", "off"]),
  includePaths: z.array(z.string()), // globs; non-empty = only these files are reviewed
  excludePaths: z.array(z.string()), // globs never reviewed (lockfiles, generated code)
  branches: z.array(z.string()), // base-branch globs auto-reviewed; empty = every base branch
  skipLabel: z.string(), // a PR with this label is not auto-reviewed ("" = none)
  mentionOnly: z.boolean(), // no auto reviews; only `@<handle> review` (turns commands on)
  // On a public repo @dobby may be a real GitHub user who gets pinged: pick a handle you control (a bot account, your org's name).
  handle: z
    .string()
    .regex(/^[\w-]+$/)
    .refine((h) => h.toLowerCase() !== "foreman", "@foreman is the owner chat; pick another handle"),
  botLogin: z.string().regex(/^([\w-]+(\[bot\])?)?$/), // also answer `@<botLogin> <verb>` (the GitHub App or bot account you review as); "" = only the handle
  commands: z.boolean(), // PR comment commands from users with write access
  fullReviewsPerDay: z.number().int().min(0), // `full review` per PR per day
  maxPerScan: z.number().int().min(1), // auto reviews per review-scan
  parallel: z.number().int().min(1).max(8), // reviews of one scan that run at the same time (each in its own worktree; the budget is checked before each starts)
  instant: z.enum(["off", "on"]), // on = the listener polls GitHub every 60 s (list calls only, no AI) and reviews a new head or an `@<handle> review` comment at once; off = the 15-minute sweep only
  maxChats: z.number().int().min(0), // owner @foreman chat answers per scan
  maxCommandsPerScan: z.number().int().min(0), // commands, thread questions and learnings handled per scan
  ask: z.boolean(), // `@<handle> ask` and replies in our review threads get an answer
  describe: z.boolean(), // `@<handle> describe` fills an EMPTY PR description (off: the suggestion goes in the walkthrough)
  maxChunkLines: z.number().int().min(0), // a PR whose diff GitHub refuses (over 20000 lines) or that is over 300 files is reviewed in chunks of at most this many changed lines (0 = files only)
  generatedPaths: z.array(z.string()), // globs not read when a PR is reviewed in chunks (lockfiles, generated code): listed in the walkthrough instead. Reviews that merge on a pass (strict, Dobby, owner) read them anyway
  maxFindings: z.number().int().min(0), // 0 = no cap (ranked, most severe first)
  strictness: z.enum(["chill", "default", "assertive"]),
  // A finding category of a repo whose hit rate (fixed over fixed, dismissed and ignored) is under this (0 to 1) over at least quietMinFindings
  // findings goes in the walkthrough summary instead of inline comments. 0 = off (default). Read it with `dobby scoreboard`.
  quietBelow: z.number().min(0).max(1),
  quietMinFindings: z.number().int().min(1), // decided findings a category needs before quietBelow applies
  ignoredAfterDays: z.number().int().min(1), // a finding still open after this many days counts as ignored
  // normal = the full walkthrough on every review. quiet = a PR with no blocking (high or medium) finding gets one "Looks good" line and an approve (the approve needs review.app); nits (low findings) go in a collapsed details block, never inline.
  mode: z.enum(["quiet", "normal"]),
  riskBump: z.boolean(), // a haiku/sonnet pick on a diff touching riskPaths becomes opus
  riskPaths: z.array(z.string()),
  // Review depth by risk. off = the model the rules and Jev pick, one reviewer. auto = a diff of only docs and tests (quickPaths) gets a quick
  // pass on Haiku; a diff touching riskPaths, or at least deepLines lines or deepFiles files, or one Jev triages as opus, gets Opus plus an
  // independent second reviewer (secondReviewer) whose findings are merged in. Everything else is unchanged. The walkthrough shows depth, why and cost.
  depth: z.enum(["off", "auto"]),
  quickPaths: z.array(z.string()), // globs: a diff where every file matches (and none matches riskPaths) is a quick pass
  deepLines: z.number().int().min(0), // changed lines at which a diff is deep (0 = size never makes it deep)
  deepFiles: z.number().int().min(0), // changed files at which a diff is deep (0 = size never makes it deep)
  secondReviewer: z.enum(["haiku", "sonnet", "opus"]), // model of the independent second reviewer on a deep diff
  // Two-tier risk. on = Opus only for auth, billing and payments, migrations, schema and .sql, secrets and .env, and deploy config (wrangler, eas.json, app.json);
  // agent prompts, rules, guards and Dobby's own core files (roles, skills, projects, bin, the CLI, the ticket and review graphs, the policy...) get Sonnet for the
  // review but still count as a big merge for the merge gate. off = every sensitive path is Opus, as before.
  riskTiers: z.boolean(),
  // A re-review of only the commits pushed since the last reviewed head. same = the model the first review picked. sonnet = an Opus pick drops to Sonnet
  // (and its second reviewer is skipped) unless those new commits themselves touch an Opus path (the riskTiers list). A sensitive ticket or a pinned review.reviewer keeps its model.
  // haiku = an Opus or Sonnet pick drops to Haiku the same way, even under a pinned review.reviewer (a sensitive ticket still keeps its model).
  rereviewModel: z.enum(["same", "sonnet", "haiku"]),
  // A re-review of only the new commits reads at the same effort as the first review (same, default) or one level lower (lower: high to medium, medium to low).
  rereviewEffort: z.enum(["same", "lower"]),
  // on = a quick review (a Haiku or Sonnet pick, or depth quick) runs at effort medium with the context pack and impact lookups off; a deep review (an Opus pick, or depth deep) keeps effort high and all context.
  lightQuick: z.boolean(),
  maxTurns: z.object({
    quick: z.number().int().min(0).default(0), // most turns (claude --max-turns) one reviewer run may take on a quick review: a Haiku or Sonnet pick, or depth quick. 0 = no cap. A run that hits the cap is retried once without the cap.
    deep: z.number().int().min(0).default(0), // the same for a deep review: an Opus pick, or depth deep. 0 = no cap.
    first: z.number().int().min(0).default(80), // the least turns a FIRST review (the whole PR, not a re-review of new commits) gets when its tier has a cap: a smaller cap is raised to this, so the first read does not fail with error_max_turns and run twice. 0 = use the tier cap as set.
  }),
  // Files that are prompts or docs only (globs). A change to only these is not a sensitive path: normal review pick (never skipped as docs-only) and merge gate, not the strict Opus review,
  // unless the file also matches a tier-1 rule (auth, money, schema, secrets, deploy config). Project files (projects/*.md: install and verify commands, gates, permissions), policy, permission and guard files are not in the
  // default list, so they stay sensitive. [] = every agent prompt and rule path is sensitive, as before.
  promptOnlyPaths: z.array(z.string()),
  // Who finds the bugs. dobby = Dobby's own reviewer (default). claude-code = Claude Code's built-in /code-review in the read-only PR worktree
  // (effort from the depth gate: quick = medium, deep = high); its findings go through the same severity, proof, inline posting, verdict and fix
  // rounds. An answer Dobby cannot read falls back to the dobby engine. both = run the two on the same head and record each one's findings
  // for `dobby scoreboard`; only enginePrimary posts.
  engine: z.enum(["dobby", "claude-code", "both"]),
  enginePrimary: z.enum(["dobby", "claude-code"]), // with engine both: which one's findings are posted and decide the verdict
  contextPack: z.boolean(), // callers, tests and history of the changed files from graphify-out/graph.json, when present
  contextFiles: z.number().int().min(1), // changed files the context pack covers
  // For each exported function, type or API the PR changes, the reviewer is given where else the repo uses it (callers from graphify-out/graph.json,
  // else git grep at the PR head) and checks them against the new behaviour; a break is reported at the caller's file:line even outside the diff.
  impact: z.boolean(),
  impactMaxSymbols: z.number().int().min(1), // changed exported symbols whose usages are looked up per review
  // Diff lines that delete or skip a test, remove or loosen an assert, or lower a coverage bar are listed for the reviewer, who reports each real one as a high finding.
  testGuard: z.boolean(),
  // A changed test whose expected value is computed from the code under test or from the actual result can never fail (`assert.deepEqual(r, asSkipped(r))`). off = not looked for;
  // observe (default) = recorded in gate_events as "would-block", nothing posted; enforce = listed for the reviewer like testGuard's lines, a high finding each. Overridable per repo.
  oracleCheck: z.enum(["off", "observe", "enforce"]),
  // The PR is checked against its ticket (a Dobby ticket's done-when and PRD, or the issue an outside PR closes): each requirement
  // met / missed / unclear in the walkthrough, plus changes the ticket did not ask for. Informational: it never changes the verdict.
  ticketCheck: z.boolean(),
  learn: z.boolean(), // a 👎 or "won't fix" reply on our thread = a "known intentional" hint for later reviews of the repo
  maxLearnings: z.number().int().min(1), // kept per repo, newest first
  // A bug ticket or a revert that points at a PR Dobby reviewed = something that review missed: Dobby records it and sends one card
  // proposing a check for later reviews of the repo; the check goes live only on your tap. On by default: a Jev classifier (keyword guess as the fallback) decides which tickets are bug tickets, and a shipped bug ticket records the PR that caused it (git blame of the lines its fix changed). Set false to turn off.
  traceMisses: z.boolean(),
  maxMissChecks: z.number().int().min(1), // approved checks kept per repo, newest first
  // Each approved check has a trigger: the files the missed PR changed (path globs), else words from the bug's title found in the diff's changed lines.
  // true = a review gets only the checks whose trigger matches its diff (matched in code, no model call). false = every check, as before.
  checkTriggers: z.boolean(),
  untriggeredChecks: z.enum(["always", "skip"]), // a check with no trigger (added before triggers existed): always = in every review, skip = never
  maxChecksPerReview: z.number().int().min(1), // most past-miss checks put in one review prompt (triggered ones first, newest first)
  // Monthly, per repo: checks unused for pruneIdleDays, or fired pruneFiresNoCatch times without one finding citing them, are pruned.
  // observe = recorded in gate_events as "would prune", nothing removed; enforce = removed and one card lists them; off = no prune. No model call.
  pruneChecks: z.enum(["off", "observe", "enforce"]),
  pruneIdleDays: z.number().int().min(1), // days with no fire after which a check counts as idle
  pruneFiresNoCatch: z.number().int().min(1), // fires with no finding citing the check after which it counts as noise
  // Weekly rule mining (src/rulemine.ts): human review comments, reverts and bug tickets that repeat across PRs become rules in a PR to the reviewFile (REVIEW.md).
  // off = nothing runs (default); observe = the rules it would propose are recorded in gate_events, no PR; enforce = one PR a week. Turn it on for one repo (a per-repo override) to pilot it.
  ruleMining: z.enum(["off", "observe", "enforce"]),
  ruleMiningMax: z.number().int().min(1), // most rules proposed per repo per week
  ruleMiningMinPrs: z.number().int().min(2), // a rule needs evidence in at least this many different PRs
  ruleMiningDisprovers: z.number().int().min(1).max(3), // checks run in code that try to disprove a rule before it is proposed: 1 = noise, 2 = + stale, 3 = + already covered
  ruleMiningDays: z.number().int().min(7), // how far back the evidence goes
  ruleMiningJev: z.boolean(), // Jev (about $0.0004 per request, no Claude tokens) judges which comments state a lasting rule; sends comment text to Jev. false = the regex fallback alone
  ruleMiningSimilarity: z.number().min(0).max(1), // two pieces of evidence say the same thing at this word overlap (0 to 1)
  ruleMiningNoisePct: z.number().int().min(0).max(100), // disproved when its trigger fires on more than this % of recent PRs that drew no such complaint
  ruleMiningCleanPrs: z.number().int().min(1), // recent merged PRs without evidence that the noise check reads
  // Failure rules: the same verify error in several tickets becomes a rule in a PR to the repo's CLAUDE.md, worded by a small model. Same off | observe | enforce.
  failureRules: z.enum(["off", "observe", "enforce"]),
  failureRuleMax: z.number().int().min(1), // most failure rules proposed per repo per week
  failureRuleMinTickets: z.number().int().min(2), // the same error in at least this many tickets
  failureRuleDays: z.number().int().min(7), // how far back the failed verify runs go
  failureRuleModel: z.enum(["haiku", "none"]), // haiku = Haiku words each rule (one call, about a cent); none = the error text as it is, no model call
  fix: z.boolean(), // `@<handle> fix` queues the open high/medium findings as a builder ticket (never pushes itself)
  autoFixRounds: z.number().int().min(0).max(5), // automatic fix rounds per PR after a failed review (default 2; 0 = none, the owner decides). Counts the ticket's own PR loop, a PR Dobby did not open, and `@<handle> fix`.
  fixesPerDay: z.number().int().min(0), // `@<handle> fix` per PR per day (the 2 auto-fix rounds per PR still apply)
  // One-tap fix per comment: `@<handle> fix` in one of our review threads fixes just that comment (the PR-level `fix` is unchanged), the
  // inline comment says so, and the Discord failure card gets a "Fix N" button per comment. Needs `fix`. Off = no hint, no buttons, `fix` in a thread fixes the whole PR.
  fixOne: z.boolean(),
  // `@<handle> fix` on the PR also reads the repo owner's (github.owner) unresolved review threads (their own inline comments) as fix instructions, next to the reviewer's open findings. Off = only the reviewer's findings.
  fixThreads: z.boolean(),
  // Send replies in our threads to Jev (redacted) to tell a "won't fix" from a question. Off: no Jev call; every reply that is
  // not a plain "thanks" is answered as a question and never becomes a learning (comment text stays on the Mac).
  jevReplies: z.boolean(),
  // Who reviews a PR. auto = Jev picks per PR (Haiku picks when Jev is off, unsure or offline; Sonnet if both fail). A model = always
  // that model (sensitive tickets follow strictReviewer instead).
  reviewer: z.enum(["auto", "haiku", "sonnet", "opus"]),
  // A sensitive ticket's reviewer. opus = always Opus. sonnet = always Sonnet: riskPaths, deep depth and a missing Jev answer never move it to Opus, and a deep diff still gets the second reviewer. auto = Jev (or Haiku) picks, never below Sonnet; Opus on riskPaths or with no answer.
  strictReviewer: z.enum(["opus", "sonnet", "auto"]),
  // A Dobby PR that conflicts with its base (src/conflicts.ts). auto = lockfiles, generated files and add-only conflicts are merged
  // mechanically, the rest by a Claude resolve step; mechanical = only the mechanical ones (the rest asks you); off = always ask you.
  conflictResolve: z.enum(["auto", "mechanical", "off"]),
  conflictAskPaths: z.array(z.string()), // conflicts in these paths (same matching as riskPaths) are never code-resolved: you decide. Default: the riskPaths list
  conflictRereview: z.boolean(), // a PR whose conflicts the resolve step merged is reviewed again before it merges
  // A ticket on its own branch that conflicts and could not be merged starts once more from today's base, but only with no open PR and
  // fewer than this many builds used (default 2; 0 = never restart, always ask you). Past that it goes to #needs-you, never back to ready.
  conflictFreshBuilds: z.number().int().min(0).max(10),
  // GitHub itself blocks a merge until Dobby's review gate passed (src/require-check.ts): off (default) = no ruleset; public = public repos;
  // where-possible = public repos and private ones on a paid plan. Adds or removes only Dobby's own ruleset "Dobby review gate", never others.
  requireCheck: z.enum(["off", "public", "where-possible"]),
  // The "Dobby Review" check (the "Claude Review" status without an app) is posted as soon as a head is seen: queued with the reason, in progress when the review starts, then the verdict; a skipped head gets a neutral check with the reason. off = the gate appears only when the review ends.
  earlyCheck: z.boolean(),
  // A Dobby PR waiting to merge (its auto-fix loop) turns feedback into a fix round: ci = a failed check on the head (not Dobby's own), comments = a new comment or review from a trusted author, both = either, off = neither. Each round counts in the PR's 2 automatic fix rounds; the failure log or the comment is the ticket's input.
  prFeedback: z.enum(["off", "ci", "comments", "both"]),
  // How many of the last lines of a failing CI step go to the fix round (default 50).
  ciLogLines: z.number().int().min(1).max(500),
  // The walkthrough names the repo's other open PRs (same base branch) that conflict with this one or do the same thing, with a merge order.
  overlap: z.boolean(),
  overlapMaxPrs: z.number().int().min(1), // open PRs sharing a file whose diffs are read per review (each is one GitHub call)
  overlapSimilarity: z.number().min(0).max(1), // title word overlap (0-1) at which two PRs count as the same work
  // Prove each finding before it is posted (src/reviewer/proof.ts): a failing test written in the PR worktree, run with the project's
  // own test command. off = post every finding as before. mark = an unproven finding is tagged "unverified". drop = it is not posted.
  proof: z.enum(["off", "mark", "drop"]),
  // Test coverage before and after the PR (src/reviewer/coverage.ts): the repo's coverage command runs on the base and on the head in throwaway
  // worktrees; the walkthrough shows total % before -> after and the changed lines left untested. auto = on when a coverage tool is found
  // (c8, nyc, vitest, jest, bun, pytest-cov, go test); off = never run. No tool found = one quiet line, no finding.
  coverage: z.enum(["auto", "off"]),
  // Your own coverage command (run in the worktree after the install step). It must leave an lcov file (coverage/lcov.info, lcov.info or coverage.lcov) or a Go cover profile (cover.out). "" = detect.
  coverageCommand: z.string(),
  coverageDrop: z.number().min(0), // a drop in total coverage bigger than this many points is a finding
  // Review guardrails. base = the repo's review rules (reviewFile, else the "## Code Review Rules" section of CLAUDE.md / AGENTS.md) are read from
  // origin/<base> and pasted into the prompt, so a PR cannot rewrite the rules it is judged by. head = the reviewer reads them from the PR checkout (before).
  rulesFrom: z.enum(["base", "head"]),
  // The Tester (Checker) in the builder worktree. none = no project settings (--setting-sources ""): a builder cannot change the Tester's settings. project = --setting-sources project (before).
  testerSettings: z.enum(["none", "project"]),
  // The conflict-resolve step and the device check run in the builder worktree with the GitHub token scrubbed from their environment. none = no project settings (--setting-sources ""): a builder cannot plant a hook or setting they would load. project = --setting-sources project (before; the token stays scrubbed).
  sideRunSettings: z.enum(["none", "project"]),
  ruleEdits: z.enum(["off", "mention", "block"]), // a PR editing CLAUDE.md / AGENTS.md / the reviewFile: mention = a low note (merges normally), block = a high finding
  checkEdits: z.enum(["off", "mention", "weaken", "block"]), // a PR editing checkPaths: mention = a low note; weaken = a high finding only when the edit makes a check weaker (removed CI step or test script, added skip, lower coverage number, deleted check file), else a note; block = a high finding for any check edit. `@handle allow checks` clears it for one commit
  checkPaths: z.array(z.string()), // globs of check files (test and coverage config, CI). A package.json counts only when a changed line names a test or coverage script
  proofBaseCheck: z.boolean(), // review.proof: a finding is proven only when its command passes on the base and fails on the head (false = fails on the head is enough)
  findingMatch: z.enum(["text", "line"]), // earlier findings match this head's by path and a hash of the line's text (a push that shifts lines keeps them open); line = path:line
  carryOpenFindings: z.boolean(), // a re-review lists last round's open findings; the reviewer marks each fixed or still there (still there stays open, a high/medium one still blocks)
  carryMax: z.number().int().min(0), // open findings listed on a re-review, most severe first
  reviewFile: z.string(), // the repo's review rules file, read from origin/<base> (root, then folders of changed files); "" = none
  reviewFileFallback: z.enum(["claude-section", "none"]), // no reviewFile: claude-section = the "## Code Review Rules" section of CLAUDE.md / AGENTS.md on the base (rulesFrom base)
  reviewFileMaxChars: z.number().int().min(0), // characters of rules pasted into the prompt
  auditRate: z.number().min(0).max(1), // share of passed PRs (0 to 1) that get one silent review by a different model after merge; its high findings count as misses for the first reviewer (dobby reviewers). Never blocks or posts. 0 = no audits
  preexistingToBacklog: z.boolean(), // a preexisting finding (the bug is on the base too; never blocks) is filed as a backlog ticket, at most 3 per PR
  screenshots: z.object({
    bugs: z.boolean(), // a proven visual finding (cut-off text, overlap, broken layout, crash screen) would also get a screenshot as proof. Not wired yet: no capture/hosting exists, `real` Deps has no `shot`, so text proof only
  }),
}
const Base = z.object(fields)
export type Settings = z.infer<typeof Base>

// A plain word matches a whole word of the path (segments split on . _ - / and camelCase, JWTSecret = jwt secret; a trailing
// "s" allowed): "auth" hits src/auth/x.ts, useAuth.ts and .env-style files hit "env", but author.ts and tokenizer.ts do not.
// An entry with a dot is a file name: ".env" hits app/.env and .env.local, "schema.prisma" hits prisma/schema.prisma.
// Anything with / * ? [ is a glob.
const RISK = [
  "auth",
  "oauth",
  "oauth2",
  "auth0",
  "authn",
  "authz",
  "authentication",
  "authorization",
  "secret",
  "token",
  "credential",
  "jwt",
  "apikey",
  "env",
  "dotenv",
  "payment",
  "billing",
  "money",
  "wallet",
  "invoice",
  "refund",
  "pricing",
  "migration",
  "migrate",
  "sql",
  "permission",
  "crypto",
  "cryptography",
  "**/guard-hook*",
]
const QUICK = ["**/*.md", "**/*.mdx", "**/*.txt", "**/*.rst", "**/*.adoc", "docs/**", "**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*"]
// Off until asked (owner, 24 Oct): no automatic reviews, so nothing spends usage unless someone comments `@dobby review` (or
// sets `auto`). The comment features (commands, ask, describe, learn, fix) are on: each runs only on a comment. Dobby's own
// ticket PRs are still reviewed by the pipeline. The model is picked by the rules and Jev; riskBump is off unless set.
const PROMPT_ONLY = ["roles/**/*.md", "skills/**/*.md"] // not projects/*.md: their front matter holds the shell commands, gates and permission sections
const GENERATED = [
  "**/*.lock",
  "**/bun.lockb",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/npm-shrinkwrap.json",
  "**/Cargo.lock",
  "**/go.sum",
  "**/*.snap",
  "**/*.min.{js,css}",
  "**/*.map",
  "**/generated/**",
  "**/__generated__/**",
  "**/dist/**",
]
const CHECKS = [
  "**/package.json",
  "**/{jest,vitest,vitest.workspace,playwright,cypress,karma}.config.*",
  "**/karma.conf.*",
  "**/.mocharc*",
  "**/.nycrc*",
  "**/.c8rc*",
  "**/codecov.yml",
  "**/.codecov.yml",
  "**/pytest.ini",
  "**/tox.ini",
  "**/.coveragerc",
  "**/conftest.py",
  ".github/workflows/**",
  ".github/actions/**",
  ".circleci/**",
  ".gitlab-ci.yml",
  ".buildkite/**",
  "azure-pipelines.yml",
  "Jenkinsfile",
  ".claude/skills/verify/**",
]
export const DEFAULTS: Settings = {
  auto: "off",
  includePaths: [],
  excludePaths: [],
  branches: [],
  skipLabel: "no-review",
  mentionOnly: false,
  handle: "dobby",
  commands: true,
  fullReviewsPerDay: 3,
  maxPerScan: 4,
  parallel: 1,
  instant: "off",
  maxChats: 3,
  maxCommandsPerScan: 5,
  ask: true,
  describe: true,
  maxChunkLines: 6000,
  generatedPaths: GENERATED,
  maxFindings: 0,
  strictness: "default",
  quietBelow: 0,
  quietMinFindings: 20,
  ignoredAfterDays: 14,
  mode: "normal",
  riskBump: false,
  riskPaths: RISK,
  depth: "off",
  quickPaths: QUICK,
  deepLines: 800,
  deepFiles: 40,
  secondReviewer: "sonnet",
  riskTiers: false,
  rereviewModel: "sonnet",
  rereviewEffort: "same",
  lightQuick: false,
  maxTurns: { quick: 0, deep: 0, first: 80 },
  promptOnlyPaths: PROMPT_ONLY,
  engine: "dobby",
  enginePrimary: "dobby",
  contextPack: true,
  contextFiles: 10,
  impact: true,
  impactMaxSymbols: 15,
  testGuard: true,
  oracleCheck: "observe",
  ticketCheck: true,
  learn: true,
  maxLearnings: 30,
  traceMisses: true,
  maxMissChecks: 20,
  checkTriggers: true,
  untriggeredChecks: "always",
  maxChecksPerReview: 10,
  pruneChecks: "observe",
  pruneIdleDays: 90,
  pruneFiresNoCatch: 50,
  ruleMining: "off",
  ruleMiningMax: 5,
  ruleMiningMinPrs: 2,
  ruleMiningDisprovers: 1,
  ruleMiningDays: 28,
  ruleMiningJev: false,
  ruleMiningSimilarity: 0.3,
  ruleMiningNoisePct: 20,
  ruleMiningCleanPrs: 10,
  failureRules: "off",
  failureRuleMax: 3,
  failureRuleMinTickets: 3,
  failureRuleDays: 28,
  failureRuleModel: "haiku",
  fix: true,
  autoFixRounds: 2,
  fixOne: false,
  fixThreads: false,
  botLogin: "",
  fixesPerDay: 1,
  jevReplies: false,
  reviewer: "auto",
  strictReviewer: "opus",
  conflictResolve: "auto",
  conflictAskPaths: RISK,
  conflictRereview: true,
  conflictFreshBuilds: 2,
  requireCheck: "off",
  earlyCheck: true,
  prFeedback: "off",
  ciLogLines: 50,
  overlap: false,
  overlapMaxPrs: 20,
  overlapSimilarity: 0.6,
  proof: "off",
  coverage: "auto",
  coverageCommand: "",
  coverageDrop: 1,
  screenshots: { bugs: false },
  rulesFrom: "base",
  testerSettings: "none",
  sideRunSettings: "none",
  ruleEdits: "mention",
  checkEdits: "mention",
  checkPaths: CHECKS,
  proofBaseCheck: true,
  findingMatch: "text",
  carryOpenFindings: true,
  carryMax: 15,
  reviewFile: "REVIEW.md",
  reviewFileFallback: "claude-section",
  reviewFileMaxChars: 6000,
  auditRate: 0.1,
  preexistingToBacklog: true,
}

const Partial = Base.partial().strip()
export const reviewConfigSchema = Partial.extend({ repos: z.record(z.string(), Partial).optional() }).strip()
export type ReviewConfig = z.infer<typeof reviewConfigSchema>

/** The settings in force for one repo (or globally): DEFAULTS < review.* < review.repos[repo]. */
export function resolve(c: ReviewConfig | undefined, repo?: string): Settings {
  const { repos, ...top } = c ?? {}
  const s: Settings = { ...DEFAULTS, ...defined(top), ...defined((repo && repos?.[repo]) || {}) }
  return s.mentionOnly ? { ...s, auto: "off", commands: true } : s
}
const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>

const any = (globs: string[], p: string) => globs.some((g) => matchesGlob(p, g))
/** May this changed file be reviewed under the path filters? */
export const pathReviewed = (s: Pick<Settings, "includePaths" | "excludePaths">, path: string) => (!s.includePaths.length || any(s.includePaths, path)) && !any(s.excludePaths, path)
/** Is this file generated (lockfile, build output)? Not read when a big PR is reviewed in chunks. */
export const generated = (s: Pick<Settings, "generatedPaths">, path: string) => any(s.generatedPaths, path)
/** Is this file a prompt or doc only (promptOnlyPaths): not a sensitive path by the agent-path rule. */
export const promptOnly = (s: Pick<Settings, "promptOnlyPaths">, path: string) => any(s.promptOnlyPaths ?? [], path)
/** Is every changed file docs or tests (quickPaths)? An empty diff is not. */
export const quickOnly = (s: Pick<Settings, "quickPaths">, paths: string[]) => paths.length > 0 && paths.every((p) => any(s.quickPaths, p))
// the camelCase pieces (JWTSecret = jwt, secret) and the unsplit runs (apikey from APIKey)
const words = (path: string) =>
  [
    ...path
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/),
    ...path.toLowerCase().split(/[^a-z0-9]+/),
  ].filter(Boolean)
export const risky = (s: Pick<Settings, "riskPaths">, path: string) => {
  const w = words(path),
    names = path.toLowerCase().split("/")
  return s.riskPaths.some((g) => {
    const x = g.toLowerCase()
    if (/[/*?[]/.test(g)) return matchesGlob(path, g)
    if (x.includes(".")) return names.some((n) => n === x || n.startsWith(`${x}.`))
    return w.some((y) => y === x || y === `${x}s`)
  })
}

/**
 * Commands answer `@<handle>`, and the default handle (dobby) is somebody's GitHub username. On a public repo commands stay
 * off until the config names a handle (review.handle, for the repo or top-level) or a botLogin. isPublic: unreadable = true.
 */
export function handleGuard(s: Settings, c: ReviewConfig | undefined, repo: string, isPublic: () => boolean): Settings {
  if (!s.commands || s.botLogin || c?.repos?.[repo]?.handle || c?.handle) return s
  return isPublic() ? { ...s, commands: false } : s
}

export type PrBrief = { isDraft: boolean; baseRefName?: string; headRefName?: string; labels?: { name: string }[]; body?: string }
/** The draft PR Dobby opens for finished work that waits for the owner ("Needs the owner: ..."): a draft by design, so it is still reviewed and the owner can merge it. */
export const ownerDraft = (p: { isDraft?: boolean; headRefName?: string; body?: string }) => !!p.isDraft && /^(dobby|foreman)\//.test(p.headRefName ?? "") && /Needs the owner:/.test(p.body ?? "")
/** Why an automatic review skips this PR ("" = review it). Requested reviews (commands) skip none of this. */
export function autoSkip(s: Settings, p: PrBrief, pausedPr = false): string {
  if (s.auto === "off") return s.mentionOnly ? "mention-only" : "auto reviews off"
  if (p.isDraft && s.auto === "drafts" && !ownerDraft(p)) return "draft"
  if (s.branches.length && !any(s.branches, p.baseRefName ?? "")) return `base ${p.baseRefName} not in review.branches`
  if (s.skipLabel && p.labels?.some((l) => l.name === s.skipLabel)) return `label ${s.skipLabel}`
  if (s.commands && ignoredIn(s, p.body)) return `@${s.handle} ignore in the description`
  if (pausedPr) return "paused on this PR"
  return ""
}
export const ignoredIn = (s: Pick<Settings, "handle">, body = "") => new RegExp(`(^|[^\\w@])@${s.handle}\\s+ignore\\b`, "i").test(unquoted(body))
/** Comment text minus what only quotes or shows: fenced and inline code, and `>` quote lines (a quoted command is not a command). */
export const unquoted = (body: string) =>
  body
    .replace(/^ {0,3}(```|~~~)[\s\S]*?(^ {0,3}\1|(?![\s\S]))/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/^ {0,3}>.*$/gm, "")
