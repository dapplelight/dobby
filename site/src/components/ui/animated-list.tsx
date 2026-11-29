// Magic UI: Animated List (magicui.design/r/animated-list.json), copied in. Changes for Dobby: no clock. `count`
// says how many items show (newest on top), so the page can tie it to scroll; items still spring in and out.
import React, { useMemo, type ComponentPropsWithoutRef } from "react"
import { AnimatePresence, motion } from "motion/react"
import { cn } from "../../lib/utils"

export function AnimatedListItem({ children }: { children: React.ReactNode }) {
  return (
    <motion.div
      initial={{ scale: 0.9, opacity: 0 }}
      animate={{ scale: 1, opacity: 1, originY: 0 }}
      exit={{ scale: 0, opacity: 0 }}
      transition={{ type: "spring", stiffness: 350, damping: 40 }}
      layout
      className="w-full"
    >
      {children}
    </motion.div>
  )
}

export interface AnimatedListProps extends ComponentPropsWithoutRef<"div"> {
  children: React.ReactNode
  count?: number
}

export const AnimatedList = React.memo(({ children, className, count = Infinity, ...props }: AnimatedListProps) => {
  const items = useMemo(() => React.Children.toArray(children), [children])
  const shown = useMemo(() => items.slice(0, count).reverse(), [count, items])
  return (
    <div className={cn("flex flex-col gap-3", className)} {...props}>
      <AnimatePresence initial={false}>
        {shown.map((item) => (
          <AnimatedListItem key={(item as React.ReactElement).key}>{item}</AnimatedListItem>
        ))}
      </AnimatePresence>
    </div>
  )
})
AnimatedList.displayName = "AnimatedList"
