/**
 * Pausing a shift: SIGINT/SIGTERM aborts an AbortSignal, and everything that waits or runs a long
 * child process turns that abort into a ShiftPaused error. A ShiftPaused is never a failure: the
 * issue stays at its current step and the next start resumes it.
 */

/** Thrown when SIGINT/SIGTERM arrives: the shift stops cleanly and exits 0. */
export class ShiftPaused extends Error {
  constructor() {
    super("shift paused");
    this.name = "ShiftPaused";
  }
}

/** Throws ShiftPaused when `signal` has aborted. */
export function throwIfPaused(signal) {
  if (signal?.aborted) throw new ShiftPaused();
}

/** A sleep that ends early, by rejecting with ShiftPaused, when `signal` aborts. */
export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ShiftPaused());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ShiftPaused());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
