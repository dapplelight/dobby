// Motion Primitives: Animated Background (motion-primitives.com/c/animated-background.json), copied in.
// Change for Dobby: the active id is controlled from outside (`value`), so keyboard and click both drive it.
import { AnimatePresence, motion, type Transition } from "motion/react"
import { Children, cloneElement, useId, type ReactElement } from "react"
import { cn } from "../../lib/utils"

type Child = ReactElement<{ "data-id": string; className?: string; children?: React.ReactNode }>

export function AnimatedBackground({
  children,
  value,
  onValueChange,
  className,
  transition,
}: {
  children: Child[] | Child
  value: string | null
  onValueChange?: (id: string) => void
  className?: string
  transition?: Transition
}) {
  const uniqueId = useId()
  return Children.map(children, (child: Child, index) => {
    const id = child.props["data-id"]
    return cloneElement(
      child,
      { key: index, className: cn("relative inline-flex", child.props.className), "data-checked": value === id ? "true" : "false", onClick: () => onValueChange?.(id) } as never,
      <>
        <AnimatePresence initial={false}>
          {value === id && (
            <motion.span
              layoutId={`background-${uniqueId}`}
              className={cn("absolute inset-0", className)}
              transition={transition}
              initial={{ opacity: 1 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            />
          )}
        </AnimatePresence>
        <span className="relative z-10">{child.props.children}</span>
      </>,
    )
  })
}
