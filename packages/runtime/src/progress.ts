// What an order has achieved so far, per unit — the pure half of order tracking.
//
// executeOrder() answers "was it allowed, and did it go out". This answers the question
// a supervisor (or an MCP client) actually has next: "and did the aircraft do it?" It is
// decided by code from telemetry, never by asking a model — the commander runtime's
// measured weakness was exactly that a model cannot judge when an objective is met.

import type { Command, UnitTarget } from "@scdrone/commands";
import { distanceMeters } from "@scdrone/commands";
import type { TelemetrySample } from "@scdrone/commands";

export type UnitState =
  /** Published to the bridge; nothing heard back yet. */
  | "sent"
  /** The autopilot acknowledged a command for this order. */
  | "accepted"
  /** The order's goal is met: at the target, at altitude, landed, stopped, facing. */
  | "arrived"
  /** A continuous order (orbit, follow) is established and being held; a survey is under way. */
  | "active"
  /** The autopilot refused a command for this order. */
  | "rejected"
  /** Never left the platform: the publish failed, or the unit could not be addressed. */
  | "failed"
  /** Refused by the envelope. */
  | "refused"
  /** Waiting for an operator to approve it. */
  | "queued"
  /** A later order took this unit over. */
  | "superseded"
  /** A continuous order was stopped, by a hard limit or a lost reference. */
  | "stopped"
  /** The deadline passed without the goal being met. */
  | "timeout";

/** States after which nothing further will happen for this unit under this order. */
export const TERMINAL: ReadonlySet<UnitState> = new Set([
  "arrived", "rejected", "failed", "refused", "superseded", "stopped", "timeout",
]);

/** Thresholds for "the goal is met". Generous enough for GPS noise, tight enough to mean it. */
export const ARRIVE_HORIZ_M = 3;
export const ARRIVE_ALT_M = 1.5;
export const ARRIVE_STILL_MPS = 1;
export const FACING_TOL_DEG = 12;
export const LANDED_ALT_M = 0.5;
export const STOPPED_MPS = 0.5;
/** How close to the ring or station a continuous order must get to count as established. */
export const ESTABLISHED_M = 6;

const angDiff = (a: number, b: number) => Math.abs((((a - b) % 360) + 540) % 360 - 180);

/**
 * Whether `sample` meets the goal `command` set for this unit. Returns the state the unit
 * has reached — "arrived" or "active" — or null when it has not reached it yet.
 *
 * `target` is the plan() output for this unit at order time. For orbit it is the unit's
 * initial slot on the ring, which is enough: the ring's radius is what is checked.
 */
export function goalReached(
  command: Command,
  target: UnitTarget,
  sample: TelemetrySample,
): "arrived" | "active" | null {
  const alt = sample.altRelM ?? 0;
  const speed = sample.speedMps ?? 0;

  switch (command.verb) {
    case "takeoff":
      return target.altRelM != null && Math.abs(alt - target.altRelM) <= ARRIVE_ALT_M ? "arrived" : null;

    case "land":
      return alt <= LANDED_ALT_M && !sample.armed ? "arrived" : null;

    case "halt":
      return speed <= STOPPED_MPS ? "arrived" : null;

    case "look_at":
      return target.facingDeg != null && sample.headingDeg != null &&
        angDiff(sample.headingDeg, target.facingDeg) <= FACING_TOL_DEG ? "arrived" : null;

    case "orbit": {
      const r = distanceMeters(command.around.lat, command.around.lng, sample.lat, sample.lng);
      return Math.abs(r - command.radius) <= ESTABLISHED_M ? "active" : null;
    }

    case "survey":
      // Working once it reaches the start of its first lane. The job decides the rest:
      // the Fleet marks it arrived when every lane is flown.
      return target.at && distanceMeters(target.at.lat, target.at.lng, sample.lat, sample.lng) <= ESTABLISHED_M
        ? "active" : null;

    case "follow":
      // Established once on station; the station moves with the leader afterwards, so
      // the order-time target is only the first one.
      return target.at && distanceMeters(target.at.lat, target.at.lng, sample.lat, sample.lng) <= ESTABLISHED_M
        ? "active" : null;

    case "goto":
    case "move":
    case "form_up": {
      if (!target.at) return null;
      const d = distanceMeters(target.at.lat, target.at.lng, sample.lat, sample.lng);
      const altOk = target.altRelM == null || Math.abs(alt - target.altRelM) <= ARRIVE_ALT_M;
      return d <= ARRIVE_HORIZ_M && altOk && speed <= ARRIVE_STILL_MPS ? "arrived" : null;
    }
  }
}

/** Assumed cruise for deadline purposes. Slower than ArduPilot's default so deadlines are generous. */
const DEADLINE_CRUISE_MPS = 3;

/**
 * How long a unit gets to meet the goal before the order is called timed out.
 * Distance-aware for moves, fixed for the rest.
 */
export function deadlineMs(command: Command, target: UnitTarget, from: TelemetrySample | null): number {
  switch (command.verb) {
    case "takeoff": return 60_000;
    case "land": return 120_000;
    case "halt": return 20_000;
    case "look_at": return 20_000;
    case "orbit":
    case "follow":
    case "survey":
    case "goto":
    case "move":
    case "form_up": {
      const d = target.at && from ? distanceMeters(from.lat, from.lng, target.at.lat, target.at.lng) : 0;
      return 30_000 + (d / DEADLINE_CRUISE_MPS) * 1000;
    }
  }
}

/** Autopilot commands whose acks belong to an order. Anything else (GET_HOME_POSITION
 *  polling, for one) is the bridge's own housekeeping and must not fail an order. */
export const ORDER_ACK_COMMANDS: ReadonlySet<string> = new Set([
  "COMPONENT_ARM_DISARM", "DO_SET_MODE", "NAV_TAKEOFF", "NAV_LAND", "DO_REPOSITION", "CONDITION_YAW",
]);

/** MAV_RESULT values that are not a refusal. */
const ACK_OK: ReadonlySet<string> = new Set(["ACCEPTED", "IN_PROGRESS"]);

export function ackIsRefusal(result: string): boolean {
  return !ACK_OK.has(result);
}
