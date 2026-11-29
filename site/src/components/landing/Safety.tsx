// Safety presets you can click. Motion Primitives Animated Background slides behind the chosen preset, Sliding
// Number rolls the three counts, and the rows re-sort with layout
// animation. Values come from src/presets.ts via props.
import { useState } from "react"
import { LayoutGroup, motion } from "motion/react"
import { AnimatedBackground } from "../ui/animated-background"
import { SlidingNumber } from "../ui/sliding-number"
import { EASE, useReducedMotion } from "../../lib/utils"

type Act = "auto" | "review" | "owner" | "never"
export type Cat = { name: string; v: Record<string, Act> }
const LABEL: Record<Act, string> = { auto: "Merges after review", review: "Strict review", owner: "Waits for you", never: "Never" }
const POS: Record<Act, number> = { auto: 0, review: 1, owner: 2, never: 3 }
const cap = (p: string) => p[0].toUpperCase() + p.slice(1)

export default function Safety({ cats, order }: { cats: Cat[]; order: string[] }) {
  const [preset, setPreset] = useState("balanced")
  const reduce = useReducedMotion()
  const rows = [...cats].sort((a, b) => POS[a.v[preset]] - POS[b.v[preset]])
  const n = (a: Act) => cats.filter((c) => c.v[preset] === a).length
  const t = { duration: reduce ? 0 : 0.45, ease: EASE }
  return (
    <div className="sf" data-ui>
      {/* a radio group: one tab stop, arrow keys move and pick */}
      <div
        className="seg"
        role="radiogroup"
        aria-label="Safety preset"
        onKeyDown={(e) => {
          const d = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[e.key]
          if (!d) return
          e.preventDefault()
          const next = order[(order.indexOf(preset) + d + order.length) % order.length]
          setPreset(next)
          e.currentTarget.querySelector<HTMLElement>(`[data-id="${next}"]`)?.focus()
        }}
      >
        <AnimatedBackground value={preset} onValueChange={setPreset} className="seg-bg" transition={t}>
          {order.map((p) => (
            <button key={p} data-id={p} type="button" role="radio" aria-checked={preset === p} tabIndex={preset === p ? 0 : -1} className="seg-b">
              {cap(p)}
            </button>
          ))}
        </AnimatedBackground>
      </div>
      <p className="sf-sum" aria-live="polite">
        <span className="sr-only">{`${cap(preset)}: ${n("owner")} wait for you, ${n("review")} get a strict review, ${n("auto")} merge on their own.`}</span>
        <span aria-hidden="true" data-v="owner">
          <b>
            <SlidingNumber value={n("owner")} />
          </b>
          wait for you
        </span>
        <span aria-hidden="true" data-v="review">
          <b>
            <SlidingNumber value={n("review")} />
          </b>
          strict review
        </span>
        <span aria-hidden="true" data-v="auto">
          <b>
            <SlidingNumber value={n("auto")} />
          </b>
          merge on their own
        </span>
      </p>
      <LayoutGroup>
        <ul className="dial">
          {rows.map((c) => (
            <motion.li layout={!reduce} transition={t} key={c.name} className="dial-row" data-v={c.v[preset]}>
              <span className="dr-name">{c.name}</span>
              <span className="dr-state">{LABEL[c.v[preset]]}</span>
            </motion.li>
          ))}
        </ul>
      </LayoutGroup>
    </div>
  )
}
