// Hero: a still frame of one ticket at its end. The command you typed, the last few lines from the team, and the
// ticket card with every stage done and the pull request waiting for you. "How it works" plays the whole story;
// the hero only shows where it ends. Magic UI Terminal on the left, the ticket card on the right.
import { AnimatedSpan, Terminal, TypingAnimation } from "../ui/terminal"
import { cn } from "../../lib/utils"

const CMD = `dobby add shop "Add CSV export to reports" "owners can download orders as CSV"`
type Line = { who: string; what: string; tone?: "warn" | "ok" | "dim" }
const LINES: Line[] = [
  { who: "Dobby", what: "#95 added to shop" },
  { who: "Team", what: "planned, built, tested: 18 tests pass", tone: "dim" },
  { who: "Code Reviewer", what: "1 finding: big exports time out. Back to the Builder", tone: "warn" },
  { who: "Builder", what: "fix: stream the file, 19 tests pass" },
  { who: "Code Reviewer", what: "passed" },
  { who: "Dobby", what: "pull request #95 waits for you", tone: "ok" },
]
const STAGES = ["Ticket", "Plan", "Build", "Test", "Review", "Pull request"]

/** The Dobby mark itself (same geometry as Mark.astro and the favicon): the ticket is done. */
const MARK_D =
  "M142.3 158.2 L135.2 162.8 L127.6 166.5 L119.5 169.3 L111.3 171.1 L102.8 171.9 L94.4 171.8 L86 170.6 L77.8 168.5 L69.9 165.4 L62.4 161.4 L55.4 156.5 L49.1 150.9 L43.5 144.6 L38.6 137.6 L34.6 130.1 L31.5 122.2 L29.4 114 L28.2 105.6 L28.1 97.2 L28.9 88.7 L30.7 80.5 L33.5 72.4 L37.2 64.8 L41.8 57.7 L47.1 51.1 L53.2 45.3 L60 40.1 L67.3 35.8 L75.1 32.5 L83.2 30 L91.5 28.5 L100 28 L108.5 28.5 L116.8 30 L124.9 32.5 L132.7 35.8 L140 40.1 L146.8 45.3 L152.9 51.1 L158.2 57.7 L162.8 64.8 L166.5 72.4 L169.3 80.5 L171.1 88.7 L171.9 97.2 L171.8 105.6 L170.6 114 L168.5 122.2 L141.8 113.6 L143.6 108.7 L144.8 103.5 L145.3 98.2 L145.3 92.8 L144.6 87.4 L143.2 82.1 L141.2 76.9 L138.6 72 L135.3 67.3 L131.6 63.1 L127.2 59.2 L122.5 55.9 L117.3 53.1 L111.8 51 L106 49.5 L100 48.7 L93.9 48.6 L87.8 49.2 L81.8 50.5 L75.9 52.6 L70.2 55.4 L64.9 58.9 L59.9 63 L55.5 67.7 L51.6 72.9 L48.3 78.6 L45.7 84.7 L43.9 91.1 L42.8 97.8 L42.4 104.5 L42.9 111.4 L44.2 118.1 L46.3 124.8 L49.2 131.1 L52.8 137.2 L57.2 142.8 L62.3 147.9 L67.9 152.4 L74.1 156.2 L80.7 159.3 L87.7 161.6 L95 163.1 L102.5 163.7 L110 163.4 L117.5 162.2 L124.9 160.1 L132 157.2 L138.8 153.4 Z"
function Ring() {
  return (
    <svg viewBox="0 0 200 200" className="hw-ring" aria-hidden="true">
      <path d={MARK_D} className="hw-ring-mark" />
      <circle cx="150.2" cy="136.4" r="9" className="hw-ring-mark" />
    </svg>
  )
}

export default function Hero() {
  return (
    <figure className="hw" aria-label="Example: one ticket on a made-up project, from a one-line request to a pull request that waits for you">
      <Terminal className="hw-term" header={<span className="term-title">~/projects/shop</span>}>
        <TypingAnimation className="hw-cmd">{`$ ${CMD}`}</TypingAnimation>
        {LINES.map((l, i) => (
          <AnimatedSpan key={i} className={cn("hw-line", l.tone && `is-${l.tone}`)}>
            <span className="hw-who">{l.who}</span>
            <span className="hw-what">{l.what}</span>
          </AnimatedSpan>
        ))}
        <AnimatedSpan className="hw-idle">
          <span>
            $ <span className="caret" aria-hidden="true" />
          </span>
        </AnimatedSpan>
      </Terminal>

      <div className="hw-card" data-ui>
        <div className="hw-card-top">
          <Ring />
          <div>
            <p className="hw-ref">
              <span data-dock>#95</span> · shop
            </p>
            <p className="hw-title">Add CSV export to reports</p>
          </div>
        </div>
        <p className="hw-dw">
          <span>Done when</span> owners can download orders as CSV
        </p>
        <ol className="hw-rail">
          {STAGES.map((s, i) => (
            <li key={s} data-state={i === STAGES.length - 1 ? "now" : "done"}>
              <span className="hw-dot" aria-hidden="true" />
              <span>{s}</span>
              {i === 2 && <span className="hw-tag">fix round 1</span>}
            </li>
          ))}
        </ol>
        <div className="hw-pr">
          <p className="hw-pr-t">Waits for you</p>
          <p className="hw-pr-d">
            <b>+142</b> −18 in 6 files · tests, tester and review passed
          </p>
          <div className="hw-acts" aria-hidden="true">
            <span className="hw-merge">Merge</span>
            <span className="hw-ghost">Decline</span>
          </div>
        </div>
      </div>
    </figure>
  )
}
