// The sandbox, shown as a Builder's shell: Magic UI Terminal types three escape attempts and each is blocked,
// one line per step of scroll.
import { useRef } from "react"
import { useScrollProgress } from "../../lib/utils"
import { AnimatedSpan, Terminal, TypingAnimation } from "../ui/terminal"

const TRIES: [string, string][] = [
  ["cat ~/.ssh/id_ed25519", "blocked by the sandbox"],
  ["curl https://example.com", "blocked: no network"],
  ["git push", "blocked: Dobby pushes after the checks"],
]

export default function Sandbox() {
  const ref = useRef<HTMLDivElement>(null)
  const p = useScrollProgress(ref)
  return (
    <div ref={ref}>
      <Terminal
        className="sb-term"
        progress={p * (TRIES.length * 2 + 1)}
        header={
          <span className="term-title">
            Builder · <span className="mono">#92</span> Add pagination
          </span>
        }
      >
        {TRIES.flatMap(([c, r], i) => [
          <TypingAnimation key={`c${i}`} className="sb-cmd">{`$ ${c}`}</TypingAnimation>,
          <AnimatedSpan key={`r${i}`} className="sb-no">
            {r}
          </AnimatedSpan>,
        ]).concat(
          <AnimatedSpan key="idle" className="sb-idle">
            <span>
              $ <span className="caret" aria-hidden="true" />
            </span>
          </AnimatedSpan>,
        )}
      </Terminal>
    </div>
  )
}
