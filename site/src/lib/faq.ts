// Questions and answers for the homepage (first four) and /faq/. Each answer is checked against docs/manual in the dobby repo.
export const repoUrl = "https://github.com/dapplelight/dobby"
export const changelogUrl = `${repoUrl}/blob/main/CHANGELOG.md`
export const realPr = "https://github.com/dapplelight/signet/pull/224"

export const FAQ: { q: string; a: string }[] = [
  { q: "Does my code leave my machine?", a: "Your code goes to your model provider through your own Claude Code, the same as when you use Claude Code yourself. Dobby has no servers that see it. Crash reports and usage stats are off until you say yes in setup, and they never carry code." },
  { q: "What does it cost?", a: "Dobby is free. It runs on your Claude plan or an API key, so you pay Anthropic as you do now. Usage caps keep it under your limits, and it never starts work when a window is full." },
  { q: "What if it breaks something?", a: "Merges follow your rules, and strict means every merge waits for you. Deploys and data changes always wait for your yes. If you add a health check, Dobby watches each deploy and opens a revert PR when it fails." },
  { q: "How is it different from Claude Code?", a: "Dobby runs Claude Code for you as separate roles: a Builder, a Tester, a Code Reviewer and more. It adds a ticket queue, a sandbox, review of every PR and your merge rules." },
  { q: "Which models and providers does it use?", a: "Claude Code only, on a Pro or Max plan or an API key. Codex, Gemini and local models are an early preview that is off by default. Amazon Bedrock and Google Vertex AI are not supported." },
  { q: "Does it work on Windows?", a: "Through WSL2 with systemd on. Native Windows is not supported, because it has no sandbox. macOS and Linux work directly." },
  { q: "Does it need GitHub?", a: "Yes. Your repos must be on github.com, and the GitHub CLI must be signed in. GitLab, Bitbucket and GitHub Enterprise are not supported." },
  { q: "How do I stop it?", a: "Run dobby pause to stop new work. Builds that are running finish their current step. You can also pause one part, one project or one ticket. To remove Dobby, run dobby uninstall, and add --dry first to see what it would remove." },
  { q: "Is it really free?", a: "Yes. It is MIT licensed, with no account, paid tier or cloud service. You still pay your own AI provider for what Dobby uses." },
  { q: "What does this website collect?", a: "A few anonymous counts: copies of the install command, clicks on a few buttons, whether a visit reaches Get started, and the kind of site you came from. No cookies, no IDs, no IP addresses. Do Not Track turns it off." },
]
