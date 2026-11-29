// Approve from wherever you are: Magic UI Animated List brings in what waits for you, from three places, one per step of scroll.
// Beside it, the PR comment commands and taking a ticket over.
import { useRef } from "react"
import { useScrollProgress } from "../../lib/utils"
import { AnimatedList } from "../ui/animated-list"

type Item = { where: string; icon: string; what: string; act: string; cmd?: string }
const ITEMS: Item[] = [
  { where: "Terminal", icon: "terminal", what: "#98 Add dark mode to settings is ready", act: "dobby merge 98", cmd: "1" },
  { where: "Discord", icon: "discord", what: "shop: deploy #98?", act: "Deploy" },
  { where: "MCP client", icon: "mcp", what: "Builder asks: follow the phone's theme by default?", act: "Answer" },
]

export default function Approvals({ icons }: { icons: Record<string, string> }) {
  const ref = useRef<HTMLDivElement>(null)
  const p = useScrollProgress(ref)
  return (
    <div ref={ref} className="ap-feed" data-ui role="group" aria-label="Example: three things waiting for you, each from a different place">
      {/* screen readers get all three, in order, whatever the scroll; the animated stack is for the eye */}
      <ul className="sr-only">
        {ITEMS.map((it) => (
          <li key={it.where}>{`${it.where}: ${it.what}. ${it.act}`}</li>
        ))}
      </ul>
      <AnimatedList count={Math.ceil(p * ITEMS.length)} aria-hidden="true">
        {ITEMS.map((it) => (
          <div key={it.where} className="ap-item">
            <i className="ico" style={{ ["--src" as string]: icons[it.icon] }} aria-hidden="true" />
            <div className="ap-txt">
              <span className="ap-where">{it.where}</span>
              <span className="ap-what">{it.what}</span>
            </div>
            <span className={it.cmd ? "ap-cmd mono" : "ap-act"}>{it.act}</span>
          </div>
        ))}
      </AnimatedList>
    </div>
  )
}
