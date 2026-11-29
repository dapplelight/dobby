// The install command, or the setup prompt for a coding agent, with Animate UI's Copy Button.
import { useId, useState } from "react"
import { CopyButton } from "../ui/copy-button"
import { cn } from "../../lib/utils"
import { track } from "../../lib/track"

// Three stars, each twinkling on its own beat (landing.css .sp-*); the gradient id is per instance so two buttons never share one.
function Spark() {
  const id = useId()
  return (
    <svg className="spark" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--spark-a)" />
          <stop offset="1" stopColor="var(--mark)" />
        </linearGradient>
      </defs>
      <path className="sp-1" fill={`url(#${id})`} d="M10 5C12.21 11.29 12.21 11.29 18.5 13.5C12.21 15.71 12.21 15.71 10 22C7.79 15.71 7.79 15.71 1.5 13.5C7.79 11.29 7.79 11.29 10 5Z" />
      <path className="sp-2" fill={`url(#${id})`} d="M19 1C20.04 3.96 20.04 3.96 23 5C20.04 6.04 20.04 6.04 19 9C17.96 6.04 17.96 6.04 15 5C17.96 3.96 17.96 3.96 19 1Z" />
      <path
        className="sp-3"
        fill={`url(#${id})`}
        d="M19.6 16.6C20.33 18.67 20.33 18.67 22.4 19.4C20.33 20.13 20.33 20.13 19.6 22.2C18.87 20.13 18.87 20.13 16.8 19.4C18.87 18.67 18.87 18.67 19.6 16.6Z"
      />
    </svg>
  )
}

// prompt: one button that copies the setup prompt; the prompt text itself stays off the page.
function PromptButton({ command, className }: { command: string; className?: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command)
    } catch {
      return
    }
    track({ name: "cta_click", props: { button: "setup_prompt" } })
    setDone(true)
    setTimeout(() => setDone(false), 2400)
  }
  return (
    <button type="button" className={cn("ai-btn", done && "is-done", className)} onClick={copy} aria-live="polite" title="Copies a setup prompt for your coding agent">
      <Spark />
      <span className="ai-t">{done ? "Copied. Paste it into your agent" : "Summon Dobby"}</span>
    </button>
  )
}

export default function Install({ command, prompt, className }: { command: string; prompt?: boolean; className?: string }) {
  if (prompt) return <PromptButton command={command} className={className} />
  return (
    <div className={cn("inst", className)}>
      <code className="inst-cmd">
        <span className="pr" aria-hidden="true">
          ${" "}
        </span>
        {command}
      </code>
      <CopyButton content={command} label="Copy" onCopied={() => track({ name: "install_copy" })} />
    </div>
  )
}
