---
name: Dobby, theme D "Daylight glass"
description: Light, calm, warm. Warm paper (#f6f5f1), near-black ink, one green accent, rich motion that respects reduced motion.
colors:
  base: "#f6f9f4"
  surface: "#ffffff"
  elevated: "#eaf3ee"
  line: "#d9e4dd"
  line-strong: "#a9b9b0"
  ink: "#0e1a14"
  ink-2: "#51605a"
  dim: "#566560"
  green: "#0d7b43"
  green-deep: "#0a5f34"
  green-pressed: "#0b5f35"
  sky: "#cfe9fb"
  mint: "#d6f5de"
  amber: "#9a5b00"
  amber-fill: "#fdeed2"
  blue: "#16507c"
  red-text: "#9c2b23"
  night-base: "#08130f"
  night-green: "#3fe08a"
typography:
  display:
    fontFamily: "Hanken Grotesk Variable, system-ui, sans-serif"
    fontSize: "clamp(42px, 5.6vw, 80px)"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "-0.045em"
  headline:
    fontFamily: "Hanken Grotesk Variable, system-ui, sans-serif"
    fontSize: "clamp(26px, 2.9vw, 38px)"
    fontWeight: 700
    lineHeight: 1.06
    letterSpacing: "-0.04em"
  body:
    fontFamily: "Hanken Grotesk Variable, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.4
  label:
    fontFamily: "Hanken Grotesk Variable, system-ui, sans-serif"
    fontSize: "11.5px"
    fontWeight: 600
    letterSpacing: "0.08em"
  mono:
    fontFamily: "Geist Mono Variable, ui-monospace, monospace"
    fontSize: "12.5px"
    fontWeight: 400
rounded:
  sm: "10px"
  md: "14px"
  lg: "20px"
  xl: "24px"
  pill: "99px"
spacing:
  gap: "18px"
  gutter: "28px"
  section: "96px"
components:
  button-primary:
    backgroundColor: "{colors.green}"
    textColor: "#ffffff"
    rounded: "{rounded.md}"
    height: "52px"
    padding: "0 24px"
  button-primary-hover:
    backgroundColor: "{colors.green-deep}"
  button-nav:
    backgroundColor: "{colors.ink}"
    textColor: "#ffffff"
    rounded: "{rounded.pill}"
    padding: "10px 18px"
  card-glass:
    backgroundColor: "rgba(255,255,255,0.66)"
    rounded: "{rounded.xl}"
  chip-ok:
    backgroundColor: "#e8f7ee"
    textColor: "{colors.green-pressed}"
    rounded: "{rounded.pill}"
---

# Design system: Dobby, theme D "Daylight glass"

Source of truth: `src/styles/colors-d.css` (colours, also used by the Starlight docs), `src/styles/theme-d.css` (fonts, radii, glass, wash), `src/styles/v2.css` (layout, components, motion). The landing page is `src/pages/index.astro`. A later dashboard can import `colors-d.css` and `theme-d.css` alone. Colours are Signet tokens with Dobby's D palette; this is not a Signet preset theme and must never be swapped for one.

## Overview

Daylight on a desk. Warm paper (`#f6f5f1`, the prod palette) sits behind everything, panels are frosted white glass with a hairline edge, and one green (`#0d7b43`) does all the pointing. Dark ink (`#0e1a14`) carries text and the one heavy button. The mood is quiet and confident: small words, big type, a lot of air. Mode on the landing page is Persuade; a dashboard on the same theme is Operate, so it keeps the tokens and drops the show-off (see Motion).

Light is the page default. Dark exists in `colors-d.css` (`.dark`: a deep blue-green night, green lifts to `#3fe08a`) and is used by the docs.

## Colors

- **Green `#0d7b43`** is the only accent: primary button, active states, links, check marks, the line on charts. `#0a5f34` is hover and small green text on tinted fills (passes contrast). `#0b5f35` is pressed and chip text.
- **Ink `#0e1a14`**, **ink-2 `#51605a`** (body copy), **dim `#566560`** (captions, mono labels). Never use pure black.
- **Wash:** none. The sky and mint washes were dropped on 2026-11-29 (owner: too much colour). `--sky` and `--mint` are set to transparent in `theme-d.css`; aurora and blobs are hidden. Ink `#171612`, secondary `#57554d`, line `#17161214`.
- **Lines:** `#d9e4dd` for hairlines, `#a9b9b0` for dashed or strong borders.
- **Status tints:** amber `#9a5b00` on `#fdeed2` (waits for you, warnings), blue `#16507c` on `#e1f0fb` (strict review), red text `#9c2b23` on `#fdeceb` (deleted lines, blocked).
- Rule: green text on a green tint uses `#0a5f34` or darker. Never put the sky gradient behind small grey text without checking contrast.

## Typography

Hanken Grotesk (variable, self-hosted via `@fontsource-variable/hanken-grotesk`, latin file preloaded) for everything, Geist Mono (variable, via the existing fontsource import) for code, ticket numbers, times and labels.

- Display: 42 to 80px, weight 700, line-height 1, tracking -0.045em, `text-wrap: balance`. Second line of the hero headline is green-deep.
- Headline (h2): 26 to 38px, 700, -0.04em. The "big" section variant goes up to 64px.
- Body: 16px, lede 17 to 21px in ink-2. Small labels are 11.5px, uppercase, tracking 0.08em, weight 600, in dim.
- Mono is for facts (numbers, ids, commands). Use `font-variant-numeric: tabular-nums` on any changing number.

## Layout

Single column, `max-width: 1180px`, 28px gutters (16px under 640px). Sections have 88px vertical padding (72px on phones). Splits are `1fr 1.15fr` with a 56px gap and collapse to one column under 1100px. Product windows are capped at 1040px. Breakpoints: 1100, 860, 640. Anchors use `scroll-margin-top: 88px` for the sticky nav.

## Elevation & Depth

Depth comes from glass, not from drop shadows alone: `rgba(255,255,255,.66)` fill, 1px edge `rgba(255,255,255,.95)`, a 1px inset line, and two long soft green-tinted shadows (`0 30px 60px -34px rgba(14,70,45,.35)`). The nav is a floating pill at 94% white with a blur. The terminal card is the one dark surface (`rgba(14,26,20,.92)`). Light behind the cards (aurora, section blobs) moves at a different speed from the cards: that is the depth cue.

## Shapes

Radii: 10 (inputs, rows), 14 (buttons, inner cards), 20 (windows), 24 (glass panels), 99 (pills, chips, nav). Hairlines are 1px. Round icons and dots use 99px.

## Components

- **Primary button (Summon):** green, 52px high, 14px radius, white label, sparkle icon that twinkles, a slow sheen across it. Approved as is; do not restyle or add effects.
- **Nav pill:** 56px, white 94%, brand left, links, dark "Summon Dobby" pill right. Active section link is ink with a 2px green underline.
- **Glass card:** the panel for everything (ticket, PR, chart, safety, coach, skills).
- **Chip:** pill, 13px, 600; `ok` is green on mint, with a pulsing dot.
- **Segmented control:** three options on a pale track; the white thumb slides between them.
- **Row list:** hairline-separated rows, no card per row (roster, features, skills).
- **Code and diff:** mono 12.5px, `mark` for flagged lines on amber fill, red strike-through for removed lines.

## Motion

Principle: motion explains state or makes one moment, then gets out of the way. Nothing blocks the headline or the Summon button (both visible within 300ms). Content is fully readable without JS and under `prefers-reduced-motion`. Only `transform` and `opacity` move; the one exception is the SVG chart draw, which scales a clip rectangle. Easing: `cubic-bezier(.2,.7,.2,1)` for reveals, `cubic-bezier(.3,1.4,.5,1)` and `back.out` for small pops, springs (stiffness 70 to 220, damping 14 to 16) for pointer follow.

| Effect | Where | Mechanism | Timing |
|---|---|---|---|
| Hero fade-in | headline, lede, Summon, window | CSS `fade` | 0.6s, delays 0 to 0.25s |
| Aurora, dot grid, beams | hero background | CSS keyframes on radial gradients, paused off screen | 19 to 29s loops, beams 8 to 10s |
| Hero journey | product window | JS adds classes: Plan, Build, Test, Review, Pull request chips tick on, then the "waits for you" card rises in | 450ms start, 420ms per step, card at about 2.7s |
| Window parallax and tilt | hero | GSAP scrub (+44px over the hero), Motion spring lean up to 5 degrees | scroll, pointer |
| Border beam | PR card, ticket, safety panel | rotating conic gradient in a masked ring, paused off screen | 7s loop |
| Spotlight | glass cards, hero window, roster rows | a soft radial light follows the pointer (transform) | hover, fine pointers |
| Magnetic button | nav Summon pill | Motion spring, up to 25% of offset | hover |
| Reveals | every section block | `.rv`: fade and rise 22px, ScrollTrigger batch at 90% | 0.8s |
| Staggers | lists, feed, timeline, rows, steps | children get `--k`, transition delay `k * 70ms` | 0.6s each |
| Flow lines | ticket feed, PR timeline, three steps | connector scales in along the flow, dots pop | after each item |
| Chart draw | usage chart | clip rect scaleX over 2.6s linear, markers pop as the line reaches them | on first view |
| Number tickers | safety counts, skills count | Motion `animate`, 0.9s ease-out | on view and on preset switch |
| Sliding thumb | safety presets | translateX on a pseudo-element | 0.38s |
| Terminal lines | sandbox card | lines appear one by one | 380ms apart |
| Section light | contained, plan, anywhere, more | injected blobs moving against the scroll | scrub |
| Progress line | top edge | scaleX tied to scroll | scrub |
| Nav state | nav links | IntersectionObserver sets `aria-current` | instant |

Mobile (under 861px or no hover): no tilt, spotlight, magnetic button, section blobs or extra aurora; parallax is reduced. Reveals and staggers stay. Reduced motion: none of the above runs, the finished state shows.

Dashboard reuse: keep the tokens, the glass card, the sliding thumb, tickers and the stagger-on-load for lists; skip parallax, aurora and the hero journey (Operate mode). Code: `src/scripts/v2-motion.ts` (starts immediately), `src/scripts/v2-scroll.ts` (GSAP, loaded after the hero paints).

## Do's and Don'ts

Do:
- Use the Signet token names from `colors-d.css`; add a token before adding a literal.
- Fade in and rise at most 22px. Keep one green accent.
- Give every animated element a finished, readable static state.
- Keep glass panels one level deep.

Don't:
- Use a Signet preset theme, or a second accent colour.
- Touch the Summon button.
- Animate width, height, top, left or margins; no layout thrash.
- Slide things in sideways or from far below, or move things that are at rest.
- Hide text behind motion or delay the headline.
- Put cards inside cards, or add icon-tile card grids.
