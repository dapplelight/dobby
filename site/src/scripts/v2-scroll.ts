// /v2 motion, part 2: GSAP ScrollTrigger. Reveals, parallax, the progress line and the usage chart drawing itself.
import { gsap } from "gsap"
import { ScrollTrigger } from "gsap/ScrollTrigger"
import { fx } from "./v2-fx"

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends HTMLElement = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]

export function init(fine: boolean) {
  gsap.registerPlugin(ScrollTrigger)

  // reveals: .rv blocks fade and rise, .stg lists stagger their children (CSS transitions, GSAP only decides when)
  ScrollTrigger.batch(".rv, .stg", { start: "top 90%", once: true, onEnter: (els) => els.forEach((e) => e.classList.add("in")) })

  // reading progress line at the top edge
  gsap.to(".prog", { scaleX: 1, ease: "none", scrollTrigger: { start: 0, end: "max", scrub: 0.3 } })

  // hero: the aurora drifts slower than the page (the window tilt is in v2-fx)
  const hero = $(".hero")
  if (hero) {
    if (fine) gsap.to(".aurora", { y: 110, ease: "none", scrollTrigger: { trigger: hero, start: "top top", end: "bottom top", scrub: 0.8 } })
  }

  // depth: soft sky and mint light behind the cards, moving at their own speed
  if (fine) {
    ;[["#guardrails", "m"], ["#plan", "s"], ["#more", "m"]].forEach(([id, k], i) => {
      const sec = $(id); if (!sec) return
      const b = document.createElement("i"); b.className = `blob ${k}`; b.setAttribute("aria-hidden", "true"); sec.prepend(b)
      gsap.fromTo(b, { y: i % 2 ? 90 : -90 }, { y: i % 2 ? -90 : 90, ease: "none", scrollTrigger: { trigger: sec, start: "top bottom", end: "bottom top", scrub: 0.8 } })
    })
  }

  // usage chart: the line draws left to right, each marker pops as the line reaches it
  const day = $(".day"), rect = document.querySelector(".rvl")
  if (day && rect) {
    const dur = 2.6
    gsap.set(rect, { scaleX: 0, svgOrigin: "0 0" })
    gsap.set(".evm, .yt", { scale: 0, opacity: 0 })
    const tl = gsap.timeline({ paused: true })
    tl.to(rect, { scaleX: 1, duration: dur, ease: "none" }, 0)
    $$(".evm").forEach((m) => tl.to(m, { scale: 1, opacity: 1, duration: 0.4, ease: "back.out(2.4)" }, Math.max(0, (parseFloat(m.style.left) / 100) * dur - 0.1)))
    tl.to(".yt", { scale: 1, opacity: 1, duration: 0.4 }, 0.3)
    ScrollTrigger.create({ trigger: day, start: "top 70%", once: true, onEnter: () => tl.play() })
  }

  fx(fine)

  document.fonts?.ready.then(() => ScrollTrigger.refresh())
}
