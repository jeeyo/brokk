// How a page change moves, as in a phone app: opening a detail page slides
// it in from the right (a push), Back slides the page under it in from the
// left, and changing tab cross-fades. Only the arriving page moves: the
// page left behind is gone at once, so a tap answers on the next frame and
// two pages never share the screen (or the scroll position).

import { motion, type Transition } from "motion/react";
import type { ReactNode } from "react";

export type PageDirection = "push" | "back" | "tab" | "none";

/**
 * The direction of a change between pages `from` and `to`, given how deep
 * each is (0 for a tab, 1 for a page opened from a tab, and so on), and
 * whether the change came from the browser's Back or Forward (`popped`).
 */
export function pageDirection(
  fromLevel: number | undefined,
  toLevel: number,
  popped: boolean,
  poppedBack: boolean,
): PageDirection {
  if (fromLevel === undefined) return "none";
  if (toLevel > fromLevel) return "push";
  if (toLevel < fromLevel) return "back";
  if (toLevel === 0) return "tab";
  // Two pages at the same depth (one bot to another): the history decides.
  return popped && poppedBack ? "back" : "push";
}

/** A spring that settles in about 350 ms without overshoot. */
export const pageSpring: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 46,
  mass: 1,
};

const enterFrom: Record<
  PageDirection,
  { x?: string; y?: number; opacity: number }
> = {
  push: { x: "28%", opacity: 0 },
  back: { x: "-18%", opacity: 0 },
  tab: { y: 6, opacity: 0 },
  none: { opacity: 1 },
};

/**
 * The page being shown. Give it `key={location}` so a new page mounts and
 * plays its entrance. Once settled it carries no transform, so `sticky`
 * and `fixed` children inside behave as usual.
 */
export function PageTransition({
  direction,
  className,
  children,
}: {
  direction: PageDirection;
  className?: string;
  children: ReactNode;
}) {
  return (
    <motion.div
      className={className}
      data-page-direction={direction}
      initial={enterFrom[direction]}
      animate={{ x: 0, y: 0, opacity: 1 }}
      transition={
        direction === "tab"
          ? { duration: 0.22, ease: [0.22, 1, 0.36, 1] }
          : { ...pageSpring, opacity: { duration: 0.18, ease: "easeOut" } }
      }
    >
      {children}
    </motion.div>
  );
}

/** The tab bar's highlight moving to the tab tapped: quick, a hint of give. */
export const navSpring: Transition = {
  type: "spring",
  stiffness: 600,
  damping: 38,
};
