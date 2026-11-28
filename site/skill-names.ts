// Plain names for the shipped skills (and a plain line for six featured ones). Read by the landing page and by scripts/gen-docs.ts, so the two never drift.
export const SKILL_NAMES: Record<string, [string, string?]> = {
  "create-prd": ["Write a PRD", "A short spec with goals and scope."],
  "test-driven-development": ["Test first", "Failing test, then the code."],
  "find-bugs": ["Find bugs", "Bugs and security holes in the change."],
  "diagnosing-bugs": ["Root-cause hard bugs", "The cause, not the symptom."],
  "verification-before-completion": ["Prove it's done", "Checks run before it says it works."],
  "graphify": ["Map the codebase", "A graph of the repo before any edit."],
  "sprint-plan": ["Sprint plan"],
  "pre-mortem": ["Pre-mortem"],
  "interview-me": ["Interview me"],
  "outcome-roadmap": ["Outcome roadmap"], "prioritization-frameworks": ["Pick what's next"], "product-brainstorming": ["Brainstorm"],
  "customer-journey-map": ["Customer journey"], "competitor-profiling": ["Competitor profile"], "sentiment-analysis": ["Review sentiment"],
  "retro": ["Retro"], "release-notes": ["Release notes"], "react-native-best-practices": ["React Native habits"],
  "harness-engineering": ["Agent harness"], "writing-for-agents": ["Writing for agents"], "security-review": ["Security review"],
  "evaluation": ["Evals"], "heuristic-evaluation": ["UX heuristics"], "android-aso": ["Store listing"], "review-management": ["Reply to reviews"],
}
