import { useEffect, useState, type RefObject } from "react"
import { useMotionValueEvent, useReducedMotion as useMotionReduced, useScroll } from "motion/react"
import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

/** shadcn's class joiner, used by the copied-in landing components. */
export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs))

/** The page's one ease (index.astro --ease). Every island uses it so the libraries move alike. */
export const EASE = [0.16, 1, 0.3, 1] as const

/**
 * prefers-reduced-motion, but false until the island has hydrated, so the server HTML and the first client render
 * match (motion's useReducedMotion already knows the answer on the first client render, which breaks hydration).
 */
export function useReducedMotion() {
  const reduce = useMotionReduced()
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  return mounted && !!reduce
}

/**
 * How far the page has scrolled through an element's entry, 0..1: 0 when its top is at 90% of the screen height,
 * 1 when its top reaches 25%, so every scene finishes within about two thirds of a screen of scroll and scrubs back
 * when you scroll up. Reduced motion gives 1 (the end state).
 */
export function useScrollProgress(ref: RefObject<HTMLElement | null>, offset: ScrollOffset = ["start 90%", "start 25%"]) {
  const reduce = useReducedMotion()
  const { scrollYProgress } = useScroll({ target: ref, offset })
  const [p, setP] = useState(1) // server HTML and no-JS show the end state; the real value lands on hydration
  useMotionValueEvent(scrollYProgress, "change", setP)
  useEffect(() => setP(scrollYProgress.get()), [scrollYProgress])
  return reduce ? 1 : p
}
type ScrollOffset = NonNullable<Parameters<typeof useScroll>[0]>["offset"]
/** 0..1 share of the way from a to b, clamped */
export const span = (p: number, a: number, b: number) => Math.min(1, Math.max(0, (p - a) / (b - a)))
