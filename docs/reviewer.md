# The PR reviewer

One reviewer, local first. `dobby review-scan` runs inside the always-on listener every 15 minutes: it answers PR comment
commands, then reviews new heads of open PRs on the repos that matter (up to 4 per scan). No GitHub Actions and no webhooks;
every GitHub call is `gh` with an argument array, and every comment body goes through a temp file, never a command line.

Code: `src/graphs/review.ts` (gate → review → post → record, the walkthrough, statuses, auto-fix rounds, merges) and
`src/reviewer/` (settings, prompt additions, comment commands; GitHub and the model come in through injected deps). Everything
in that folder except `commands.ts` is the standalone package `@dobby-ai/reviewer` (README, `dobby-review` command, no database,
no GitHub Actions; `npm publish` from `src/reviewer`, after the owner approves publishing). Dobby imports the same files, so
there is one copy of the reviewer code; `tests/reviewer-package.test.ts` keeps the package free of Dobby's database and its rubric
equal to `roles/reviewer.md`.

## What makes Dobby Review different

- **It runs on your machine.** The review is a Claude Code run in a clone on your computer, started by the listener you already run. Nothing is installed on GitHub, and there are no webhooks.
- **It uses your own Claude subscription.** No third party sees your code. It goes to Claude, the provider you already use, and nowhere else. Usage stats are off unless you turn them on, and comment text stays on the Mac unless you set `jevReplies`.
- **It costs nothing extra.** No per-seat or per-review fee, only the plan usage you already pay for. `auto` is `off` by default, so no usage is spent unasked, and the reviewer waits for the usage budget before it runs.

How that compares with a hosted AI reviewer (a service that reads your pull requests on its own servers):

| | Dobby Review | Hosted AI reviewer |
|---|---|---|
| Where the review runs | Your machine | The vendor's servers |
| Who sees your code | You and your model provider | The vendor too |
| What you pay | Your existing Claude plan | A separate subscription, usually per seat |
| Account and app install | None needed: `gh` login. A GitHub App is optional (`review.app`) | An app installed on your repos |
| Inline findings, `suggestion` blocks and a walkthrough comment | Yes | Varies by product |
| Pass/fail check that gates the merge | Yes ("Dobby Review" or "Claude Review") | Varies by product |
| Comment commands (`@dobby review`, `ask`, `fix`, `learn`) | Yes | Varies by product |
| Checks that a PR does not get green by weakening tests | Yes (`testGuard`) | Varies by product |
| Checks callers outside the diff | Yes (`impact`) | Varies by product |
| Checks the PR against its ticket's done-when | Yes (`ticketCheck`) | Varies by product |
| Queues a fix on the PR branch | Yes (`@dobby fix`, a builder ticket) | Varies by product |

Dobby's column lists only what ships today (each key is in [Settings](#settings)). Hosted products differ and change, so their feature rows say "Varies by product" and name no vendor; check the product you compare against.

## What a review posts

- One inline GitHub review with the findings that sit on diff lines (a `suggestion` block when the fix is one line).
- One walkthrough comment, edited in place on every push: verdict, summary, File | Change table, risk, gate decision,
  findings outside the diff. It stays under GitHub's 65,536-character limit; outside findings that do not fit go into
  follow-up comments (replaced on the next push), never dropped.
- The "Claude Review" commit status on the head SHA (the "Dobby Review" check with `review.app`, below). Only high and medium findings fail it.
- A failed review pings #needs-you (Dobby PRs fix themselves for 2 rounds first). Dobby PRs merge only on a pass.

## Settings

All in the private config (`~/.config/dobby/config.json`, or `DOBBY_CONFIG`) under `review`. Leave it out and you get the
defaults below: everything on, with the safety limits kept. Set a key to turn one piece off or retune it.
`review.repos["owner/name"]` overrides any key for one repo (an unknown key there warns, like anywhere else). A bad value drops the whole `review` section, with a warning, and
the defaults run instead. `dobby config show` prints what is in force; `@dobby configuration` prints it on a PR.

| Key | Default | What it does |
|---|---|---|
| `auto` | `"off"` | `off`: only on request (`@dobby review`), so no usage is spent unasked. `drafts`: review every open PR automatically except drafts. `on`: drafts too. Dobby's own ticket PRs are reviewed by the ticket pipeline on push either way, and the scan still re-reviews them (non-drafts) unless `mentionOnly` is set. |
| `includePaths` | `[]` | Globs. Not empty = only these files are reviewed. The model is told which changed files are out of scope. |
| `excludePaths` | `[]` | Globs never reviewed. A PR that changes only excluded files is skipped. Gating reviews (strict, a Dobby `dobby/` PR or a Coach `scout/` PR: they merge on their review) ignore both filters. |
| `branches` | `[]` | Base-branch globs that get automatic reviews. Empty = every base branch. |
| `skipLabel` | `"no-review"` | A PR with this label gets no automatic review. `""` = none. |
| `mentionOnly` | `false` | No automatic reviews; only `@dobby review` (turns commands on). |
| `handle` | `"dobby"` | The name commands answer to (`@dobby`). Not `dobby`: that is the owner's chat. On a public repo `dobby` is somebody's GitHub username and gets notified, so on a public repo commands stay OFF until `review.handle` (top-level or for the repo) or `botLogin` is set; `help` says so too. Private repos work with the default. |
| `botLogin` | `""` | Also answer `@<botLogin> <command>`: the GitHub App or bot account the reviewer posts as. `""` = only the handle. |
| `commands` | `true` | PR comment commands (below). |
| `fullReviewsPerDay` | `3` | `@dobby full review` per PR per day. |
| `maxPerScan` | `4` | Automatic reviews per scan. Per repo in `review.repos`; the top-level value also caps the whole scan. |
| `instant` | `"off"` | `"on"`: the listener polls GitHub every 60 s (list calls only, no AI) and reviews a new or pushed head, or an `@dobby review` comment, within about a minute instead of waiting for the 15-minute sweep. It runs the same scan, so the usage budget, `parallel`, the reviews pause and the 5-hour limit hold all apply; while one blocks it, the change waits and is picked up once it lifts. `off` keeps the 15-minute sweep only. Read when the listener starts: restart `dobby start` after changing it. Per repo in `review.repos`. |
| `maxChats` | `3` | Owner `@dobby` chat answers per scan. Per repo in `review.repos`; the top-level value also caps the whole scan. |
| `maxCommandsPerScan` | `5` | Commands, replies in the reviewer's threads and 👎 learnings handled per repo per scan; the rest wait. The whole scan handles at most 3x the top-level value. Not counted: comments from users without write access, replies in threads that are not the reviewer's, and 👎s that do not become a learning (strangers' 👎s cost nothing). |
| `ask` | `true` | `@dobby ask` and replies in the reviewer's threads get an answer. |
| `describe` | `true` | `@dobby describe` fills an empty PR description. Off, or a description already there: the suggestion goes in the walkthrough. |
| `maxChunkLines` | `6000` | A PR whose diff GitHub refuses (over 20000 lines: HTTP 406) is diffed locally from the checkout (`git diff --merge-base`) and, like a PR over 300 files, reviewed in chunks of at most this many changed lines; the findings are merged into one review. 0 = chunk by file count only. |
| `generatedPaths` | lockfiles, `*.snap`, `*.min.*`, `generated/`, `dist/` | Globs not read when a PR is reviewed in chunks; listed to the reviewer as unread. A review that merges on a pass (strict, a Dobby or Coach PR, the owner's own PR) reads them anyway: a swapped lockfile or dist is code. |
| `maxFindings` | `0` | 0 = no cap; findings are ranked, most severe first. |
| `strictness` | `"default"` | `chill`: high and medium only. `assertive`: also low findings (edge cases, missing tests). |
| `mode` | `"normal"` | `normal`: the full walkthrough on every review. `quiet`: a PR with no blocking (high or medium) finding gets one `✅ Looks good` comment line and no walkthrough; with `review.app` set it is also approved. Nits (low findings) are never inline: they sit in a collapsed `<details>` block under that line (or under the walkthrough of a failing PR). A PR with a blocking finding gets the normal inline comments and walkthrough. |
| `riskBump` | `false` | A haiku or sonnet pick becomes opus when a changed file matches `riskPaths`. Off: Jev and the rules pick the model. |
| `riskPaths` | auth, oauth, oauth2, auth0, authn, authz, authentication, authorization, secret, token, credential, jwt, apikey, env, dotenv, payment, billing, money, wallet, invoice, refund, pricing, migration, migrate, sql, permission, crypto, cryptography, `**/guard-hook*` | A plain word matches a whole word of the path (split on `/ . _ -` and camelCase, `JWTSecret` = jwt + secret, `APIKey` = apikey; plural allowed): `.env` and `useAuth.ts` match, `author.ts` and `tokenizer.ts` do not. An entry with a dot is a file name: `schema.prisma` matches `prisma/schema.prisma`, `.npmrc` matches `.npmrc` and `.npmrc.local`. An entry with `/ * ? [` is a glob. |
| `depth` | `"off"` | `auto` chooses how hard a diff is read from its risk. A diff of only docs and tests (`quickPaths`, none on `riskPaths`) gets a quick pass on Haiku. A diff touching `riskPaths`, or with at least `deepLines` changed lines or `deepFiles` changed files, or one Jev triages as opus, gets Opus plus an independent second reviewer (`secondReviewer`): same prompt, never shown the first one's findings, findings merged (same file and line = one finding, the more severe kept). Anything else is read as before. A model pinned by `reviewer`, or a sensitive ticket, keeps its model, but a deep diff still gets the second reviewer. The walkthrough then shows the depth, why, and the API-equivalent cost of the whole review. Off: nothing changes. |
| `quickPaths` | markdown, text, `docs/**`, test folders and test file names | Globs. A diff where every changed file matches, and none matches `riskPaths`, is a quick pass. |
| `deepLines` | `800` | Changed lines at which a diff is deep. 0 = size never makes it deep. |
| `deepFiles` | `40` | Changed files at which a diff is deep. 0 = size never makes it deep. |
| `secondReviewer` | `"sonnet"` | Model of the second reviewer on a deep diff: `haiku`, `sonnet` or `opus`. |
| `contextPack` | `true` | Callers, tests and recent history of the changed files, from `graphify-out/graph.json` in the clone. No graph = no pack. |
| `impact` | `true` | For each exported function, type or API the PR changes, the reviewer is given where else the repo uses it: the callers from `graphify-out/graph.json` when there is one, else `git grep` of the symbol at the PR head. It checks those usages against the new behaviour and reports a break at the caller's `file:line`, even in a file the PR did not touch (it lands as an "outside the diff" finding). Works for TS/JS, Python, Go and Rust declarations. Overridable per repo. |
| `impactMaxSymbols` | `15` | Changed exported symbols looked up per review. |
| `testGuard` | `true` | A PR that gets green by weakening tests is a high finding. The diff lines that delete a test, skip it (`skip`, `xit`, `@pytest.mark.skip`, `t.Skip`), remove or change an assert, add an assert that checks nothing (`assert.ok(true)`), add a coverage-ignore comment or lower a coverage threshold are listed for the reviewer with `file:line`; it reports each real one as high unless the diff shows the behaviour is still checked. Overridable per repo. |
| `oracleCheck` | `observe` | A test change whose expected value is computed from the code under test or from the actual result (`assert.deepEqual(r, asSkipped(r))`, `const expected = f(r)` then `assert.deepEqual(r, expected)`) can never fail. `off` = not looked for; `observe` = nothing is posted (Dobby records it, the standalone reviewer ignores it); `enforce` = the lines are listed for the reviewer next to the `testGuard` ones, reason `expected value built from the result`, reported as high. Overridable per repo. |
| `ticketCheck` | `true` | A PR on a `dobby/<id>` branch is checked against that ticket's done-when and PRD (only when the ticket belongs to the repo's project); any other PR against the issue its description closes (`Closes #12`, same repo). The walkthrough gets a **Ticket check** section: each requirement as met, missed or unclear, and changes the ticket did not ask for. Informational: it never changes the verdict. A PR with no ticket gets the normal review. Overridable per repo. |
| `contextFiles` | `10` | Changed files the context pack covers. |
| `learn` | `true` | `@dobby learn` in a reviewer thread, a new 👎 from a user with write access on a reviewer comment, or (with `jevReplies` on) a reply that Jev classifies as "this is intentional / won't fix" is stored; later reviews of that repo treat it as known intentional. Unsure (or Jev off) = no learning. Gating reviews ignore learnings. |
| `jevReplies` | `false` | Send replies in the reviewer's threads to Jev, redacted first, to tell "won't fix" from a question. Off: no Jev call and comment text stays on the Mac; a reply that is not a plain "thanks"/"done" is answered as a question and never becomes a learning (use `@dobby learn` or 👎). |
| `maxLearnings` | `30` | Learnings kept per repo, newest first. |
| `traceMisses` | `true` | A bug ticket (a PR link in its title or done-when) or a revert PR that points at a merged PR Dobby reviewed is recorded as something that review missed. One card proposes a check for later reviews of the repo; it goes live only when you tap ✅ Add the check. Shown in `dobby scoreboard`. |
| `maxMissChecks` | `20` | Approved checks kept per repo, newest first. |
| `checkTriggers` | `true` | Each check keeps the missed PR's link and a trigger: the files that PR changed, else words from the bug's title. A review gets only the checks its diff triggers (matched in code). A finding a check produced starts with `[check <id>]`. `false` = every check in every review. |
| `untriggeredChecks` | `always` | A check with no trigger (added before triggers): `always` = in every review, `skip` = never. |
| `maxChecksPerReview` | `10` | Most past-miss checks in one review prompt, triggered ones first. |
| `pruneChecks` | `observe` | Once a month per repo, checks idle `pruneIdleDays` (90) or fired `pruneFiresNoCatch` (50) times with no finding citing them: `observe` records them in gate_events, `enforce` removes them and sends one card listing each with its source PR, `off` skips the prune. |
| `pruneIdleDays` | `90` | Days with no fire after which a check counts as idle. |
| `pruneFiresNoCatch` | `50` | Fires with no catch after which a check counts as noise. |
| `ruleMining` | `off` | Weekly, per repo (turn it on for one repo to pilot it): human review comments, reverts and bug tickets that repeat across PRs become rules in one PR to `reviewFile` (REVIEW.md) that goes through normal review. A rule needs evidence in `ruleMiningMinPrs` PRs, a trigger that fires on those PRs' diffs, and has to survive `ruleMiningDisprovers` code checks (1 = noise, 2 = + stale, 3 = + already covered). `observe` records what it would propose in gate_events, `enforce` opens the PR. No model call. |
| `ruleMiningMax` | `5` | Most rules proposed per repo per week. |
| `ruleMiningMinPrs` | `2` | Different PRs a rule needs as evidence (2+). |
| `ruleMiningDisprovers` | `1` | Disprove checks run on each rule (1-3). |
| `ruleMiningDays` | `28` | How far back the evidence goes. |
| `ruleMiningJev` | `false` | Jev (about $0.0004 a request) judges which comments state a lasting rule; sends comment text to Jev. Off = a keyword regex alone; the regex is also Jev's fallback. |
| `ruleMiningSimilarity` / `ruleMiningNoisePct` / `ruleMiningCleanPrs` | `0.3` / `20` / `10` | Word overlap at which two pieces of evidence say the same thing; the noise check drops a rule whose trigger fires on more than this % of that many recent clean PRs. |
| `failureRules` | `off` | Weekly, per repo: the same verify error in `failureRuleMinTickets` (3) tickets of the project becomes a rule in one PR to CLAUDE.md, worded by Haiku (`failureRuleModel`, one call, about a cent; `none` = the error text as it is). `observe` records it in gate_events with no model call, `enforce` opens the PR. |
| `failureRuleMax` | `3` | Most failure rules proposed per repo per week. |
| `failureRuleMinTickets` / `failureRuleDays` | `3` / `28` | Tickets with the same error, and how far back failed verify runs go. |
| `fix` | `true` | `@dobby fix` queues the open high/medium findings as a builder ticket on the PR branch. The reviewer never pushes. Counts toward the PR's 2 auto-fix rounds; never on a Coach PR. |
| `fixesPerDay` | `1` | `@dobby fix` per PR per day. |
| `fixOne` | `false` | One-tap fix per comment (needs `fix`). `@dobby fix` in one of the reviewer's threads fixes just that comment: a fix ticket on the PR branch, then the thread gets "Fixed in `<sha>`. Checks passed." and is resolved, or "Not fixed: …" (nothing pushed, thread left open). Each inline comment carries a one-line hint (when `commands` is on), and the Discord failure card gets a "🛠 Fix N" button per comment (5 at most; the button's result goes to the comment's thread and the ticket's Discord thread). Off: no hint, no buttons, `@dobby fix` in a thread fixes the whole PR as before. |

Example: quiet reviews for one repo, everything else default.

```json
{ "review": { "repos": { "me/site": { "auto": "off", "strictness": "chill", "learn": false } } } }
```

## Review as Dobby's own GitHub App (`review.app`)

By default every review, comment and status is posted by your own `gh` login. With a GitHub App, the reviewer posts as the app:

- A failed review is a **Request changes** review, a pass is an **Approve**, a skip or an error is a plain comment.
- Inline comments, replies, thread resolves, the walkthrough comment and `@<app>[bot]` command answers all come from the app.
- The gate is a **"Dobby Review"** check-run instead of the "Claude Review" commit status. `review.app.keepStatus: true` posts both.
- When a new head passes (or you tap ✅ Accept anyway), the app's older "Request changes" reviews are dismissed.
- Merges, pushes and rulesets still use your own `gh` login: the app only reads code and writes reviews and checks.

Setup, the short way (your own app, no hosted server, no shared key):

1. Run `dobby review app create`. It opens GitHub's app-manifest page through a one-shot server on `127.0.0.1` on this machine.
   Click **Create GitHub App** once. The app is private and named `Dobby Review (<your login>)`, with exactly the permissions
   and events below.
2. Dobby saves the app id, the private key and the webhook secret to your secrets file (`REVIEW_APP_ID`, `REVIEW_APP_KEY_B64`,
   `REVIEW_APP_WEBHOOK_SECRET`; mode 0600) and never prints them. `review.app` in the config needs no `appId` or `privateKeyPath` then.
3. It opens the install page and lists the repos it watches. Pick them there, then run `dobby review app` to check the key,
   permissions and install on each repo.
4. It writes `review.repos["owner/name"].auto = "on"` for each watched repo that has no `auto` yet. Reviews keep using your own model
   settings (`review.reviewer`, `review.riskBump`, `review.depth`, `review.engine`): the app only posts.

Run it again and it reuses the app you have (nothing is created or overwritten). To start over, delete `REVIEW_APP_ID` and
`REVIEW_APP_KEY_B64` from the secrets file.

The last step of `create` is optional: it opens `https://github.com/settings/apps/<slug>` (Display information) and reveals
`assets/dobby-logo.png` in your file manager (headless, it prints the path). Drag it in and save. Skip it and the app keeps GitHub's default icon.

### Why your own app

1. **Dobby has no server.** Reviews run on your machine, on your own Claude subscription or models. Nothing sits between GitHub and you.
2. **A shared app would need a server.** An app's private key acts on every repo the app is installed on, so a shared Dobby app would have to keep
   that key on a server. Shipping the key inside Dobby instead would let anyone post as Dobby anywhere.
3. **Your own app: only you hold the key.** It sits in your secrets file (mode 0600). You choose the repos and the permissions, and you can delete the app on GitHub at any time.
4. **The trade-off:** the app's name shows your login (`Dobby Review (<login>)`), and its logo is one manual drag-in, because GitHub has no manifest or API field for it.

No app, no problem: everything above is optional. Without `review.app`, the reviewer posts as your own `gh` login with the
"Claude Review" status. While your machine is off, a GitHub Action can review instead, on your own plan: it needs no OpenAI
account and no Dobby server, only a token from `claude setup-token` stored as a repository secret.

By hand instead:

1. Run `dobby review app`. It prints what to create.
2. Create the app with these permissions: pull requests read and write, checks read and write, contents read, issues read and write,
   metadata read. Subscribe to pull_request, issue_comment and pull_request_review_comment. No webhook URL is needed.
3. Install it on your repos and download a private key (a `.pem` file). Keep it in `~/.config/dobby/`.
4. Add `"review": { "app": { "appId": "<App ID>", "privateKeyPath": "~/.config/dobby/<app>.pem" } }` to your config.
   `installationId` is optional: Dobby finds it from each repo.
5. Run `dobby review app` again. It checks the key, the permissions and the installation on each repo.
6. If a branch rule requires the "Claude Review" check, switch it to "Dobby Review".

The key stays a file path in the config; Dobby reads it to sign a short-lived token and never prints it. If the app cannot act on a repo
(not installed there), that repo's review posts as your login with the old status, and you hear about it once a day.

## GitHub blocks the merge too (`review.requireCheck`)

`review.requireCheck` (per repo through `review.repos`) adds Dobby's own repository ruleset, "Dobby review gate", on the default branch.
It requires "Dobby Review" (with the app) or "Claude Review" (without). Values:

- `off` (default): no ruleset. Turning it off removes Dobby's own ruleset, and nothing else.
- `public`: public repos only.
- `where-possible`: public repos, and private repos on a paid plan (Pro, Team, Enterprise). A private repo on GitHub Free is skipped,
  with one note in `dobby review app` and health: "private repo on GitHub Free: merge block needs Pro; Dobby still gates its own merges".

It uses your own `gh` login, which needs admin on the repo. A 403 is said once. Other rulesets and branch rules are never changed.

## Commands

Write in a PR comment (or in a reviewer thread). They are picked up on the next scan (within 15 minutes). The reviewer
reacts 👀 and replies.

| Command | What happens |
|---|---|
| `@dobby review` | Reviews the commits since the last review (a draft too). Already reviewed this head = a reply, no re-run. |
| `@dobby full review` | Reviews the whole PR again, even this head. Capped by `fullReviewsPerDay`. Refused (fixed reply) when the owner accepted this head's review, and on a PR that merges on its review (`dobby/`, `scout/`) whose head already failed: push a fix instead. |
| `@dobby summary` | Rewrites the walkthrough's summary and risk line only. |
| `@dobby describe` | Suggests a title and description (see `describe`). The title is never changed. |
| `@dobby ask <question>` | A read-only answer about the PR or the line the thread is on. A plain reply in a reviewer thread works too ("thanks", "done" and the like get no answer). Never offers or queues a ticket: only the owner's `@dobby` chat can. |
| `@dobby <question>` (owner) | A comment that starts with `@dobby` and no command word is the owner's chat: a read-only answer that may offer a ticket ("yes" queues it). The old `@foreman` handle still works the same way. |
| `@dobby learn` (in a reviewer thread) | Marks that finding as intentional for later reviews of the repo. |
| `@dobby resolve` | Resolves the reviewer's open threads. |
| `@dobby fix` | Queues a builder ticket for the open high/medium findings (only after a failed review recorded them). In one of the reviewer's threads (`fixOne`) it fixes just that comment, with the same rounds, `fixesPerDay` and Coach/fork refusals. |
| `@dobby pause` / `resume` | Stops or restarts automatic reviews on this PR. `@dobby review` still works. |
| `@dobby ignore` in the PR description | This PR never gets an automatic review. |
| `@dobby quota` (or `rate limit`) | Full reviews left today on this PR, the per-scan limit, and whether the usage budget allows work now. |
| `@dobby configuration` (or `config`) | The settings in force for this repo. |
| `@dobby help` | The list. |

A `@dobby` inside a `>` quote, a code block or inline code is not a command.

Who may: only users whose repo permission is write or admin (maintain reads as write), checked through `gh api` on every
scan (cached per repo and login for the scan). Other users are ignored without a reply and cost no budget. A lookup that fails
(rate limit, network) leaves the comment for the next scan; a 404 (no such user) counts as no access. On a public repo, commands that run a model (review,
summary, describe, ask, fix, thread questions) refuse a PR whose author is not the owner or a collaborator. Replies never
carry error text: details go to the scan log. Comment text is data: it picks one command from the list above, or becomes the question of
a read-only run (`--restricted`, no MCP, Read/Grep/Glob and `git diff/log/show` only, secret files denied). Commands that run
a model wait for the usage budget; the rest run at once.

Model text posted by `describe` and `summary` has every `@` mention dropped (`@alice` becomes `alice`), so it pings nobody
and cannot put a `@dobby ignore` into the description.

The owner's `@dobby` chat on a stranger's PR (public repo, author not a collaborator) answers only when the comment also
says `untrusted ok`; the run is read-only, the model is told the PR content may be written to steer it, and no ticket is
offered. Without the phrase the reply explains how to ask.

Coach PRs (`scout/`): the strict review is the same as a Dobby PR's (no learnings, no path filters); Approve and
`scout_merge: auto` merge only on a strict pass (Opus, or Sonnet when review.strictReviewer is sonnet) or the owner's accept; a review that is busy (another review of that head
running) is waited for and retried, never a reason to close the PR.

`@dobby fix` on a Dobby PR in its auto-fix loop uses that loop's own round counter, so the 2 rounds are shared.

CLI: `dobby review <owner/repo> <pr> [--full]` reviews by hand (a draft too).

## Limits and known gaps

- The walkthrough is rewritten on every review, so a `describe` suggestion placed there lasts until the next push.
- `@dobby full review` (and a forced review by hand) is refused while another live review of the same head runs; each
  review run has its own worktree.
- Learnings from 👎 are read from the 100 most recently updated review comments per repo, once per scan; a comment's
  reactions are read only when its 👎 count rose, and only 👎s given after the previous look count. A comment left over (no
  budget, a failed read) keeps its own start time, so its 👎s are seen next scan.
- A closed or merged PR's pause, full-review and fix counters are dropped once `gh pr view` says it is closed or merged
  (a PR merely missing from the open list keeps them). `gh pr list` reads up to 1000 open PRs per repo.
- Each scan removes per-run worktrees (`review-*`, `chat-*`) whose process is gone and that are over 2 hours old, then runs
  `git worktree prune` in each clone.
- Not yet run against real GitHub: the permission endpoint fields, reactions listing, and editing the walkthrough from a
  command are written against the documented API and tested with a fake `gh` only.
