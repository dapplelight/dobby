// Motion Primitives: Sliding Number (motion-primitives.com/c/sliding-number.json), copied in.
// Change for Dobby: `decimals` keeps a fixed number of decimals (78.0 stays "78.0"), and reduced motion snaps.
import { useEffect, useId } from "react"
import { motion, motionValue, useSpring, useTransform, type MotionValue } from "motion/react"
import { useReducedMotion } from "../../lib/utils"
import useMeasure from "react-use-measure"

const TRANSITION = { type: "spring", stiffness: 280, damping: 18, mass: 0.3 } as const

function Digit({ value, place }: { value: number; place: number }) {
  const rounded = Math.floor(value / place) % 10
  const reduce = useReducedMotion()
  const animated = useSpring(motionValue(rounded), TRANSITION)
  useEffect(() => {
    reduce ? animated.jump(rounded) : animated.set(rounded)
  }, [animated, rounded, reduce])
  return (
    <span className="relative inline-block w-[1ch] overflow-x-visible overflow-y-clip leading-none tabular-nums">
      <span className="invisible">0</span>
      {Array.from({ length: 10 }, (_, i) => (
        <Num key={i} mv={animated} number={i} />
      ))}
    </span>
  )
}

function Num({ mv, number }: { mv: MotionValue<number>; number: number }) {
  const uniqueId = useId()
  const [ref, bounds] = useMeasure()
  const y = useTransform(mv, (latest) => {
    if (!bounds.height) return 0
    const offset = (10 + number - (latest % 10)) % 10
    let memo = offset * bounds.height
    if (offset > 5) memo -= 10 * bounds.height
    return memo
  })
  if (!bounds.height)
    return (
      <span ref={ref} className="invisible absolute">
        {number}
      </span>
    )
  return (
    <motion.span style={{ y }} layoutId={`${uniqueId}-${number}`} className="absolute inset-0 flex items-center justify-center" transition={TRANSITION} ref={ref}>
      {number}
    </motion.span>
  )
}

export function SlidingNumber({ value, decimals = 0 }: { value: number; decimals?: number }) {
  const [intPart, decPart] = Math.abs(value).toFixed(decimals).split(".")
  const intValue = parseInt(intPart, 10)
  const digits = intPart.split("")
  return (
    <span className="inline-flex items-center" aria-hidden="true">
      {value < 0 && "-"}
      {digits.map((_, i) => (
        <Digit key={`pos-${10 ** (digits.length - i - 1)}`} value={intValue} place={10 ** (digits.length - i - 1)} />
      ))}
      {decPart && (
        <>
          <span>.</span>
          {decPart.split("").map((_, i) => (
            <Digit key={`dec-${i}`} value={parseInt(decPart, 10)} place={10 ** (decPart.length - i - 1)} />
          ))}
        </>
      )}
    </span>
  )
}
