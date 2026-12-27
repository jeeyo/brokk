// The one place brokk-core reads the current time. Code calls `now()`;
// tests replace the clock with `setClock(new TestClock(...))`.

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

let current: Clock = systemClock;

export function now(): Date {
  return current.now();
}

export function setClock(clock: Clock): void {
  current = clock;
}

export function resetClock(): void {
  current = systemClock;
}

/** A clock that only moves when told to. */
export class TestClock implements Clock {
  private ms: number;

  constructor(start: Date | string | number = "2026-01-01T00:00:00Z") {
    this.ms = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.ms);
  }

  set(to: Date | string | number): void {
    this.ms = new Date(to).getTime();
  }

  advance(ms: number): void {
    this.ms += ms;
  }
}

/**
 * Browser tests only (BROKK_TEST_CLOCK=on): the real time plus an offset, so
 * the clock keeps moving (deadlines and waits still work) and a test can
 * jump it forward. Moved by POST /api/test/clock.
 */
export class OffsetClock implements Clock {
  private offset = 0;

  constructor(private readonly real: () => number = Date.now) {}

  now(): Date {
    return new Date(this.real() + this.offset);
  }

  /** The clock reads `to` now and moves on from there. */
  set(to: Date | string | number): void {
    this.offset = new Date(to).getTime() - this.real();
  }

  advance(ms: number): void {
    this.offset += ms;
  }

  /** Back to the real time. */
  reset(): void {
    this.offset = 0;
  }
}
