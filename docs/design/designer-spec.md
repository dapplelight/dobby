# Designer: spec to design system, on every surface

Status: approved plan, 2026-11-29. Build order and tickets at the end.

## 1. What we are building

Give Dobby a product spec (or an existing app) and it builds the product's
design system as real code: a theme, base components and the product's own
components. They are responsive from the start and work on every surface the
product needs: web app, admin dashboard, landing page, desktop, phone
(React Native), CLI and MCP Apps cards inside Claude.

No mock-ups. The output is pull requests with screenshots, a motion clip and
a test that shows every platform behaves the same.

The first product it runs on is Dobby itself: a full redesign of the
dashboard, a phone app, a desktop app, the CLI if needed, MCP replies and
MCP Apps cards. That run is also the demo.

## 2. Rules

1. **Extend Dobby's harness, never build a second one.** Designer is a Dobby
   role, uses Dobby's settings, setup, doctor, tickets, inbox, gates, app
   check, device check and notify. Section 5 maps each piece.
2. **Configurable, with defaults.** Every behaviour is a `design.*` setting,
   overridable per project in `dobby.md`, the same way the `app*` keys work
   (defaults < config < project lines).
3. **Local only.** Runs on the user's machine. No Dobby server. Reference
   screenshots stay in Dobby's data folder, never in a repo.
4. **The owner approves twice:** the theme, then the finished set. Nothing is
   built before the theme is approved.
5. **No proof, no merge.** UI work ships with screenshots at every width, light
   and dark, a motion clip where things move, and the same-behaviour test.
6. **Works on every setup.** A missing tool (no Pixlpin, no Jev key, no
   emulator, no Opus) makes Designer weaker, never broken. Section 6.

## 3. How it fits together

- **Look = Signet theme.** One theme file per product. Signet already turns it
  into web CSS variables, React Native values (`tokens/native.ts`) and
  terminal colours (`tokens/ansi.ts`). Themes gain motion values: durations,
  travel distance, stagger.
- **Behaviour = UI SDK primitive.** Keys, focus, screen reader, state. Written
  once per component with `defineComponent` (Signet's name for UI SDK's
  `definePrimitive`). Apps never import UI SDK directly.
- **Three renderers.** Browser (web, admin, landing, desktop via Tauri,
  extension, MCP Apps), React Native (`signet-native`), terminal
  (`signet-term`, Ink). UI SDK has no React Native or terminal adapter; we
  write both. A test (ticket S1) proves this works before we build them.
- **Responsive rules.** Sizes scale at the token level, components follow
  their container's width (container queries), popups use UI SDK
  `presentation="auto"` (popover on desktop, sheet on phone). Four widths are
  checked: phone 375, tablet 768, desktop 1280, card (MCP Apps, ~420).
- **Components Signet lacks** go to one of three places:
  - built from Signet parts: lives in the product
  - new generic behaviour: a Signet ticket
  - large specialised (editor, map, video): a thin Signet wrapper over a library

  A product component that two products build moves into Signet.
- **Motion libraries.** Motion (motion.dev) for app and landing animation,
  driven by the theme's motion values. Aceternity UI and Magic UI are
  shadcn-style copy-in sets: pieces are copied in and restyled, so they
  count as "built from parts", not a dependency.
- **Contributing the React Native adapter.** UI SDK (vercel-labs/ui) has
  adapters for React, Vue, Svelte, Solid and web components, and none for
  React Native. We build ours to their standard (every component, examples,
  docs, parity tests, their layout) so it can go upstream. Their rules ask
  for an issue before a new package, so the owner posts a proposal first.
- **Registry.** `signet add` is a shadcn-format registry (listed on ShadHub),
  so agents copy a component in and reshape it.

## 4. The Designer pipeline

A `design-system` ticket runs these steps. Steps 1-4 are the Designer role on
the ticket; step 6 is normal builder tickets that planning creates.

1. **Read the spec.** Domain, audience, density, main entities, surfaces
   needed (from the spec and `detect.ts`). Jev picks from fixed options;
   Opus decides when Jev is unsure.
2. **References, then craft.** Pixlpin (or the configured provider) says
   what good looks like; the design skills (the design router, then
   impeccable) do the design and critique it against those references.
   Both, always: references alone copy, skills alone drift generic.
   **References.** Search the local reference library first, fetch only gaps
   from the configured provider, keep 6-10 per screen type. Onboarding,
   splash and marketing screens are filtered out.
3. **Theme.** Start from the nearest base theme, set colour, type, spacing,
   radius and motion. `check_theme` and contrast must pass.
4. **Sample page and approval 1.** Every base component in every state,
   light and dark, at all four widths, plus a motion clip. Sent to the owner
   as an inbox question with the screenshots. A send-back note goes through
   Jev to the theme part it is about (density, colour, type, motion) and
   only that part is redone.
5. **Plan the product's components.** One per spec entity (`TicketRow`,
   `UsageMeter` ...), each a `defineComponent` with parts, states and its
   layout at each width. Missing base parts are sorted into the three places
   above.
6. **Build.** Planning splits the work into one ticket per component per
   surface. Builders write the look only; behaviour comes from the primitive.
7. **Proof and approval 2.** Each PR carries screenshots, the motion clip and
   the replay test. When all are in, one inbox card shows the full set. The
   owner approves or flags pieces; only flagged pieces go back.
8. **Taste log.** Every approval and send-back is stored and fed to the next
   run.

**Revamp path** (existing app): read the current look from the code into a
theme first, move components over in batches of about five screens with
before/after screenshots that must match, and only then change the theme.
Never move and restyle in the same step.

## 5. What it reuses in Dobby

| Need | Existing Dobby piece | Change |
|---|---|---|
| The Designer agent | `roles/designer.md` (Opus, high effort, writes per-ticket UI specs) | add a "design system" mode; keep the per-ticket mode |
| Its know-how | `skills_designer` lines in `dobby.md`, Dobby `skills/` | new `skills/design-system`; load the official `ui-sdk` skill pinned to the package version |
| Settings | `src/config.ts` schema, `docs/manual/config.md` (generated by `scripts/gen-docs.ts`) | `design.*` keys, project lines override |
| Setup and checks | `src/setup.ts`, `setup-steps.ts`, `src/detect.ts`, `dobby doctor` | one setup question, tool detection, doctor lines |
| Splitting work | planning and `split-rest` | a `design-system` ticket splits into child tickets |
| Approvals | inbox questions (`answer`) and owner taps | approval 1 and 2 are inbox questions with screenshots |
| Browser proof | app check (`src/appcheck.ts`: `appStart`, `appUrl`, Playwright `flowsDir`, screenshots), gates `app` and `flows` | width list, light/dark, motion clip, a `design` gate |
| Phone proof | device check (real Android) and custom roles pinned to an emulator | a `device-qa` style role for React Native screens; iOS simulator when present |
| Phone access | `dobby dashboard --tunnel` + Tailscale or Cloudflare + `dobby dashboard link` | the phone app signs in with the same link and token |
| Notifications | `notify.ts` (Telegram, Slack, Discord) | add Expo push for the phone app |
| MCP Apps | `src/mcp-apps.ts` cards behind `mcp.apps` | rebuild from the dashboard's components |
| Jev | `src/jev.ts` with fallbacks | the uses in section 9 |
| Pacing | `ticketBudget`, `sizes`, `pacing`, builder caps | Designer tickets obey them; estimate shown before queue |
| Films | `launch-film/`, HyperFrames, video-director | the demo |

## 6. Setups to plan around

`dobby setup` detects each item; `dobby doctor` reports it; the pipeline
picks the best path available and says what it skipped.

| Item | Options | Without it |
|---|---|---|
| Component kit | Signet (default), another kit by path, none | none: Designer writes a theme and plain components in the project |
| References | `pixlpin` (needs the user's sign-in), `local-folder`, `none` | blander first drafts; still works |
| Jev key | set / not set | Opus or Haiku make the calls Jev would |
| Models | Opus available / not | theme and review fall back to Sonnet at high effort |
| Browser proof | Playwright (bundled) | always present |
| React Native proof | real Android (device check), Android emulator, iOS simulator (macOS), none | screenshots skipped with a note; never fails the ticket |
| Desktop proof | Tauri toolchain present / not | desktop tickets wait with a note |
| Phone app access | Tailscale, Cloudflare tunnel, same Wi-Fi | app shows how to connect |
| Plan and usage | Pro / Max / API key, weekly pace | estimate shown before queue; builders follow pacing |
| OS | macOS, Linux | iOS simulator macOS only |
| Owner client | interactive / headless | approvals become inbox cards |

## 7. Settings

| Key | Default | Meaning |
|---|---|---|
| `design.enabled` | `false` | turn Designer's design-system mode on |
| `design.kit` | `signet` | `signet`, a path, or `none` |
| `design.references` | `none` | `pixlpin`, `local-folder`, `none` |
| `design.referencesFolder` | data folder `design-refs/` | where screens live |
| `design.referencesMaxGb` | `2` | cap; least used, never-liked screens go first |
| `design.platforms` | `auto` | from spec and repo, or a list |
| `design.widths` | `375,768,1280,420` | widths checked |
| `design.approvals` | `theme,set` | which stops ask the owner |
| `design.motionClip` | `true` | record a clip for moving parts |
| `design.jev` | `true` | use Jev where section 9 says |
| `design.tasteLog` | `true` | learn from approvals |

Each key can be set per project in `dobby.md` (`design_platforms: web, phone`).

## 8. Reference library

- Stored in Dobby's data folder: images as WebP, longest side at most 1568 px,
  plus one SQLite table with full-text search. Keyed by the provider's id and
  the image hash. Never re-fetched, never committed.
- Labels: the provider's own (app, category, platform); measured by code
  (size, light/dark, top colours, empty space); and from Jev (screen type,
  components shown, density, region, quality). The taste log adds liked and
  rejected.
- Providers are adapters: `pixlpin` (MCP when signed in, else its public
  pages), `local-folder` (any screenshots the user keeps), `none`.
- Cap at `design.referencesMaxGb`. All of Pixlpin (~66,500 screens) would be
  about 16 GB as PNG, so only what a product needs is fetched.

## 9. Where Jev is used

Rule: any yes/no, pick-from-a-list or score judgment goes to Jev first,
wherever one exists. Jev sorts, never builds. Every call has a fallback that
is the safer, costlier path.

| Job | Jev call | Fallback |
|---|---|---|
| Label reference screens | image choice (experimental image header, resized to 280-1568 px) | Haiku vision |
| Drop non-app screens | yes/no "real in-app screen?" | keep it |
| Read the spec | choice over fixed options | Opus |
| Owner's send-back note to theme part | choice | Opus |
| UI text check | existing Dobby text vetting | flag for review |
| Builder model per component | choice | Sonnet |
| Review finding severity | choice | treat as high |
| Screenshot looks broken (overlap, cut off) | image yes/no per width | Opus review |
| Which surfaces a ticket touches | choice | all listed surfaces |
| Motion clip: does it move as planned | image yes/no on key frames | Opus review |
| Taste log: which theme part a like/reject is about | choice | store unlabelled |

Taste, contrast, token coverage and platform match are never Jev's call.
Batch calls. A spec holding private user data needs the owner's opt-in first.

## 10. Proof and the design gate

- App check extended: every width in `design.widths`, light and dark, a short
  Playwright video for anything that moves, reduced-motion checked.
- Replay test: one script of presses and keys run through UI SDK's
  `mount()` on web and through the React Native and Ink adapters; state
  changes must match.
- React Native screens: emulator role or device check screenshots.
- The Code Reviewer gets the screenshots and clip, and can click through the
  sample page with UI SDK's agent tools (snapshot, act, query).
- `gates.design`: a UI PR without its proof cannot merge.

## 11. Dobby's own redesign (the first run)

1. **Spec from what exists.** Read the graph, `dashboard/`, `PRODUCT.md`,
   `docs/`. Write `docs/design/dobby-ui-spec.md`: who uses each surface and
   why, every screen, its data (only what Dobby can supply), actions and
   states, and what is wrong today. Owner reviews it.
2. **Kept from before:** Dobby's own theme (green `#0D7B43` for the primary
   action only, warm off-white, dark `#0a0a09`), orange means broken, no
   gimmick features, everything behind `dashboard.next`. The old mock and its
   tickets are dropped.
3. **References:** developer tool dashboards and their phone apps.
4. **Surfaces:**
   - web dashboard
   - phone app (Expo, matching web): inbox approvals, status, stuck ticket,
     usage, pause first; deeper pages readable
   - desktop (Tauri, dashboard plus tray status)
   - MCP text replies and five MCP Apps cards (status, inbox, stuck ticket,
     usage, PR ready) built from the dashboard's components, Dobby colours,
     following the host's light/dark, plain card background
   - CLI only where Designer flags it
   - landing page (`site/`, dobby.dapplelight.in): full redesign with strong
     motion. Motion (motion.dev) is the animation library; Aceternity UI and
     Magic UI pieces are copied in through their shadcn registries and
     restyled to Dobby's theme, never used with their stock look. Every
     moving part honours reduced motion, ships with a recorded clip, and
     keeps the page fast (Lighthouse performance 90+ on phone). Same
     deploy as today: owner says "deploy" per version.
5. **Build activity view** uses AI Elements `Trace` (wrapped), not a
   hand-made log.
6. **Ready for agents.** Screens built on UI SDK so Claude can later use them
   through WebMCP; not in this scope.

## 12. Demo

A launch film for Designer: one spec goes in, and the theme, the sample page,
the dashboard, the phone app and the MCP card come out, matching. Built with
HyperFrames from real screen recordings of the run.

## 13. Out of scope for now

WebMCP, a Dobby-hosted relay, Vue/Svelte kits, Figma import.

## 14. Risks

- UI SDK is beta: pinned, wrapped, single-PR upgrades, its skill's bug flow.
- React Native and terminal adapters are ours to keep: the S1 test decides.
- Taste is the hard part: two approvals and the taste log.
- Usage: one-time build is large; it is spread by pacing.

## 15. Tickets, in build order

Signet (`signet` project), already filed: 2647 test outside the browser,
2648 `defineComponent` + motion, 2646 app templates, 2650 proof tools,
2649 Radix to UI SDK. Then: `presentation="auto"` for popups, ten Base UI
components to UI SDK, `signet-native`, `signet-term`, pack as MCP App,
registry + ShadHub, theme from existing code.

Signet, also filed: 2656 popups via `presentation="auto"`, 2657 ten Base UI
components, 2658 React Native adapter to upstream standard, 2659
`signet-native`, 2660 `signet-term`, 2661 MCP App pack, 2662 registry +
ShadHub, 2663 theme from existing code, 2664 upstream proposal draft.

Dobby (`dobby` project): settings + setup + doctor, reference library,
Designer system mode + skill, approvals, proof + design gate, taste log,
Dobby UI spec, Dobby design system run, dashboard screens, phone app,
desktop app, landing page redesign, MCP replies + cards, CLI review, docs, demo film.
