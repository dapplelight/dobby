// /v2 motion, part 3: the bold effects. Ported from Aceternity (Text Generate, Container Scroll, 3D card + glare), Magic UI (Animated Beam, Marquee) and a GSAP pin.
// Hero headline blur-in and the marquee are CSS only (v2.css). Reduced motion: this file never loads.
import { gsap } from "gsap"
import { ScrollTrigger } from "gsap/ScrollTrigger"

const $ = <T extends HTMLElement = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s)
const $$ = <T extends HTMLElement = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll<T>(s)]
const NS = "http://www.w3.org/2000/svg"

export function fx(fine: boolean) {
  void windowTilt // owner: the tilted window skewed the text; window stays flat
  demo()
  headings()
  beams()
  if (fine) tilt()
  pin()
}

// Container Scroll Animation: the window starts tilted back and flattens as you scroll into it
function windowTilt(fine: boolean) {
  const w = $(".win"), box = $(".win-w")
  if (!w || !box) return
  gsap.fromTo(w, { rotateX: fine ? 22 : 14, scale: fine ? 0.9 : 0.94 }, {
    rotateX: 0, scale: 1, ease: "none",
    scrollTrigger: { trigger: box, start: 0, end: () => "+=" + Math.max(240, box.getBoundingClientRect().top + scrollY - innerHeight * 0.06), scrub: 0.35, invalidateOnRefresh: true },
  })
}

// Ticket #95 as a product demo: type the title, sweep each stage chip, move a cursor to "Review it", click, pulse, loop
function demo() {
  const win = $(".win"), title = $(".win .mt"), chips = $$(".win .stages span"), wait = $(".win .wait"), btn = $(".win .wait .btn"), main = $(".win .main")
  if (!win || !title || !wait || !btn || !main || !chips.length) return
  const txt = title.textContent!.trim()
  title.setAttribute("aria-label", txt)
  title.innerHTML = [...txt].map((c) => `<span class="ch" aria-hidden="true">${c}</span>`).join("")
  const chars = $$(".ch", title)
  const caret = document.createElement("span"); caret.className = "caret"; caret.setAttribute("aria-hidden", "true")
  title.classList.add("rdy")
  const sws = chips.map((c) => {
    const u = document.createElement("u"); u.className = "sw"; c.prepend(u)
    c.insertAdjacentHTML("beforeend", '<svg class="ck" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>')
    return u
  })
  const ring = document.createElement("span"); ring.className = "ring"; wait.append(ring)
  const cur = document.createElementNS(NS, "svg"); cur.setAttribute("viewBox", "0 0 24 24"); cur.setAttribute("class", "cur"); cur.setAttribute("aria-hidden", "true")
  cur.innerHTML = '<path d="M4 2.5 19 9.6l-6.6 2L10 18.6z" fill="#0e1a14" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>'
  main.append(cur)
  const bx = () => wait.offsetLeft + btn.offsetLeft + btn.offsetWidth * 0.5, by = () => wait.offsetTop + btn.offsetTop + btn.offsetHeight * 0.55

  const prog = { n: 0 }
  const tl = gsap.timeline({ repeat: -1, paused: true })
  tl.set(title, { opacity: 1 }, 0)
  tl.call(() => { chips.forEach((c) => c.classList.remove("done")); btn.classList.remove("hit"); title.append(caret); caret.style.opacity = "1" }, undefined, 0)
  tl.set(chars, { opacity: 0 }, 0).set(sws, { scaleX: 0 }, 0).set(chips, { opacity: 0.38, scale: 0.94 }, 0)
    .set(wait, { opacity: 0, y: 18, scale: 0.97 }, 0).set(cur, { opacity: 0 }, 0).set(btn, { scale: 1 }, 0)
  const dur = chars.length * 0.032
  tl.fromTo(prog, { n: 0 }, { n: chars.length, duration: dur, ease: "none", onUpdate: () => {
    const k = Math.round(prog.n)
    chars.forEach((c, i) => (c.style.opacity = i < k ? "1" : "0"))
    title.insertBefore(caret, chars[k] ?? null)
  } }, 0.1)
  const t0 = dur + 0.4
  chips.forEach((c, i) => {
    const t = t0 + i * 0.46
    tl.to(c, { opacity: 1, scale: 1, duration: 0.2, ease: "back.out(2)" }, t)
    tl.to(sws[i], { scaleX: 1, duration: 0.42, ease: "power1.inOut" }, t)
    tl.call(() => c.classList.add("done"), undefined, t + 0.42)
  })
  const tw = t0 + chips.length * 0.46 + 0.1
  tl.set(caret, { opacity: 0 }, tw)
  tl.to(wait, { opacity: 1, y: 0, scale: 1, duration: 0.55, ease: "power3.out" }, tw)
  tl.fromTo(cur, { x: () => bx() + 150, y: () => by() + 110, opacity: 0 }, { x: bx, y: by, opacity: 1, duration: 1, ease: "power2.inOut" }, tw + 0.35)
  const tc = tw + 1.5
  tl.to([btn, cur], { scale: 0.88, duration: 0.09, yoyo: true, repeat: 1 }, tc)
  tl.call(() => btn.classList.add("hit"), undefined, tc + 0.09)
  tl.fromTo(ring, { opacity: 0.9, scale: 1 }, { opacity: 0, scale: 1.07, duration: 0.8, ease: "power2.out" }, tc + 0.09)
  tl.fromTo(wait, { boxShadow: "0 0 0 0 rgba(13,123,67,.0)" }, { boxShadow: "0 0 0 10px rgba(13,123,67,.14)", duration: 0.35, yoyo: true, repeat: 1, ease: "power2.out" }, tc + 0.09)
  tl.to(cur, { x: () => bx() + 60, y: () => by() + 50, opacity: 0, duration: 0.6, ease: "power2.in" }, tc + 0.6)
  const te = tc + 3
  tl.to([title, ...chips, wait], { opacity: 0, duration: 0.35 }, te)
  tl.to({}, { duration: 0.4 }, te + 0.35)
  let vis = false, ready = false
  const upd = () => (ready && vis ? tl.play() : tl.pause())
  new IntersectionObserver((es) => { vis = es[0].isIntersecting; upd() }).observe(win)
  document.addEventListener("visibilitychange", () => (document.hidden ? tl.pause() : upd()))
  gsap.delayedCall(0.9, () => { ready = true; upd() })
}

// Text Generate Effect for headings: words blur in on scroll
function headings() {
  const split = (el: HTMLElement) => {
    const out: HTMLElement[] = []
    const walk = (node: Node) => [...node.childNodes].forEach((n) => {
      if (n.nodeType === 3) {
        const f = document.createDocumentFragment()
        n.textContent!.split(/(\s+)/).forEach((p) => {
          if (!p) return
          if (/^\s+$/.test(p)) f.append(" ")
          else { const s = document.createElement("span"); s.className = "wd"; s.textContent = p; f.append(s); out.push(s) }
        })
        n.replaceWith(f)
      } else if (n.nodeType === 1) { const e = n as HTMLElement; e.style.display = "inline-block"; out.push(e) }
    })
    walk(el)
    return out
  }
  $$("h2, .sub-h h3").forEach((h) => {
    const words = split(h)
    gsap.set(words, { opacity: 0, y: 28, filter: "blur(9px)" })
    ScrollTrigger.create({ trigger: h, start: "top 90%", once: true, onEnter: () => gsap.to(words, { opacity: 1, y: 0, filter: "blur(0px)", duration: 0.75, ease: "power3.out", stagger: 0.06, onComplete: () => { gsap.set(words, { clearProps: "filter,transform,opacity,willChange" }) } }) })
  })
}

// Animated Beam (Magic UI): curved paths from each role to the Dobby mark, a light pulse travelling along each
function beams() {
  const box = $(".bs"); if (!box) return
  const centre = $(".bs-c", box)!, nodes = $$(".bs-n", box)
  const svg = document.createElementNS(NS, "svg"); svg.setAttribute("class", "bs-svg"); svg.setAttribute("aria-hidden", "true"); box.prepend(svg)
  let tweens: gsap.core.Tween[] = []
  const draw = () => {
    tweens.forEach((t) => t.kill()); tweens = []; svg.innerHTML = ""
    const b = box.getBoundingClientRect(), W = b.width, c = centre.getBoundingClientRect()
    svg.setAttribute("viewBox", `0 0 ${b.width} ${b.height}`)
    const ex = c.left - b.left + c.width / 2, ey = c.top - b.top + c.height / 2
    nodes.forEach((n, i) => {
      const r = n.getBoundingClientRect(), left = r.left + r.width / 2 < c.left + c.width / 2
      const sx = (left ? r.right : r.left) - b.left, sy = r.top - b.top + r.height / 2
      const d = `M ${sx} ${sy} Q ${(sx + ex) / 2} ${sy} ${ex} ${ey}`
      const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); p.setAttribute("class", "bp")
      const g = document.createElementNS(NS, "linearGradient"); const id = `bg${i}`
      g.setAttribute("id", id); g.setAttribute("gradientUnits", "userSpaceOnUse"); g.setAttribute("y1", "0"); g.setAttribute("y2", "0"); g.setAttribute("x1", "0"); g.setAttribute("x2", "1")
      g.innerHTML = '<stop offset="0" stop-color="#5ec98f" stop-opacity="0"/><stop offset=".55" stop-color="#0D7B43" stop-opacity=".85"/><stop offset=".92" stop-color="#7be3a8"/><stop offset="1" stop-color="#7be3a8" stop-opacity="0"/>'
      const l = document.createElementNS(NS, "path"); l.setAttribute("d", d); l.setAttribute("class", "bl"); l.setAttribute("stroke", `url(#${id})`)
      svg.append(g, p, l)
      const band = W * 0.2, dir = left ? 1 : -1
      const from = left ? { x1: sx - band, x2: sx } : { x1: sx + band, x2: sx }
      const to = left ? { x1: ex, x2: ex + band } : { x1: ex, x2: ex - band }
      tweens.push(gsap.fromTo(g, { attr: from }, { attr: to, duration: 2.6 + (i % 3) * 0.35, delay: i * 0.28, ease: "power2.inOut", repeat: -1, repeatDelay: 0.5 }))
      void dir
    })
  }
  draw()
  new ResizeObserver(() => draw()).observe(box)
  new IntersectionObserver((es) => tweens.forEach((t) => (es[0].isIntersecting ? t.play() : t.pause()))).observe(box)
}

// 3D hover tilt with a glare that follows the pointer
function tilt() {
  $$(".prc, .sf, .co, .ap, .term").forEach((card) => {
    const c = document.createElement("span"), g = document.createElement("i")
    c.className = "spot-c glr"; g.className = "glare"; c.setAttribute("aria-hidden", "true"); c.append(g); card.append(c)
    let r = card.getBoundingClientRect(), raf = 0
    card.addEventListener("pointerenter", () => { r = card.getBoundingClientRect(); card.classList.add("tl-on"); c.classList.add("on") })
    card.addEventListener("pointermove", (e) => {
      const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        card.style.transform = `perspective(900px) rotateX(${((0.5 - y) * 4).toFixed(2)}deg) rotateY(${((x - 0.5) * 5).toFixed(2)}deg) scale3d(1.02,1.02,1)`
        g.style.transform = `translate3d(${x * r.width}px,${y * r.height}px,0)`
      })
    })
    card.addEventListener("pointerleave", () => { card.style.transform = ""; c.classList.remove("on") })
  })
}

// How it works: pin the ticket, step through the activity feed one event at a time
function pin() {
  // How it works: once the ticket is in view, the feed fills one event at a time and stays lit (no pin, no scroll stepping)
  gsap.matchMedia().add("(prefers-reduced-motion: no-preference)", () => {
    const tk = $(".tk")
    if (!tk) return
    const items = $$(".feed > li"), checks = $$(".checks li"), n = items.length
    tk.classList.add("pin")
    let i = -1, t = 0
    const set = (k: number) => {
      items.forEach((li, j) => { li.classList.toggle("done", j <= k); li.classList.toggle("now", j === k) })
      checks.forEach((li) => li.classList.toggle("on", Number(li.dataset.at) <= k))
    }
    const step = () => { if (i < n - 1) { set(++i); t = window.setTimeout(step, 650) } }
    const st = ScrollTrigger.create({ trigger: tk, start: "top 70%", once: true, onEnter: step })
    return () => { clearTimeout(t); st.kill(); tk.classList.remove("pin"); items.forEach((li) => li.classList.remove("done", "now")) }
  })
}
