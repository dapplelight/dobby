// How it works: one Dobby ticket page, the way the app shows it. As you scroll, each agent run lands in the activity
// feed (plan, build, test, review, the finding, the fix round, the pass) and the checks on the right follow (the newest run is highlighted),
// until the pull request waits for you. Wide screens pin the window and scroll the feed inside it; phones stack it
// and light each row as it reaches the middle of the screen. Scroll up and it runs back; reduced motion shows the end.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { span, useScrollProgress } from "../../lib/utils"

// Lucide shapes (ISC)
const P = {
  you: "<circle cx='12' cy='8' r='4.5'/><path d='M19.5 21a7.5 7.5 0 0 0-15 0'/>",
  pm: "<rect width='8' height='4' x='8' y='2' rx='1'/><path d='M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2'/><path d='M12 11h4'/><path d='M12 16h4'/><path d='M8 11h.01'/><path d='M8 16h.01'/>",
  em: "<path d='m3 17 2 2 4-4'/><path d='m3 7 2 2 4-4'/><path d='M13 6h8'/><path d='M13 12h8'/><path d='M13 18h8'/>",
  build: "<path d='m16 18 6-6-6-6'/><path d='m8 6-6 6 6 6'/>",
  test: "<path d='M10 2v7.31'/><path d='M14 9.3V1.99'/><path d='M8.5 2h7'/><path d='M14 9.3a6.5 6.5 0 1 1-4 0'/><path d='M5.52 16h12.96'/>",
  review:
    "<path d='M3 7V5a2 2 0 0 1 2-2h2'/><path d='M17 3h2a2 2 0 0 1 2 2v2'/><path d='M21 17v2a2 2 0 0 1-2 2h-2'/><path d='M7 21H5a2 2 0 0 1-2-2v-2'/><circle cx='12' cy='12' r='1'/><path d='M18.944 12.33a1 1 0 0 0 0-.66 7.5 7.5 0 0 0-13.888 0 1 1 0 0 0 0 .66 7.5 7.5 0 0 0 13.888 0'/>",
  back: "<path d='M9 10 4 15l5 5'/><path d='M20 4v7a4 4 0 0 1-4 4H4'/>",
  pr: "<circle cx='18' cy='18' r='3'/><circle cx='6' cy='6' r='3'/><path d='M13 6h3a2 2 0 0 1 2 2v7'/><path d='M6 9v12'/>",
  branch: "<path d='M6 3v12'/><circle cx='18' cy='6' r='3'/><circle cx='6' cy='18' r='3'/><path d='M18 9a9 9 0 0 1-9 9'/>",
  chev: "<path d='m9 18 6-6-6-6'/>",
  check: "<path d='M20 6 9 17l-5-5'/>",
}
const I = ({ d, s = 14 }: { d: string; s?: number }) => (
  <svg
    viewBox="0 0 24 24"
    width={s}
    height={s}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    dangerouslySetInnerHTML={{ __html: d }}
  />
)
const MARK =
  "M142.3 158.2 L135.2 162.8 L127.6 166.5 L119.5 169.3 L111.3 171.1 L102.8 171.9 L94.4 171.8 L86 170.6 L77.8 168.5 L69.9 165.4 L62.4 161.4 L55.4 156.5 L49.1 150.9 L43.5 144.6 L38.6 137.6 L34.6 130.1 L31.5 122.2 L29.4 114 L28.2 105.6 L28.1 97.2 L28.9 88.7 L30.7 80.5 L33.5 72.4 L37.2 64.8 L41.8 57.7 L47.1 51.1 L53.2 45.3 L60 40.1 L67.3 35.8 L75.1 32.5 L83.2 30 L91.5 28.5 L100 28 L108.5 28.5 L116.8 30 L124.9 32.5 L132.7 35.8 L140 40.1 L146.8 45.3 L152.9 51.1 L158.2 57.7 L162.8 64.8 L166.5 72.4 L169.3 80.5 L171.1 88.7 L171.9 97.2 L171.8 105.6 L170.6 114 L168.5 122.2 L141.8 113.6 L143.6 108.7 L144.8 103.5 L145.3 98.2 L145.3 92.8 L144.6 87.4 L143.2 82.1 L141.2 76.9 L138.6 72 L135.3 67.3 L131.6 63.1 L127.2 59.2 L122.5 55.9 L117.3 53.1 L111.8 51 L106 49.5 L100 48.7 L93.9 48.6 L87.8 49.2 L81.8 50.5 L75.9 52.6 L70.2 55.4 L64.9 58.9 L59.9 63 L55.5 67.7 L51.6 72.9 L48.3 78.6 L45.7 84.7 L43.9 91.1 L42.8 97.8 L42.4 104.5 L42.9 111.4 L44.2 118.1 L46.3 124.8 L49.2 131.1 L52.8 137.2 L57.2 142.8 L62.3 147.9 L67.9 152.4 L74.1 156.2 L80.7 159.3 L87.7 161.6 L95 163.1 L102.5 163.7 L110 163.4 L117.5 162.2 L124.9 160.1 L132 157.2 L138.8 153.4 Z"
const Mark = () => (
  <svg viewBox="0 0 200 200" width="14" height="14" fill="currentColor" aria-hidden="true">
    <path d={MARK} />
    <circle cx="150.2" cy="136.4" r="9" />
  </svg>
)

/** Linear-style status glyph: a ring with a pie that fills as the ticket moves along; a check at the end. */
function Status({ f, tone }: { f: number; tone?: "warn" | "ok" }) {
  if (tone === "ok")
    return (
      <svg viewBox="0 0 14 14" width="14" height="14" className="st st-ok" aria-hidden="true">
        <circle cx="7" cy="7" r="6.5" />
        <path d="m4.3 7.2 1.8 1.8 3.6-3.8" />
      </svg>
    )
  const a = f * 2 * Math.PI,
    x = 7 + 3.5 * Math.sin(a),
    y = 7 - 3.5 * Math.cos(a)
  return (
    <svg viewBox="0 0 14 14" width="14" height="14" className={`st${tone ? " st-" + tone : ""}`} aria-hidden="true">
      <circle cx="7" cy="7" r="5.75" className="st-ring" strokeDasharray={f ? undefined : "2 2"} />
      {f > 0 && <path d={`M7 7V3.5A3.5 3.5 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}Z`} className="st-pie" />}
    </svg>
  )
}

const Av = ({ k }: { k: keyof typeof P | "dobby" }) => <span className={`tk-av tk-av-${k}`}>{k === "dobby" ? <Mark /> : <I d={P[k]} s={13} />}</span>
const N = ({ children }: { children: ReactNode }) => <span className="mono">{children}</span>

type Ev = { k: keyof typeof P | "dobby"; who: string; what: ReactNode; t: string; tone?: "warn" | "ok"; sys?: boolean; att?: ReactNode }
const FILES: [string, number, number][] = [
  ["reports/export.ts", 76, 0],
  ["reports/export.test.ts", 24, 0],
  ["reports/ReportsPage.tsx", 13, 5],
]
const EVENTS: Ev[] = [
  { k: "you", who: "You", what: "filed #95 from the CLI", t: "9:02", sys: true },
  {
    k: "pm",
    who: "Product Manager",
    what: "wrote the spec",
    t: "9:04",
    att: (
      <ul className="at-spec">
        <li>Orders in the chosen date range</li>
        <li>Columns: order, date, customer, items, total</li>
        <li>Same filters as the reports page</li>
      </ul>
    ),
  },
  { k: "em", who: "Engineering Manager", what: <>planned it · size M · 6 files</>, t: "9:07" },
  {
    k: "build",
    who: "Builder",
    what: "built it in the sandbox",
    t: "9:31",
    att: (
      <div className="at-diff">
        <div className="at-diff-h">
          <I d={P.branch} s={13} />
          <N>dobby/95-csv-export</N>
          <span className="at-stat">
            <N>
              <b className="plus">+124</b> <b className="minus">−12</b>
            </N>
            <i className="bars" aria-hidden="true">
              <s />
              <s />
              <s />
              <s />
              <s className="m" />
            </i>
          </span>
        </div>
        {FILES.map(([f, a, d]) => (
          <div key={f} className="at-file">
            <N>{f}</N>
            <N>
              <b className="plus">+{a}</b>
              {d ? (
                <>
                  {" "}
                  <b className="minus">−{d}</b>
                </>
              ) : null}
            </N>
          </div>
        ))}
        <div className="at-file at-more">3 more files</div>
      </div>
    ),
  },
  {
    k: "test",
    who: "Tester",
    what: (
      <>
        checked done when · <N>18</N> tests passed
      </>
    ),
    t: "9:36",
    att: (
      <div className="at-tests">
        <span>
          <I d={P.check} s={12} />
          orders.csv downloads from the reports page
        </span>
        <span>
          <I d={P.check} s={12} />
          opens with 5 columns, one row per order
        </span>
      </div>
    ),
  },
  {
    k: "review",
    who: "Code Reviewer",
    what: (
      <>
        found <b className="warn-t">1 problem</b>
      </>
    ),
    t: "9:41",
    tone: "warn",
    att: (
      <div className="at-find">
        <p className="at-find-h">
          <N>reports/export.ts:41</N>
          <span>Must fix</span>
        </p>
        <pre className="at-code">
          <N>{'const csv = rows.map(toLine).join("\\n")'}</N>
        </pre>
        <p className="at-find-b">Big exports time out. Stream the rows.</p>
      </div>
    ),
  },
  {
    k: "back",
    who: "Dobby",
    what: (
      <>
        sent it back to the Builder · fix round <N>1</N> of <N>2</N>
      </>
    ),
    t: "9:41",
    tone: "warn",
    sys: true,
  },
  {
    k: "build",
    who: "Builder",
    what: (
      <>
        streamed the rows ·{" "}
        <N>
          <b className="plus">+18</b> <b className="minus">−6</b>
        </N>{" "}
        · <N>19</N> tests passed
      </>
    ),
    t: "9:49",
  },
  { k: "review", who: "Code Reviewer", what: <>review passed</>, t: "9:53", tone: "ok" },
  {
    k: "pr",
    who: "Dobby",
    what: "opened the pull request",
    t: "9:54",
    att: (
      <div className="at-pr">
        <div className="at-pr-top">
          <p className="at-pr-t">
            Add CSV export to reports <span className="dim mono">#95</span>
          </p>
          <p className="at-pr-m">
            <N>dobby/95-csv-export → main</N>
            <span>
              <N>
                <b className="plus">+142</b> <b className="minus">−18</b>
              </N>{" "}
              in 6 files
            </span>
          </p>
        </div>
        <div className="at-pr-checks">
          <span>
            <i className="ck" />
            Tests <N>19</N>
          </span>
          <span>
            <i className="ck" />
            Tester
          </span>
          <span>
            <i className="ck" />
            Review
          </span>
        </div>
        <div className="at-pr-foot">
          <span className="at-pr-wait">Waits for you</span>
          <span className="at-pr-acts">
            <span className="b-ghost">Decline</span>
            <span className="b-merge">Merge</span>
          </span>
        </div>
      </div>
    ),
  },
]
const LAST = EVENTS.length - 1
// desktop: where each event lands on the pinned scroll (0..1); the pull request lands at 0.9 and holds
const CUE = (i: number) => 0.04 + (i - 1) * 0.1
const WIDE = "(min-width: 768px) and (min-height: 620px)"

/** What the right-hand properties say once `k` events have landed. */
function props(k: number) {
  const phase: [string, number, ("warn" | "ok")?] =
    k >= 9
      ? ["Waits for you", 1, "ok"]
      : k === 8
        ? ["Ready", 0.88]
        : k >= 6
          ? ["Fix round 1", 0.5, "warn"]
          : k === 5
            ? ["In review", 0.75]
            : k === 4
              ? ["Testing", 0.62]
              : k === 3
                ? ["Building", 0.5]
                : k >= 1
                  ? ["Planning", 0.25]
                  : ["Queued", 0]
  const runs = EVENTS.slice(1, k + 1).filter((e) => !e.sys && e.k !== "pr").length
  return {
    phase,
    runs,
    rounds: k >= 6 ? 1 : 0,
    checks: [
      ["Tests", k >= 7 ? "19 passed" : k >= 3 ? "18 passed" : "Queued", k >= 3 ? "ok" : ""],
      ["Tester", k >= 4 ? "Passed" : "Queued", k >= 4 ? "ok" : ""],
      ["Review", k >= 8 ? "Passed" : k >= 5 ? "1 finding" : "Queued", k >= 8 ? "ok" : k >= 5 ? "warn" : ""],
    ] as [string, string, string][],
  }
}

export default function Flow() {
  const track = useRef<HTMLElement>(null),
    feed = useRef<HTMLDivElement>(null),
    list = useRef<HTMLOListElement>(null)
  const [wide, setWide] = useState(true)
  const [m, setM] = useState<{ tops: number[]; bots: number[]; feedH: number; listH: number; listOff: number; trackH: number; vh: number } | null>(null)
  const p = useScrollProgress(track, wide ? ["start 45%", "end end"] : ["start 65%", "end 65%"])

  useLayoutEffect(() => {
    const mq = matchMedia(WIDE)
    const measure = () => {
      setWide(mq.matches)
      const lis = [...(list.current?.children ?? [])] as HTMLElement[]
      // offsetTop inside the list, so the feed's own transform does not count; listOff is only read on phones (no transform)
      const lt = list.current?.getBoundingClientRect().top ?? 0,
        tt = track.current?.getBoundingClientRect().top ?? 0
      setM({
        tops: lis.map((li) => li.offsetTop),
        bots: lis.map((li) => li.offsetTop + li.offsetHeight),
        feedH: feed.current?.clientHeight ?? 0,
        listH: list.current?.offsetHeight ?? 0,
        listOff: lt - tt,
        trackH: track.current?.offsetHeight ?? 0,
        vh: innerHeight,
      })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ;[list.current, feed.current, track.current].forEach((el) => el && ro.observe(el))
    mq.addEventListener("change", measure)
    return () => {
      ro.disconnect()
      mq.removeEventListener("change", measure)
    }
  }, [])

  // how far each event has landed, 0..1
  const q = EVENTS.map((_, i) => {
    if (i === 0 || p >= 1) return 1
    if (wide || !m) return span(p, CUE(i), CUE(i) + 0.07)
    // phones: the progress line sits at 65% of the screen, p * trackH down the track; the row lands as its top climbs
    // from 82% to 64% of the screen
    const top = m.listOff + m.tops[i]
    return span(p * m.trackH - top, -0.17 * m.vh, 0.01 * m.vh)
  })
  const k = q.filter((v) => v >= 0.5).length - 1
  const s = props(k)

  // wide: slide the feed so the newest landed row sits near the bottom, with the next one peeking under the fade
  let y = 0
  if (wide && m && m.listH > m.feedH) {
    let b = m.bots[0]
    for (let i = 1; i <= LAST; i++) b += q[i] * (m.bots[i] - m.bots[i - 1])
    y = Math.max(0, b - (m.feedH - 40))
    // as the last run lands, settle so the top row shown starts right under the Activity header (no half-cut card)
    const j = m.tops.findIndex((t) => t - 56 >= y)
    if (j > 0) y += (m.tops[j] - 56 - y) * q[LAST]
    y = Math.min(m.listH - m.feedH, y)
  }

  return (
    <figure ref={track} className="tk-track" aria-label="Example: ticket #95 on a made-up project, from one line to a pull request that waits for you">
      <div className="tk-stick">
        <div className="tk" data-ui>
          <div className="tk-bar">
            <span className="tk-crumb">
              <span className="tk-logo">
                <Mark />
              </span>
              shop
              <I d={P.chev} s={12} />
              Work
              <I d={P.chev} s={12} />
              <span className="mono tk-id" data-dock>
                #95
              </span>
            </span>
            <span className={`tk-chip${s.phase[2] ? " is-" + s.phase[2] : ""}`}>
              <Status f={s.phase[1]} tone={s.phase[2]} />
              {s.phase[0]}
            </span>
          </div>
          <div className="tk-body">
            <div className="tk-main">
              <div className="tk-head">
                <p className="tk-title">Add CSV export to reports</p>
                <p className="tk-dw">
                  <span>Done when</span>owners can download orders as CSV
                </p>
              </div>
              <div className="tk-feed" ref={feed}>
                <p className="tk-feed-h">Activity</p>
                <ol className="tk-list" ref={list} style={y ? { transform: `translate3d(0, ${-y.toFixed(1)}px, 0)` } : undefined}>
                  {EVENTS.map((e, i) => (
                    <li
                      key={i}
                      className={`tk-ev${e.sys ? " is-sys" : ""}${e.tone ? " is-" + e.tone : ""}${e.att ? " has-att" : ""}${i === k && i > 0 ? " is-now" : ""}`}
                      style={q[i] < 1 ? { opacity: 0.22 + 0.78 * q[i], transform: `translate3d(0, ${((1 - q[i]) * 6).toFixed(1)}px, 0)` } : undefined}
                    >
                      <Av k={e.k} />
                      <p className="tk-ev-l">
                        <b>{e.who}</b> {e.what}
                      </p>
                      <time className="tk-ev-t mono">{e.t}</time>
                      {e.att && <div className="tk-ev-att">{e.att}</div>}
                    </li>
                  ))}
                </ol>
              </div>
            </div>
            <div className="tk-side" role="group" aria-label="Ticket properties">
              <dl className="tk-props">
                <div className="only-n">
                  <dt>Status</dt>
                  <dd>
                    <Status f={s.phase[1]} tone={s.phase[2]} />
                    {s.phase[0]}
                  </dd>
                </div>
                <div>
                  <dt>Fix rounds</dt>
                  <dd>
                    <i className={`rd${s.rounds ? " on" : ""}`} />
                    <i className="rd" />
                    <N>{s.rounds} of 2</N>
                  </dd>
                </div>
                <div>
                  <dt>Agent runs</dt>
                  <dd>
                    <N>{s.runs}</N>
                  </dd>
                </div>
              </dl>
              <div className="tk-sec hide-n">
                <p className="tk-sec-h">Checks</p>
                <ul className="tk-checks">
                  {s.checks.map(([n, v, t]) => (
                    <li key={n} className={t ? "is-" + t : undefined}>
                      <i className="ck" />
                      {n}
                      <span>{v}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="tk-sec hide-n">
                <p className="tk-sec-h">Merge</p>
                <p className="tk-merge">Waits for your approval.</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </figure>
  )
}
