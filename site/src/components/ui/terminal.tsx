// Magic UI: Terminal (magicui.design/r/terminal.json), copied in and changed for Dobby:
// - brand chrome (no traffic-light colours), an optional header slot;
// - no clock: `progress` (0..number of items, fractional) says how far the sequence is, so the page can tie it to
//   scroll. A typed line shows the share of its characters its slice of progress has reached; a plain line shows
//   once progress passes it. Hidden parts keep their space, so nothing jumps.
import { Children, createContext, useContext, type ReactNode } from "react"
import { cn } from "../../lib/utils"

const Ctx = createContext({ p: Infinity, i: 0 })

export const AnimatedSpan = ({ children, className }: { children: ReactNode; className?: string }) => {
  const { p, i } = useContext(Ctx)
  return <div className={cn("grid term-line", p > i && "on", className)}>{children}</div>
}

export const TypingAnimation = ({ children, className }: { children: string; className?: string }) => {
  const { p, i } = useContext(Ctx)
  const n = Math.round(Math.min(1, Math.max(0, p - i)) * children.length)
  return (
    <span className={className}>
      <span className="sr-only">{children}</span>
      {/* screen readers get the whole line, not the share typed so far */}
      <span aria-hidden="true">
        {children.slice(0, n)}
        {n > 0 && n < children.length && <span className="caret" />}
        {n < children.length && <span className="term-ghost">{children.slice(n)}</span>}
      </span>
    </span>
  )
}

export const Terminal = ({ children, className, header, progress = Infinity }: { children: ReactNode; className?: string; header?: ReactNode; progress?: number }) => (
  <div data-ui className={cn("term", className)}>
    <div className="term-bar">
      <span className="term-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      {header}
    </div>
    <pre className="term-body">
      <code>
        {Children.toArray(children).map((c, i) => (
          <Ctx.Provider key={i} value={{ p: progress, i }}>
            {c}
          </Ctx.Provider>
        ))}
      </code>
    </pre>
  </div>
)
