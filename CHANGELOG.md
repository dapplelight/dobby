# Changelog

## 0.1.0-beta.3

Changes since 0.1.0-beta.2 (30 October 2026). Published under the `beta` tag.

### Setup and first run
- `dobby setup --dry-run` (also `dobby init --dry-run`) prints the machine checks, the repos it found and the jobs it would install, and changes nothing.
- `dobby init` stops with no config when the only repo's tests fail on main, no longer queues backlog tickets you did not ask for, and asks before creating chat channels.
- A project you add waits for you to confirm its goal and rules before its first build.
- `dobby doctor`: background jobs after `init --no-jobs` are no longer shown as a failure; on Linux it checks the real sandbox runner (bubblewrap, ripgrep, the gh version).
- A dev checkout never runs a stale `dist/` build.
- Docs fixes from two newcomer tests (README, install order, first hour).

### Safety
- The builder sandbox covers installs and verify steps: two-phase installs with scripts off, an empty user config for npm, yarn and pnpm, a scratch HOME, and a TMPDIR per step.
- No build starts when the disk is nearly full or memory is low.
- Worktrees live outside the home folder.
- Pause per project; a loop breaker asks you once when the same gate blocks twice.

### Reviews
- Reviewer cut out as `@dobby-ai/reviewer`, with a Claude Code plugin.
- Depth by risk, cheaper re-reviews, instant reviews (`review.instant`), `review.mode: quiet`, and a one-tap "Fix it" on each comment.
- Reviews check the PR against its ticket, prove each bug before commenting, flag weakened or deleted tests, learn repo rules from dismissed findings, and warn about conflicts with other open PRs.
- Run your own GitHub App for reviews with `dobby review app`.

### Pipeline
- Builders: merge the base branch before every build, save work in progress, split large tickets, add builders while the tick runs, and run the project's own toolchain.
- Smarter fix tickets: one per failure cause on main, after a re-run.
- Parent tickets merge themselves after their conflict-fix ticket ships.
- Tickets can wait on several tickets (`--after`), and `dobby edit <id>` changes a title or done-when.
- Usage: live plan readings from your account, pacing on the week for plans with no 5-hour window, and API credit for deep reviews only (`api.reviewDepth`).

### Dashboard and chat
- Dashboard rebuilt on a shared design system (Home, ticket page, Queue, Reviews, Spend, Goals, Activity, Team, Settings).
- Telegram as a chat platform; a smaller default set of five chat messages; notifications split into urgent and a digest; a Discord post that times out now says so.
- `dobby trace`: a step-by-step timeline for each ticket.
- Custom roles from one file; Coach replaces Talent Scout.

### What changed by default
- Chat sends five messages by default instead of more; notifications come as urgent ones plus a digest.
- Coach replaces Talent Scout.
- Crash reports and usage stats are off until you say yes.
- Reviews use the new depth-by-risk rules; set `review.mode: quiet` if you want fewer comments.

### Updating from beta.2
1. `npm i -g dobby-ai@beta`
2. `dobby jobs install` so the background jobs use the new copy.
3. `dobby --version` should print `0.1.0-beta.3`, then run `dobby doctor`.

Your tickets, settings and secrets stay where they are. A project you add after updating waits for you to confirm its goal and rules.

### Other
- Ticket sizes, builder caps, models per role and more come from config.
- Docs: manual page for every command, `docs/llms.txt`, and a review chapter.
