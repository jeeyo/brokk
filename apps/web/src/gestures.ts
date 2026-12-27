// Touch gestures, as in a phone app: a swipe from the left edge goes Back,
// and a bottom sheet can be dragged down to close it.

import { animate, useMotionValue, type MotionValue } from "motion/react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { pageSpring } from "./motion";

/** How far in from the left edge a swipe Back may start, in CSS pixels. */
export const EDGE_PX = 24;

/** The narrow layout (below the `wide` breakpoint, 45rem). */
const NARROW = "(max-width: 44.99rem)";

/**
 * Whether this browser should get our own edge swipe. iOS Safari in a tab
 * has its own (it goes Back by itself), so two would play; installed on
 * the home screen it has none, and other touch browsers have none.
 */
export function ownSwipeBack(
  nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> & {
    standalone?: boolean;
    platform?: string;
  } = navigator,
  standalone = window.matchMedia?.("(display-mode: standalone)").matches ??
    false,
): boolean {
  if (nav.maxTouchPoints < 1) return false;
  const ios =
    /iPad|iPhone|iPod/.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
  return !ios || standalone || nav.standalone === true;
}

/**
 * Whether a swipe that has moved `dx` pixels, at `velocity` pixels per
 * millisecond, over a screen `width` wide, should complete (go Back) when
 * the finger lifts: past a third of the screen, or a flick.
 */
export function swipeCommits(
  dx: number,
  velocity: number,
  width: number,
): boolean {
  return dx > width * 0.33 || (velocity > 0.45 && dx > 32);
}

/** Pixels per millisecond over the last ~100 ms of samples. */
function velocityOf(samples: { t: number; v: number }[]): number {
  const last = samples[samples.length - 1];
  if (!last) return 0;
  const first = samples.find((s) => last.t - s.t <= 100) ?? last;
  const dt = last.t - first.t;
  return dt > 0 ? (last.v - first.v) / dt : 0;
}

/**
 * A swipe from the left edge drags the screen (`x`, for the element that
 * holds the page) to the right; let go past a third of the way, or with a
 * flick, and it leaves and `onBack` runs. `location` resets it once the page
 * under has replaced it.
 */
export function useSwipeBack(
  onBack: (() => void) | undefined,
  location: string,
): MotionValue<number> {
  const x = useMotionValue(0);
  const back = useRef(onBack);
  useLayoutEffect(() => {
    back.current = onBack;
  });

  // The new page is in: the screen is back in place before it is drawn.
  useLayoutEffect(() => {
    x.stop();
    x.set(0);
  }, [location, x]);

  const enabled = onBack !== undefined;
  useEffect(() => {
    if (!enabled || !ownSwipeBack()) return;
    let start: { x: number; y: number } | undefined;
    let locked = false;
    let samples: { t: number; v: number }[] = [];
    let fallback: number | undefined;

    const reset = () => {
      start = undefined;
      locked = false;
      samples = [];
    };
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      if (
        e.touches.length !== 1 ||
        !t ||
        t.clientX > EDGE_PX ||
        !window.matchMedia(NARROW).matches ||
        // A sheet is open, or the touch is for something that needs the
        // edge (the remote screen).
        document.querySelector('[data-slot="dialog-content"]') ||
        (e.target instanceof Element &&
          e.target.closest("[data-no-swipe-back]"))
      )
        return;
      x.stop();
      start = { x: t.clientX, y: t.clientY };
      samples = [{ t: e.timeStamp, v: 0 }];
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!start || !t) return;
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (!locked) {
        // Mostly sideways: ours. Mostly down or up: the page scrolls.
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
          reset();
          return;
        }
        if (dx < 8 || dx < Math.abs(dy) * 1.2) return;
        locked = true;
      }
      if (e.cancelable) e.preventDefault();
      x.set(Math.max(0, dx));
      samples.push({ t: e.timeStamp, v: dx });
      if (samples.length > 12) samples.shift();
    };
    const onEnd = () => {
      if (!start || !locked) {
        reset();
        return;
      }
      const width = window.innerWidth;
      const go = swipeCommits(x.get(), velocityOf(samples), width);
      reset();
      if (!go) {
        void animate(x, 0, pageSpring);
        return;
      }
      void animate(x, width, {
        type: "tween",
        duration: 0.18,
        ease: [0.22, 1, 0.36, 1],
      }).then(() => {
        back.current?.();
        // If nothing changed page (Back had nowhere to go), come back.
        window.clearTimeout(fallback);
        fallback = window.setTimeout(() => {
          if (x.get() !== 0) void animate(x, 0, pageSpring);
        }, 600);
      });
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onEnd);
    return () => {
      window.clearTimeout(fallback);
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, [enabled, x]);

  return x;
}

/**
 * Whether a sheet dragged down `dy` pixels at `velocity` pixels per
 * millisecond, `height` tall, should close: past a quarter, or a flick.
 */
export function dragCloses(
  dy: number,
  velocity: number,
  height: number,
): boolean {
  return dy > height * 0.25 || (velocity > 0.5 && dy > 24);
}

/**
 * Drag a bottom sheet down to close it, on a phone. Pass the sheet element
 * (from a callback ref: it mounts only while open). The drag starts when
 * the sheet is scrolled to its top (or from its handle) and the finger
 * moves down; `close` runs once it is let go far enough, and the sheet's
 * own closing animation carries on from where the finger left it.
 */
export function useSheetDrag(
  sheet: HTMLElement | null,
  close: () => void,
): void {
  const onClose = useRef(close);
  useLayoutEffect(() => {
    onClose.current = close;
  });

  useEffect(() => {
    if (!sheet) return;
    let start: { x: number; y: number } | undefined;
    let locked = false;
    let samples: { t: number; v: number }[] = [];

    const place = (dy: number, settle = false) => {
      sheet.style.transition = settle
        ? "transform 320ms var(--ease-sheet)"
        : "none";
      sheet.style.transform = dy > 0 ? `translateY(${dy}px)` : "";
    };
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      if (e.touches.length !== 1 || !t) return;
      if (!window.matchMedia(NARROW).matches) return;
      const fromHandle = t.clientY - sheet.getBoundingClientRect().top < 32;
      // Scrolled down inside the sheet: the finger scrolls it first.
      if (sheet.scrollTop > 0 && !fromHandle) return;
      start = { x: t.clientX, y: t.clientY };
      locked = false;
      samples = [{ t: e.timeStamp, v: 0 }];
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!start || !t) return;
      const dy = t.clientY - start.y;
      const dx = t.clientX - start.x;
      if (!locked) {
        if (dy < -4 || Math.abs(dx) > Math.abs(dy)) {
          start = undefined;
          return;
        }
        if (dy < 6) return;
        locked = true;
      }
      if (e.cancelable) e.preventDefault();
      place(Math.max(0, dy));
      samples.push({ t: e.timeStamp, v: dy });
      if (samples.length > 12) samples.shift();
    };
    const onEnd = () => {
      if (!start || !locked) {
        start = undefined;
        return;
      }
      const dy = samples[samples.length - 1]?.v ?? 0;
      start = undefined;
      locked = false;
      if (dragCloses(dy, velocityOf(samples), sheet.offsetHeight)) {
        // The closing animation starts from here (its `from` is the
        // sheet's transform now).
        sheet.style.transition = "none";
        onClose.current();
      } else {
        place(0, true);
      }
    };

    sheet.addEventListener("touchstart", onStart, { passive: true });
    sheet.addEventListener("touchmove", onMove, { passive: false });
    sheet.addEventListener("touchend", onEnd);
    sheet.addEventListener("touchcancel", onEnd);
    return () => {
      sheet.removeEventListener("touchstart", onStart);
      sheet.removeEventListener("touchmove", onMove);
      sheet.removeEventListener("touchend", onEnd);
      sheet.removeEventListener("touchcancel", onEnd);
    };
  }, [sheet]);
}
