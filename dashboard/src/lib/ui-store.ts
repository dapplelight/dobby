// Which overlay is open: the command palette, the new-ticket dialog or the keys sheet. One tiny store, readable from anywhere.
import { useSyncExternalStore } from "react"

type State = { palette: boolean; newTicket: false | { project?: string; title?: string }; help: boolean; nav: boolean }
let state: State = { palette: false, newTicket: false, help: false, nav: false }
const subs = new Set<() => void>()
export const setUi = (p: Partial<State>) => {
  state = { ...state, ...p }
  for (const f of subs) f()
}
export const useUi = () =>
  useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => state,
  )
export const uiState = () => state
