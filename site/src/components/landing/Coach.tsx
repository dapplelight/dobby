// Coach: one rule a night, and you approve it. As the card scrolls in, the old line is struck through, then the new
// rule writes itself in word by word (the Motion Primitives Text Effect blur-in look, tied to scroll instead of a
// clock). Scroll up and it unwrites.
import { useRef } from "react"
import { span, useScrollProgress } from "../../lib/utils"

const RULE = "+ Test the normal, empty and error cases."
const WORDS = RULE.split(" ")

export default function Coach() {
  const ref = useRef<HTMLDivElement>(null)
  const p = useScrollProgress(ref)
  const shown = span(p, 0.2, 0.95) * WORDS.length
  return (
    <div ref={ref} className="panel learn co" data-ui data-on={p > 0.12} role="group" aria-label="Example: a rule Coach proposes for the Builder">
      <p className="ct-who">
        Coach <span className="dim">· rule for the Builder</span>
      </p>
      <div className="l-row">
        <span className="l-k">Seen</span>
        <p>3 changes sent back in 7 days with no empty or error test.</p>
      </div>
      <div className="l-row">
        <span className="l-k">Change</span>
        <div className="diff mono">
          <span className="del co-del">- Test the normal case.</span>
          <span className="add co-add">
            <span className="sr-only">{RULE}</span>
            <span aria-hidden="true">
              {WORDS.map((w, i) => (
                <span key={i} className="co-w" data-on={i < shown}>
                  {w}{" "}
                </span>
              ))}
            </span>
          </span>
        </div>
      </div>
      <div className="co-acts" aria-hidden="true">
        <span className="co-ok">Approve rule</span>
        <span className="co-no">Decline</span>
      </div>
    </div>
  )
}
