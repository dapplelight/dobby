// MCP Apps cards for `dobby mcp` (local stdio): a status card and an inbox card shown inside Claude, behind the setting mcp.apps (off by default).
// The data here is built from what the dashboard home already reads (needsMe, inbox, nowPanel, limitsText). The page only draws it and asks the host
// to call the existing tools: a tap on a card runs dobby_decide, which still asks the owner yes or no first. The card never acts on its own.
import type { DB } from "./db.ts"
import { inbox, nowPanel, type InboxRow } from "./dashboard.ts"
import { redact } from "./notify.ts"
import { humanCause, itemCard, lower, stuckItem, wordClip, workTag } from "./plain-words.ts"
import { limitsNow, limitsText } from "./view.ts"

export const CARD_URI = "ui://dobby/card"
export const CARD_MIME = "text/html;profile=mcp-app"
const ROWS_MAX = 12
const DASHBOARD = "http://127.0.0.1:4710/" // the dashboard's default port (src/init-ui.ts DASHBOARD_PORT)

type Button = { label: string; kind: "primary" | "plain"; call?: { name: string; arguments: Record<string, unknown> }; url?: string; ask?: boolean }
type CardRow = { key: string; kind: string; title: string; sub: string; age: string; warn: boolean; detail: string; buttons: Button[] }

/** The buttons a row already offers on the dashboard home, as calls to the existing tools. */
function buttons(r: InboxRow): Button[] {
  const by = r.id ? { id: r.id } : { project: r.project }
  const decide = (op: string): Button["call"] => ({ name: "dobby_decide", arguments: { op, ...by } })
  const primary: Button =
    r.kind === "answer"
      ? { label: r.primary, kind: "primary", ask: true, call: { name: "dobby_ticket", arguments: { op: "answer", id: r.id } } }
      : { label: r.primary, kind: "primary", call: decide(r.kind === "decide" ? "retry" : r.kind) } // merge, deploy and confirm are decide ops of the same name
  return [
    primary,
    ...(r.offers.includes("decline") ? [{ label: "Decline", kind: "plain" as const, call: decide("decline") }] : []),
    ...(r.url ? [{ label: "Open PR", kind: "plain" as const, url: r.url }] : []),
  ]
}

export function inboxCard(db: DB, now = Date.now()) {
  const { total, rows } = inbox(db, now)
  const out: CardRow[] = rows.slice(0, ROWS_MAX).map((r) => ({
    key: r.key,
    kind: r.kind,
    title: redact(r.title),
    sub: redact(`${r.ref} · ${r.status}`),
    age: r.age,
    warn: r.warn,
    detail: redact(r.detail ?? r.status),
    buttons: buttons(r),
  }))
  return { card: "inbox" as const, total, rows: out, dashboard: DASHBOARD }
}

export function statusCard(db: DB, now = Date.now()) {
  const n = nowPanel(db, now)
  return {
    card: "status" as const,
    needsYou: inbox(db, now).total,
    building: n.building.map((b) => ({ title: redact(b.title), project: b.app, age: b.since })),
    ready: n.ready.length,
    stuck: n.stuck.length,
    limits: limitsText(limitsNow(db)).split("\n")[0],
    lastRun: n.lastTickAgo ?? n.lastRunAgo,
  }
}

const CAP = 5 // items shown per group; detail "full" shows all

/** One inbox row that has no known shared cause, as a three-line item with the command for its one action. */
function rowItem(r: InboxRow): string[] {
  const id = r.id,
    t = { title: r.title, project: r.project, id }
  const why = wordClip(r.status, 110)
  if (r.kind === "merge")
    return itemCard({ ...t, built: true, what: `Not merged yet: ${why.charAt(0).toLowerCase()}${why.slice(1)}.`, next: `Run dobby merge ${id} to land it, or dobby decline ${id} to drop it.` })
  if (r.kind === "answer") return itemCard({ ...t, what: `Dobby is waiting for your answer: ${why}`, next: `Reply with: dobby answer ${id} <your answer>` })
  if (r.kind === "deploy") return itemCard({ ...t, built: true, what: `Not live: ${why}.`, next: `Run dobby deploy ${r.project} to try again.` })
  if (r.kind === "confirm")
    return itemCard({ ...t, what: "Waiting on you: its goal and rules need your OK before its tickets start.", next: `Run dobby confirm ${r.project} to review and approve them.` })
  const both = `${r.status}\n${r.detail ?? ""}`
  return stuckItem(t, humanCause(both) ? both : r.status, "cli") // the whole detail only to find a known cause: its first line is the row's own words
}

/**
 * `dobby_read inbox` as plain text, most actionable first: confirm, merge, deploy, questions, then stuck tickets. Each item is three lines (the work, what
 * happened, the one action: src/plain-words.ts). Stuck tickets that share a known cause become one group: the three lines once, then the tickets by name.
 */
export function inboxText(db: DB, now = Date.now(), full = false): string {
  const { total, rows, parked, staleDays } = inbox(db, now)
  const tail = parked.length ? `\n${parked.length} parked (waited over ${staleDays} days): dobby_read view parked lists them; dobby unpark <id> brings one back.` : ""
  if (!total) return `Nothing needs you. No merges, deploys or questions waiting.${tail}`
  const cause = new Map<string, { c: NonNullable<ReturnType<typeof humanCause>>; rows: InboxRow[] }>()
  const single: InboxRow[] = []
  for (const r of rows) {
    const c = r.kind === "decide" ? humanCause(`${r.status}\n${r.detail ?? ""}`) : null
    if (!c) {
      single.push(r)
      continue
    }
    const g = cause.get(c.key) ?? { c, rows: [] }
    g.rows.push(r)
    cause.set(c.key, g)
  }
  const lone = [...cause.values()].filter((g) => g.rows.length === 1).flatMap((g) => g.rows) // a cause of one item is just an item
  const groups = [...cause.values()].filter((g) => g.rows.length > 1).sort((a, b) => b.rows.length - a.rows.length)
  const order = ["confirm", "merge", "deploy", "answer", "decide"]
  const items = [...single, ...lone].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
  const out = [`${total === 1 ? "1 thing needs" : `${total} things need`} you. Start with the first one below.`]
  const more = (n: number) => `  - and ${n} more (detail "full" lists them)`
  for (const g of groups) {
    out.push("", g.c.many(g.rows.length), `  Next: ${lower(g.c.all).replace(/retry each ticket below/, "retry each ticket below with: dobby retry <ticket number>")}`)
    for (const r of g.rows.slice(0, full ? undefined : CAP)) out.push(`  - ${workTag(r.title, r.project, r.id)}`)
    if (!full && g.rows.length > CAP) out.push(more(g.rows.length - CAP))
  }
  for (const r of items.slice(0, full ? undefined : CAP * 2)) out.push("", ...rowItem(r))
  if (!full && items.length > CAP * 2) out.push("", more(items.length - CAP * 2))
  return out.join("\n") + tail
}

/** `dobby_read parked`: the items that waited over inbox.staleDays and left the inbox. Nothing was declined; unpark brings one back. */
export function parkedText(db: DB, now = Date.now()): string {
  const { parked, staleDays } = inbox(db, now)
  if (!parked.length) return `Nothing is parked. Items leave the inbox after ${staleDays} days of waiting.`
  return [
    `Parked (${parked.length}, waited over ${staleDays} days; dobby unpark <id> brings one back):`,
    ...parked.map((r) => `- #${r.id} ${r.title} (${r.project} · ${r.status}${r.age ? `, ${r.age}` : ""})`),
  ].join("\n")
}

/** One small self-contained page for both cards (a tool links to one page). It draws structuredContent.card; any other result shows its text. */
export const CARD_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dobby</title><style>
:root{--bg:#F6F5F1;--raise:#FFF;--line:#E2E0D8;--ink:#171612;--ink2:#5D5B53;--accent:#0D7B43;--on:#FFF;--warn:#AD5118}
:root[data-theme=dark]{--bg:#0D0D0C;--raise:#161614;--line:#262521;--ink:#EDECE6;--ink2:#A19F95;--accent:#3FE08A;--on:#04200F;--warn:#F0A35E}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#0D0D0C;--raise:#161614;--line:#262521;--ink:#EDECE6;--ink2:#A19F95;--accent:#3FE08A;--on:#04200F;--warn:#F0A35E}}
*{box-sizing:border-box}body{margin:0;background:transparent;color:var(--ink);font:14px/1.45 Geist,system-ui,sans-serif}
.card{background:var(--raise);border:1px solid var(--line);border-radius:12px;padding:16px;max-width:560px}
h1{font-size:17px;margin:0 0 12px;font-weight:600}.n{color:var(--accent);font-family:"Geist Mono",ui-monospace,monospace}
ul{list-style:none;margin:0;padding:0}.row{border-top:1px solid var(--line);padding:8px 0;transition:opacity .3s}.row.gone{opacity:0}
.mono,.age{font-family:"Geist Mono",ui-monospace,monospace}.sub,.age{color:var(--ink2);font-size:12px}.warn{color:var(--warn)}
.top{display:flex;gap:8px;align-items:center;width:100%;min-height:44px;background:none;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer;padding:0}
.t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ic{width:20px;text-align:center}
.detail{white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0 8px;color:var(--ink2)}
.btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}
button.b{min-height:44px;min-width:44px;padding:0 14px;border-radius:8px;border:1px solid var(--line);background:none;color:var(--ink);font:inherit;cursor:pointer}
button.b.primary{background:var(--accent);border-color:var(--accent);color:var(--on)}button.b:disabled{opacity:.6;cursor:default}
textarea{width:100%;min-height:72px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;padding:8px;margin-top:8px}
.sk{height:18px;border-radius:8px;background:var(--line);margin:10px 0}.note{color:var(--ink2);font-size:12px;margin-top:4px}
.spin{display:inline-block;width:12px;height:12px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:s .7s linear infinite;vertical-align:-2px;margin-right:6px}@keyframes s{to{transform:rotate(1turn)}}
a{color:var(--accent)}@media(max-width:360px){.btns{flex-direction:column}button.b{width:100%}}
</style></head><body><div class="card" id="c" aria-busy="true"><div class="sk"></div><div class="sk"></div><div class="sk"></div></div><script>
const $=document.getElementById("c"),post=(m)=>parent.postMessage({jsonrpc:"2.0",...m},"*"),pend=new Map();let nid=1
const rpc=(method,params)=>new Promise((res,rej)=>{const id=nid++;pend.set(id,{res,rej});post({id,method,params})})
const h=(t,a={},...k)=>{const e=document.createElement(t);for(const[x,v]of Object.entries(a))x==="class"?e.className=v:x in e?e[x]=v:e.setAttribute(x,v);e.append(...k.filter((y)=>y!=null));return e}
const theme=(c)=>c?.theme&&(document.documentElement.dataset.theme=c.theme)
const set=(...k)=>{$.replaceChildren(...k);$.setAttribute("aria-busy","false")}
const ICON={merge:"⇄",deploy:"▲",answer:"?",decide:"!",confirm:"✓"}
function status(d){
  const n=d.needsYou,mk=(x,c)=>h("div",c?{class:c}:{},x)
  set(h("h1",{},...(n?[h("span",{class:"n"},String(n)),n===1?" thing needs you.":" things need you."]:["Nothing needs you."])),
    ...(d.building.length?d.building.map((b)=>mk("Building: "+b.title+" · "+b.project+" · "+b.age)):[mk("Nothing is building.")]),
    mk("Ready: "+d.ready),d.stuck?mk("Stuck: "+d.stuck,"warn"):null,mk(d.limits,"sub"),d.lastRun?mk("Last run "+d.lastRun+" ago","sub"):null)
}
function inbox(d){
  if(!d.rows.length)return set(h("h1",{},"Nothing needs you."),h("div",{class:"sub"},"No merges, deploys or questions waiting."))
  set(h("ul",{},...d.rows.map(row)),d.total>d.rows.length?h("a",{href:"#",onclick:(e)=>{e.preventDefault();rpc("ui/open-link",{url:d.dashboard})}},"Show all "+d.total+" in the dashboard"):null)
}
function row(r){
  const li=h("li",{class:"row"}),det=h("div",{class:"detail",hidden:true},r.detail),note=h("div",{class:"note"}),box=h("div",{class:"btns"}),all=[]
  const top=h("button",{class:"top","aria-expanded":"false",onclick:()=>{det.hidden=!det.hidden;top.setAttribute("aria-expanded",String(!det.hidden))}},
    h("span",{class:"ic","aria-hidden":"true"},ICON[r.kind]||"•"),h("span",{class:"t"},r.title),h("span",{class:"age"},r.age))
  const lock=(on)=>all.forEach((b)=>b.disabled=on)
  const say=(t)=>{note.textContent=t}
  async function call(b,args,btn){
    lock(true);btn.prepend(h("span",{class:"spin"}));btn.setAttribute("aria-busy","true")
    try{
      const res=await rpc("tools/call",{name:b.call.name,arguments:args}),o=res.structuredContent?.outcome,t=res.structuredContent?.text||res.content?.[0]?.text||""
      if(o==="done"){li.classList.add("gone");setTimeout(()=>{li.replaceChildren(h("div",{class:"note"},t));li.classList.remove("gone");setTimeout(()=>li.remove(),3000)},300)}
      else if(o==="declined"){say("Not done. Nothing changed.");lock(false)}
      else if(o==="sent_to_inbox")say("Sent to your inbox for a tap.")
      else{say(t||"Not done.");lock(false)}
    }catch(e){say(e?.message||"Not done.");lock(false)}
    btn.querySelector(".spin")?.remove();btn.removeAttribute("aria-busy")
  }
  for(const b of r.buttons){
    const btn=h("button",{class:"b "+b.kind,"aria-label":b.label+": "+r.title},b.label);all.push(btn)
    btn.onclick=()=>{
      if(b.url)return rpc("ui/open-link",{url:b.url})
      if(!b.ask)return call(b,b.call.arguments,btn)
      const ta=h("textarea",{"aria-label":"Your answer",placeholder:"Your answer"}),send=h("button",{class:"b primary"},"Send");all.push(send)
      send.onclick=()=>ta.value.trim()&&call(b,{...b.call.arguments,text:ta.value.trim()},send)
      li.append(ta,h("div",{class:"btns"},send));btn.disabled=true;ta.focus()
    }
    box.append(btn)
  }
  li.append(top,det,box,note);return li
}
function show(p){
  const d=p?.structuredContent,c=d?.card
  if(c?.card==="status")return status(c)
  if(c?.card==="inbox")return inbox(c)
  set(p?.isError||!(d?.text||p?.content?.[0]?.text)?h("div",{class:"warn"},"Dobby is not answering. Run dobby doctor on the Mac."):h("div",{class:"detail"},d?.text||p.content[0].text))
}
addEventListener("message",(e)=>{const m=e.data;if(!m||m.jsonrpc!=="2.0")return
  if(m.method==="ui/notifications/tool-result")show(m.params)
  else if(m.method==="ui/notifications/host-context-changed")theme(m.params)
  else if(m.method&&m.id!==undefined)post({id:m.id,result:{}})
  else if(m.id!==undefined){const p=pend.get(m.id);if(p){pend.delete(m.id);m.error?p.rej(m.error):p.res(m.result)}}})
new ResizeObserver(()=>post({method:"ui/notifications/size-changed",params:{height:document.documentElement.scrollHeight}})).observe(document.body)
rpc("ui/initialize",{appInfo:{name:"dobby",version:"1"},appCapabilities:{},protocolVersion:"2026-01-26"}).then((r)=>{theme(r?.hostContext);post({method:"ui/notifications/initialized",params:{}})},()=>set(h("div",{class:"warn"},"Dobby is not answering. Run dobby doctor on the Mac.")))
</script></body></html>`
