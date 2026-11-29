// Magic UI: Code Comparison (magicui.design/r/code-comparison.json), copied in. Changes for Dobby: no Shiki (one
// short diff does not need a highlighter, and it saves the page a large download), lines come in as data with a
// mark (add / remove / flag), a flagged line can carry a finding tag, `lit` says how many flags show (so scroll can drive them), and the "VS" chip becomes an arrow.
import { cn } from "../../lib/utils"

export type CodeLine = { text: string; mark?: "add" | "remove" | "flag"; note?: string }

function Pane({ filename, side, lines, lit }: { filename: string; side: string; lines: CodeLine[]; lit: number }) {
  return (
    <div className="cc-pane">
      <div className="cc-head">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
          <path d="M14 2v4a2 2 0 0 0 2 2h4" />
        </svg>
        <span>{filename}</span>
        <span className="cc-side">{side}</span>
      </div>
      <pre className="cc-code">
        <code>
          {lines.map((l, i) => (
            <span key={i} className={cn("cc-line", l.mark && `is-${l.mark}`, l.mark === "flag" && lines.slice(0, i).filter((x) => x.mark === "flag").length < lit && "on")}>
              <span className="cc-t">{l.text || " "}</span>
              {l.note && <span className="cc-note">{l.note}</span>}
            </span>
          ))}
        </code>
      </pre>
    </div>
  )
}

export function CodeComparison({ filename, before, after, lit = Infinity, className }: { filename: string; before: CodeLine[]; after: CodeLine[]; lit?: number; className?: string }) {
  return (
    <div data-ui className={cn("cc", className)}>
      <Pane filename={filename} side="before" lines={before} lit={lit} />
      <span className="cc-vs" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 12h14" />
          <path d="m12 5 7 7-7 7" />
        </svg>
      </span>
      <Pane filename={filename} side="after" lines={after} lit={lit} />
    </div>
  )
}
