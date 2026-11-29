// /v2 motion, part 1: what has to start right away (hero journey, pointer effects, tickers, nav state).
// Scroll-driven parts (reveals, parallax, chart) are in v2-scroll.ts and load after the hero has painted.
// Only transform and opacity move. Reduced motion: nothing here runs, the page is the finished state.
import { animate, inView } from "motion"

const $ = <T extends HTMLElement = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s)
const $$ = <T extends HTMLElement = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll<T>(s)]
const root = document.documentElement
root.dataset.mo = "1"

const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches
const fine = matchMedia("(hover: hover) and (pointer: fine) and (min-width: 861px)").matches

// nav: mark the section in view (works with or without motion)
const links = $$<HTMLAnchorElement>('.nl a[href^="#"]:not(.go)')
if (links.length) {
  const seen = new Map<string, boolean>()
  const ids = ["flow", "checked", "guardrails", "team"]
  const io = new IntersectionObserver((es) => {
    es.forEach((e) => seen.set(e.target.id, e.isIntersecting))
    const cur = ids.filter((id) => seen.get(id)).pop()
    links.forEach((a) => (a.getAttribute("href") === `#${cur}` ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current")))
  }, { rootMargin: "-35% 0px -55% 0px" })
  ids.forEach((id) => { const el = document.getElementById(id); if (el) io.observe(el) })
}

if (!reduce) {
  // pause the endless background loops when their section is off screen
  const live = new IntersectionObserver((es) => es.forEach((e) => e.target.classList.toggle("live", e.isIntersecting)))
  ;["hero", "close"].forEach((c) => { const el = $("." + c); if (el) live.observe(el) })

  const beamIO = new IntersectionObserver((es) => es.forEach((e) => e.target.querySelector(".beam")?.classList.toggle("run", e.isIntersecting)))
  const addBeam = (host: HTMLElement) => {
    const b = document.createElement("span")
    b.className = "beam"; b.setAttribute("aria-hidden", "true")
    host.append(b); beamIO.observe(host)
  }
  ;[".tk", ".sf"].forEach((s) => $$(s).forEach(addBeam))

  // numbers count up when they come into view
  const tick = (el: HTMLElement, to: number) => {
    if (!Number.isFinite(to)) return
    animate(0, to, { duration: 0.9, ease: "easeOut", onUpdate: (v) => (el.textContent = String(Math.round(v))), onComplete: () => (el.textContent = String(to)) })
  }
  $$("[data-count]").forEach((el) => inView(el, () => { tick(el, Number(el.dataset.count)) }, { amount: 0.8 }))
  const tickSums = () => $$(".pv:not([hidden]) .sum b").forEach((b) => { const to = Number(b.dataset.n ?? b.textContent); b.dataset.n = String(to); tick(b, to) })
  $$(".sum b").forEach((b) => inView(b, () => { if (!b.closest("[hidden]")) tickSums() }, { amount: 0.9 }))

  // safety preset switch: replay the list and the counts
  addEventListener("dobby:preset", () => {
    const v = $(".pv:not([hidden])"); if (!v) return
    const t = $$(".dial, .sum", v)
    t.forEach((e) => e.classList.remove("in"))
    requestAnimationFrame(() => requestAnimationFrame(() => t.forEach((e) => e.classList.add("in"))))
    tickSums()
  })

  if (fine) {
    // spotlight that follows the pointer on glass cards, the hero window and the agent rows
    const spotlight = (card: HTMLElement) => {
      const c = document.createElement("span"), s = document.createElement("i")
      c.className = "spot-c"; s.className = "spot"; c.setAttribute("aria-hidden", "true"); c.append(s); card.prepend(c)
      let raf = 0
      card.addEventListener("pointermove", (e) => {
        const r = card.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top
        c.classList.add("on")
        if (!raf) raf = requestAnimationFrame(() => { raf = 0; s.style.transform = `translate3d(${x}px,${y}px,0)` })
      })
      card.addEventListener("pointerleave", () => c.classList.remove("on"))
    }
    $$(".glass, .win").forEach(spotlight)

    // magnetic nav button (the nav one only; the Summon button stays as designed)
    const mag = $<HTMLAnchorElement>(".nl .go")
    if (mag) {
      const spring = { type: "spring", stiffness: 220, damping: 14 } as const
      mag.addEventListener("pointermove", (e) => {
        const r = mag.getBoundingClientRect()
        animate(mag, { x: (e.clientX - r.left - r.width / 2) * 0.25, y: (e.clientY - r.top - r.height / 2) * 0.35 }, spring)
      })
      mag.addEventListener("pointerleave", () => animate(mag, { x: 0, y: 0 }, spring))
    }
  }

  // list stagger: give each child an index for its transition delay, then hand over to the scroll script
  $$(".feed, .tl, .dial, .events, .feat, .skl, .steps, .chan, .cmds, .ap, .tb, .sum").forEach((l) => {
    l.classList.add("stg")
    ;[...l.children].forEach((c, i) => (c as HTMLElement).style.setProperty("--k", String(i)))
  })

  // scroll-driven parts load once the hero has painted
  const go = () => import("./v2-scroll").then((m) => m.init(fine)).catch(() => root.classList.add("mo-fail"))
  "requestIdleCallback" in window ? requestIdleCallback(go, { timeout: 600 }) : setTimeout(go, 120)
}
