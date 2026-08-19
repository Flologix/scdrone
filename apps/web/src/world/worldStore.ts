// Live unit state for the renderer. Deliberately NOT React state.
//
// Telemetry arrives around 10 Hz; the canvas draws at 60. Routing every sample through
// React would mean sixty reconciliations a second for data no component reads — which
// is exactly the mistake that made the predecessor's map slow. The rAF loop reads this
// store directly and React only subscribes for chrome.

import type { TelemetrySample } from "@scdrone/commands";

const EARTH_RADIUS_M = 6_371_000;
const DEG = Math.PI / 180;
const M_PER_DEG_LAT = EARTH_RADIUS_M * DEG;

/**
 * How far ahead of the last report we are willing to extrapolate.
 *
 * Beyond this the aircraft may have turned, stopped, or landed, and a marker gliding
 * confidently across the map is worse than one frozen where it was genuinely last seen.
 * Two seconds covers ~20 telemetry intervals at 10 Hz — generous for a dropped packet,
 * short enough that a real dropout is visible as a stopped unit.
 */
export const RECKON_LIMIT_MS = 2_000;

/** Telemetry older than this marks the unit stale in the UI. */
export const STALE_MS = 10_000;

export type LatLng = { lat: number; lng: number };

export class WorldStore {
  readonly #samples = new Map<number, TelemetrySample>();

  /** Store a sample. Out-of-order arrivals are discarded — UDP telemetry can reorder,
   *  and applying a stale one would move a unit backwards. */
  ingest(sysid: number, s: TelemetrySample): void {
    const prev = this.#samples.get(sysid);
    if (prev && prev.receivedAt > s.receivedAt) return;
    this.#samples.set(sysid, s);
  }

  get(sysid: number): TelemetrySample | null {
    return this.#samples.get(sysid) ?? null;
  }

  sysids(): number[] {
    return [...this.#samples.keys()];
  }

  ageOf(sysid: number, nowMs: number): number | null {
    const s = this.#samples.get(sysid);
    return s ? nowMs - s.receivedAt : null;
  }

  isStale(sysid: number, nowMs: number): boolean {
    const age = this.ageOf(sysid, nowMs);
    return age == null || age > STALE_MS;
  }

  /**
   * Where to draw this unit right now: its last reported position advanced along its
   * velocity vector. This is what turns 10 Hz telemetry into 60 fps motion that is also
   * correct — `p + v·Δt` is where the aircraft actually is between reports, not a guess
   * interpolated between two stale samples.
   */
  renderPosition(sysid: number, nowMs: number): LatLng | null {
    const s = this.#samples.get(sysid);
    if (!s) return null;
    const v = s.velocityENU;
    if (!v) return { lat: s.lat, lng: s.lng };

    const dt = Math.min(Math.max(0, nowMs - s.receivedAt), RECKON_LIMIT_MS) / 1000;
    if (dt === 0) return { lat: s.lat, lng: s.lng };

    const mPerDegLng = M_PER_DEG_LAT * Math.cos(s.lat * DEG);
    return {
      lat: s.lat + (v.n * dt) / M_PER_DEG_LAT,
      lng: s.lng + (v.e * dt) / mPerDegLng,
    };
  }

  clear(): void {
    this.#samples.clear();
  }
}
