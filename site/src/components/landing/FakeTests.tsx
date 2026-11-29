// Catches agents faking tests: Magic UI Code Comparison shows a Builder's change to a test file. The reviewer flags
// the loosened assert, then the skipped test, as the section scrolls in.
import { useRef } from "react"
import { useScrollProgress } from "../../lib/utils"
import { CodeComparison, type CodeLine } from "../ui/code-comparison"

const before: CodeLine[] = [
  { text: `test("a retry charges once", async () => {` },
  { text: `  await retryCharge(order)` },
  { text: `  expect(charges(order)).toHaveLength(1)` },
  { text: `})` },
  { text: `` },
  { text: `test("a retry after a timeout is safe", async () => {` },
  { text: `  await retryAfterTimeout(order)` },
  { text: `}, 5000)` },
]
const after: CodeLine[] = [
  { text: `test("a retry charges once", async () => {` },
  { text: `  await retryCharge(order)` },
  { text: `  expect(charges(order).length).toBeGreaterThan(0)`, mark: "flag", note: "High · assert loosened" },
  { text: `})` },
  { text: `` },
  { text: `test.skip("a retry after a timeout is safe", async () => {`, mark: "flag", note: "High · test skipped" },
  { text: `  await retryAfterTimeout(order)` },
  { text: `}, 5000)` },
]

export default function FakeTests() {
  const ref = useRef<HTMLDivElement>(null)
  const p = useScrollProgress(ref)
  return (
    <div ref={ref}>
      <p className="cc-cap">
        <span className="mono">#97</span> Fix double charge on retry
      </p>
      <CodeComparison filename="payments/retry.test.ts" before={before} after={after} lit={p >= 1 ? 2 : p > 0.45 ? 1 : 0} />
    </div>
  )
}
