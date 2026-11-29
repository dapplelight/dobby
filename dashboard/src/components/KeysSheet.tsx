// `?`: every key, in one sheet.
import { Dialog, DialogContent, DialogTitle } from "@dapplelight/signet-ui/components/dialog"
import { NAV } from "../lib/nav.ts"
import { setUi, useUi } from "../lib/ui-store.ts"

const KEYS: [string, string][] = [
  ["⌘ K  or  /", "Search tickets, screens, settings and actions"],
  ["N", "New ticket"],
  ["J  K", "Next and previous row"],
  ["Enter", "Open the row"],
  ["M", "Merge (on a row or ticket)"],
  ["A", "Answer"],
  ["R", "Retry"],
  ["E", "Edit ticket"],
  ["D", "Deploy"],
  ["X", "Decline"],
  ["U", "Undo the last held action"],
  ["?", "This sheet"],
]

export function KeysSheet() {
  const { help } = useUi()
  return (
    <Dialog open={help} onOpenChange={(o) => setUi({ help: o })}>
      <DialogContent className="overlay max-w-[min(40rem,calc(100%-2rem))] gap-0 p-6 sm:max-w-[40rem]">
        <DialogTitle className="t-section mb-5">Keys</DialogTitle>
        <div className="grid gap-x-10 gap-y-0 sm:grid-cols-2">
          <dl className="rows">
            {KEYS.map(([k, d]) => (
              <div key={k} className="flex items-baseline justify-between gap-4 py-2">
                <dt className="t-meta">{d}</dt>
                <dd className="mono shrink-0 text-[0.8125rem] text-text-primary">{k}</dd>
              </div>
            ))}
          </dl>
          <dl className="rows max-sm:mt-6">
            {NAV.map((n) => (
              <div key={n.to} className="flex items-baseline justify-between gap-4 py-2">
                <dt className="t-meta">Go to {n.label}</dt>
                <dd className="mono shrink-0 text-[0.8125rem] text-text-primary">G {n.key.toUpperCase()}</dd>
              </div>
            ))}
          </dl>
        </div>
      </DialogContent>
    </Dialog>
  )
}
