/**
 * Parallel chunk scheduler — PURE (time and sleeping are injected; tests
 * drive it with fake timers, no real waiting). Up to `cap` chunks are worked
 * on at once; results come back BY INDEX (never completion order), so the
 * merge sees chunks in window order.
 *
 * Cap = ASR_MAX_PARALLEL_CHUNKS (3): each in-flight chunk holds a ~24 MB slice
 * plus its upload copy; a home uplink is shared by all of them (beyond a few,
 * parallelism mostly adds memory); low rate-limit tiers tolerate it. A 1 h
 * session (5 chunks) finishes in ~2 rounds instead of 5.
 *
 * Two limits, on purpose:
 * - CHUNKS in progress ≤ cap (bounds memory: only they hold a slice);
 * - HTTP REQUESTS in flight ≤ `limit`. Every attempt — first try or retry —
 *   must `acquire()` a request slot. Without this, chunks already in flight
 *   would keep retrying side by side after a 429 and collide again.
 *
 * 429 = the endpoint said "slow down" → HOLD BACK, don't push on:
 * - a shared gate closes until the server's delay (Retry-After, else the
 *   retry backoff) has passed — no request of this transcription starts;
 * - the request limit drops to 1 for the REST OF THIS TRANSCRIPTION. No
 *   ramp-up: every probe into a still-limited server costs a 24 MB upload and
 *   one of the chunk's 3 attempts, and a session only has ~5 chunks per hour,
 *   so finishing sequentially is at worst the old speed — never a failure
 *   caused by our own probing.
 * Pushing on would burn the attempts and fail the whole transcription for
 * ignoring the server. Other failures (5xx, network) don't touch the gate:
 * they aren't a slow-down signal and keep their per-request retry policy.
 *
 * First failing chunk → stop starting new ones, ABORT the in-flight siblings
 * (the transcription fails anyway; finishing them only costs time and
 * money), wait for them to settle, throw that first error.
 */

/** Chunks worked on at once (see above). */
export const ASR_MAX_PARALLEL_CHUNKS = 3;

export interface ScheduleStats {
  cap: number;
  /** Highest number of HTTP requests in flight at the same time. */
  peakInFlight: number;
  /** "Slow down" signals received (each closed the gate). */
  holds: number;
}

export interface ScheduleDeps {
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** What each running chunk gets from the scheduler. */
export interface ChunkControl {
  /** Aborted when a sibling chunk failed. */
  signal: AbortSignal;
  /** Await before EVERY request attempt; call the returned release once the response is in. */
  acquire: () => Promise<() => void>;
  /** Report a 429 and the delay the server asked for (or the backoff). */
  onRateLimited: (delayMs: number) => void;
}

export async function runChunksInParallel<T>(
  count: number,
  run: (index: number, ctl: ChunkControl) => Promise<T>,
  deps: ScheduleDeps,
  opts: { cap?: number; onSettled?: (s: ScheduleStats) => void } = {},
): Promise<T[]> {
  const cap = Math.max(1, Math.floor(opts.cap ?? ASR_MAX_PARALLEL_CHUNKS));
  const controller = new AbortController();
  const results = new Array<T>(count);
  const running = new Set<Promise<void>>();
  let next = 0;
  let limit = cap; // request slots
  let active = 0; // requests in flight
  let resumeAt = 0;
  let holds = 0;
  let peak = 0;
  let failure: { error: unknown } | null = null;
  let waiters: (() => void)[] = [];
  const wake = () => {
    const w = waiters;
    waiters = [];
    for (const r of w) r(); // FIFO: resolved in the order they queued
  };

  const ctl: ChunkControl = {
    signal: controller.signal,
    acquire: async () => {
      for (;;) {
        if (controller.signal.aborted) return () => {}; // caller sees the abort and stops
        const wait = resumeAt - deps.nowMs();
        if (wait > 0) {
          await deps.sleep(wait); // gate closed: the server asked us to slow down
          continue;
        }
        if (active < limit) {
          active++;
          peak = Math.max(peak, active);
          let released = false;
          return () => {
            if (released) return;
            released = true;
            active--;
            wake();
          };
        }
        await new Promise<void>((res) => waiters.push(res)); // woken by a release
      }
    },
    onRateLimited: (delayMs) => {
      resumeAt = Math.max(resumeAt, deps.nowMs() + Math.max(0, delayMs));
      limit = 1;
      holds++;
    },
  };

  const start = (i: number): void => {
    const p: Promise<void> = run(i, ctl)
      .then(
        (r) => {
          results[i] = r;
        },
        (e) => {
          if (!failure) {
            failure = { error: e };
            controller.abort();
            wake(); // blocked acquirers must see the abort
          }
        },
      )
      .finally(() => running.delete(p));
    running.add(p);
  };

  try {
    for (;;) {
      while (!failure && next < count && running.size < cap) start(next++);
      if (running.size === 0) break;
      await Promise.race(running);
    }
  } finally {
    opts.onSettled?.({ cap, peakInFlight: peak, holds });
  }
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}
