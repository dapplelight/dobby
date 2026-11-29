// The review card next to the PR timeline: finding, proof, coverage (Motion Primitives Sliding Number rolls
// 78.0 to 79.1 as it scrolls in, and back on the way up), callers, tests.
import { useRef } from "react"
import { useScrollProgress } from "../../lib/utils"
import { SlidingNumber } from "../ui/sliding-number"

export default function Evidence() {
  const ref = useRef<HTMLDivElement>(null)
  const after = Math.round(780 + useScrollProgress(ref) * 11) / 10
  return (
    <div ref={ref} className="panel ev-card" data-ui role="group" aria-label="Example review comment on #93">
      <p className="ct-who">
        Code Reviewer <span className="dim">· review of #93</span>
      </p>
      <div className="l-row">
        <span className="l-k">Finding</span>
        <p>
          <b className="warn-t">High</b> A full discount makes the total negative. <span className="mono dim">cart/total.ts:27</span>
        </p>
      </div>
      <div className="l-row">
        <span className="l-k">Proof</span>
        <pre className="diff mono">
          <span>$ npm test -- total.test.ts</span>
          <span className="del">exit 1 · expected 0, got -4.5</span>
        </pre>
      </div>
      <div className="l-row">
        <span className="l-k">Coverage</span>
        <p className="mono cov">
          78.0% → <span className="sr-only">79.1%</span>
          <span className="cov-n" aria-hidden="true">
            <SlidingNumber value={after} decimals={1} />%
          </span>
        </p>
      </div>
      <div className="l-row">
        <span className="l-k">Tests</span>
        <p>None removed or loosened</p>
      </div>
    </div>
  )
}
