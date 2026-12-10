// The command vocabulary — scdrone's orchestration protocol.
//
// Three rules govern this type, and they are the reason the system has exactly one
// execution path:
//
//   1. Every command names its units explicitly. There is no ambient "current
//      selection", so a mouse gesture and an LLM tool call are indistinguishable to
//      everything downstream.
//   2. Commands carry symbols, never computed geometry. `form_up` carries a shape name;
//      the planner computes slots. A model cannot emit a slot coordinate because no
//      field accepts one.
//   3. Derived values are not parameters. Bearing comes from centroid→target; spacing
//      comes from vehicle class. Every parameter removed is a hallucination surface
//      removed.

import type { FormationId } from "./formations.js";
import type { AgentId, Bearing, LatLng, Meters, OrderId, UnitId } from "./types.js";

export const VERBS = [
  "goto",
  "move",
  "form_up",
  "takeoff",
  "land",
  "halt",
  "orbit",
  "follow",
  "look_at",
  "survey",
] as const;

export type Verb = (typeof VERBS)[number];

const VERB_SET = new Set<string>(VERBS);

export function isVerb(s: string): s is Verb {
  return VERB_SET.has(s);
}

export type Command =
  /** Fly to a point, preserving current relative arrangement. */
  | { verb: "goto"; units: readonly UnitId[]; at: LatLng; alt?: Meters }
  /**
   * Move a distance along a bearing from where the group is now, preserving arrangement.
   *
   * This is `goto` expressed symbolically, and it exists because of Rule 2. A language
   * model asked for "80 m north" cannot reliably produce the resulting latitude — measured
   * against a 7B, it emitted 10 m regardless of the distance asked for and got the
   * hemisphere sign wrong half the time. Bearing and distance are lifted straight out of
   * the objective with no arithmetic, and `plan()` does the geodesy it already does
   * correctly. The mouse still uses `goto`; it has a real coordinate to give.
   */
  | { verb: "move"; units: readonly UnitId[]; bearingDeg: Bearing; distanceM: Meters; alt?: Meters }
  /** Snap into a formation — at `at` if given, otherwise in place at the centroid. */
  | { verb: "form_up"; units: readonly UnitId[]; shape: FormationId; at?: LatLng }
  | { verb: "takeoff"; units: readonly UnitId[]; alt: Meters }
  | { verb: "land"; units: readonly UnitId[] }
  /** Stop and hold current position. */
  | { verb: "halt"; units: readonly UnitId[] }
  | { verb: "orbit"; units: readonly UnitId[]; around: LatLng; radius: Meters }
  /** Maintain station relative to another unit. */
  | { verb: "follow"; units: readonly UnitId[]; target: UnitId }
  /** Point sensors at a location without moving. */
  | { verb: "look_at"; units: readonly UnitId[]; at: LatLng }
  /**
   * Fly a zone in parallel lanes, as one job the units share (survey.ts). The zone is
   * named, never drawn by the caller; lane spacing comes from the altitude.
   */
  | { verb: "survey"; units: readonly UnitId[]; zone: string; alt?: Meters };

/** Who issued an order. Drives ownership display on the map. */
/**
 * Who an order came from. `watchdog` is the platform acting on its own — the battery
 * watchdog landing an aircraft — so the audit log never credits a pilot with it.
 */
export type Issuer = { kind: "pilot" } | { kind: "agent"; agentId: AgentId } | { kind: "watchdog" };

export type Order = {
  id: OrderId;
  command: Command;
  issuedBy: Issuer;
  /** Epoch ms. Injected by the caller — nothing in this package reads a clock. */
  issuedAt: number;
};

/** Where a single unit is being sent, and how. The planner's output. */
export type UnitTarget = {
  unitId: UnitId;
  /** Destination, or null for commands that do not move the unit (halt, look_at). */
  at: LatLng | null;
  /** Altitude above home, or null to leave unchanged. */
  altRelM: Meters | null;
  /** Heading the unit should hold on arrival, or null for travel-direction. */
  facingDeg: number | null;
};

/** The units an order applies to. Never includes a `follow` target. */
export function unitsOf(command: Command): readonly UnitId[] {
  return command.units;
}
