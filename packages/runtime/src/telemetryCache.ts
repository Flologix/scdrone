// Live telemetry, keyed by MAVLink sysid.
//
// A plain class rather than a module singleton: tests construct one, the process
// constructs one. No hidden global state, and no clock — callers pass `nowMs`, which
// keeps every staleness decision reproducible.

import type { TelemetrySample } from "@scdrone/commands";

export class TelemetryCache {
  readonly #samples = new Map<number, TelemetrySample>();

  /**
   * Store a sample. Out-of-order samples are discarded: UDP telemetry can arrive
   * reordered, and applying a stale one would move a unit backwards — feeding the
   * planner a position the vehicle has already left.
   */
  put(sysid: number, sample: TelemetrySample): void {
    const prev = this.#samples.get(sysid);
    if (prev && prev.receivedAt > sample.receivedAt) return;
    this.#samples.set(sysid, sample);
  }

  get(sysid: number): TelemetrySample | null {
    return this.#samples.get(sysid) ?? null;
  }

  /** The sample only if it is newer than `maxAgeMs`; otherwise null. */
  getFresh(sysid: number, nowMs: number, maxAgeMs: number): TelemetrySample | null {
    const s = this.#samples.get(sysid);
    if (!s) return null;
    return nowMs - s.receivedAt <= maxAgeMs ? s : null;
  }

  /** Milliseconds since the last sample for this sysid, or null if never seen. */
  ageOf(sysid: number, nowMs: number): number | null {
    const s = this.#samples.get(sysid);
    return s ? nowMs - s.receivedAt : null;
  }

  sysids(): number[] {
    return [...this.#samples.keys()];
  }

  clear(): void {
    this.#samples.clear();
  }
}
