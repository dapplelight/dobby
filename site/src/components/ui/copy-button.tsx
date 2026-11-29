// Animate UI: Copy Button (animate-ui.com/r/components-buttons-copy.json), copied in. Changes for Dobby: a plain
// <button> instead of Animate UI's button primitive, inline Lucide icons instead of lucide-react, no cva variants,
// a visible label, a polite status beside the button, and a "Select and copy" fallback when the clipboard is blocked.
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react"
import { AnimatePresence, motion } from "motion/react"
import { cn, useReducedMotion } from "../../lib/utils"

const CopyIcon = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
  </svg>
)
const CheckIcon = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
)

/** onCopied: called once when the clipboard write succeeds (not on the "Select and copy" fallback).
 * name: the accessible name when the content is too long to read out (it must start with the visible label). */
export function CopyButton({
  content,
  className,
  delay = 2000,
  label = "Copy",
  name,
  onCopied,
}: {
  content: string
  className?: string
  delay?: number
  label?: string
  name?: string
  onCopied?: () => void
}) {
  const reduce = useReducedMotion()
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle")
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      // blocked clipboard: select the text beside the button so one keystroke copies it
      const text = e.currentTarget.previousElementSibling
      const fail = () => {
        setState("failed")
        if (text) getSelection()?.selectAllChildren(text)
      }
      if (!navigator.clipboard) fail()
      else
        navigator.clipboard.writeText(content).then(() => {
          setState("copied")
          onCopied?.()
        }, fail)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setState("idle"), delay)
    },
    [content, delay, onCopied],
  )
  const copied = state === "copied"
  const said = copied ? "Copied" : state === "failed" ? "Select and copy" : label
  // the polite status sits beside the button, not in it: a button's children are presentational, so some screen
  // readers never hear a live region inside one
  return (
    <>
      <button type="button" data-slot="copy-button" data-state={state} className={cn("copy-btn", className)} onClick={copy} aria-label={name ?? `${label}: ${content}`}>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={copied ? "check" : "copy"}
            className="inline-flex"
            initial={{ scale: 0, opacity: 0.4, filter: "blur(4px)" }}
            animate={{ scale: 1, opacity: 1, filter: "blur(0px)" }}
            exit={{ scale: 0, opacity: 0.4, filter: "blur(4px)" }}
            transition={{ duration: reduce ? 0 : 0.25 }}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </motion.span>
        </AnimatePresence>
        <span className="copy-l">{said}</span>
      </button>
      <span className="sr-only" role="status">
        {state === "idle" ? "" : said}
      </span>
    </>
  )
}
