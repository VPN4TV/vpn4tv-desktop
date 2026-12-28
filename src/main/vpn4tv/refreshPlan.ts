// VPN4TV: when the keys refresh themselves (profiles.ts holds the timer).
//
// A key is due its own interval after its last download. A try that failed left
// that time as it was, so the key stayed due and the next try followed at once,
// for as long as the trouble lasted: a computer without internet asked hundreds
// of times a second, one with a deleted key as fast as the server answered. Now
// a failed try is followed by a pause that grows, as for the generation's
// downloads (generation.ts). And two keys with different intervals each count
// their own: with the shorter one applied to both, the timer ran for nothing.
//
// Electron-free: the keys, the clock and the timer come from the caller.

import { GENERATION_RETRY_MS } from "./generation";

export interface PlannedKey {
  id: string;
  /** When it was last downloaded, epoch milliseconds; undefined: never. */
  lastUpdated?: number;
  intervalMinutes: number;
}

/** The timer looks again at least this often: a longer wait than Node's 24 days would be none at all. */
const LONGEST_WAIT_MS = 3_600_000;

export class RefreshPlan {
  private readonly failures = new Map<string, { count: number; at: number; pauseMs: number }>();

  /**
   * When [key] is due. A time later than now was written with a wrong clock
   * (a flat battery, another system on the same computer) that has been set
   * right since: it holds nothing back.
   */
  private dueAt(key: PlannedKey, now: number): number {
    const lastUpdated = key.lastUpdated ?? 0;
    const failure = this.failures.get(key.id);
    return Math.max(
      lastUpdated > now ? 0 : lastUpdated + key.intervalMinutes * 60_000,
      failure === undefined || failure.at > now ? 0 : failure.at + failure.pauseMs,
    );
  }

  isDue(key: PlannedKey, now: number): boolean {
    return this.dueAt(key, now) <= now;
  }

  /** How long until the next look; null: no key refreshes itself. */
  wait(keys: readonly PlannedKey[], now: number): number | null {
    if (keys.length === 0) {
      return null;
    }
    const next = Math.min(...keys.map((key) => this.dueAt(key, now)));
    return Math.min(Math.max(0, next - now), LONGEST_WAIT_MS);
  }

  failed(id: string, now: number): void {
    const count = this.failures.get(id)?.count ?? 0;
    const pauseMs = GENERATION_RETRY_MS[Math.min(count, GENERATION_RETRY_MS.length - 1)];
    this.failures.set(id, { count: count + 1, at: now, pauseMs });
  }

  /** The key came, by whatever way: its interval counts again. */
  came(id: string): void {
    this.failures.delete(id);
  }
}
