// What each kind of vehicle can be told to do, and how ArduPilot spells it.
//
// The nine verbs were written for multicopters. A rover cannot take off; a fixed-wing
// aircraft cannot stop in mid-air, turn in place, or hold a formation slot. Sent anyway,
// they either do nothing useful or — worse — something else: ArduPilot numbers its modes
// per vehicle, so the copter's BRAKE (17) is a quadplane's QSTABILIZE and the copter's
// GUIDED (4) is a plane's ACRO. This file is the one place that knows the difference.
//
// Unsupported verbs are refused by check() with a reason, like any other hard limit, so
// an agent or a voice order learns why instead of watching nothing happen.

import { VERBS, type Command } from "./command.js";
import type { VehicleClass } from "./formationGeometry.js";
import { canDo } from "./roles.js";

type Verb = Command["verb"];

/** How to name a class to an operator. */
export const VEHICLE_LABEL: Record<VehicleClass, string> = {
  multicopter: "multicopter",
  rover: "ground vehicle",
  fixed_wing: "fixed-wing aircraft",
};

const ALL: ReadonlySet<Verb> = new Set(VERBS);

/** Why a class cannot do a verb. Absent means it can. */
const CANNOT: Record<VehicleClass, Partial<Record<Verb, string>>> = {
  multicopter: {},
  rover: {
    takeoff: "ground vehicles do not take off",
    land: "ground vehicles do not land — halt stops one",
  },
  fixed_wing: {
    form_up: "fixed-wing aircraft cannot hold a formation slot — they cannot stop",
    follow: "fixed-wing aircraft cannot hold station on another aircraft",
    look_at: "fixed-wing aircraft cannot turn in place",
    survey: "fixed-wing aircraft cannot fly survey lanes yet — they need turn-aware planning",
  },
};

/** The verbs each class accepts. */
export const SUPPORTED_VERBS: Record<VehicleClass, ReadonlySet<Verb>> = {
  multicopter: ALL,
  rover: new Set(VERBS.filter((v) => !CANNOT.rover[v])),
  fixed_wing: new Set(VERBS.filter((v) => !CANNOT.fixed_wing[v])),
};

/** The tightest circle each class can fly. A plane at cruise speed needs room to turn. */
export const ORBIT_MIN_RADIUS_M: Record<VehicleClass, number> = {
  multicopter: 0,
  rover: 0,
  fixed_wing: 80,
};

/**
 * Why this unit cannot carry out `command`, or null if it can. `loadout` matters only to
 * abilities that need equipment; leave it out where only the vehicle class is known.
 */
export function unsupportedReason(command: Command, vehicleClass: VehicleClass, loadout?: readonly string[]): string | null {
  const why = CANNOT[vehicleClass][command.verb];
  if (why) return why;
  if (command.verb === "survey" && loadout && !canDo("survey", loadout)) {
    return "surveying needs a camera, thermal camera or lidar in its loadout";
  }
  if (command.verb === "orbit" && command.radius < ORBIT_MIN_RADIUS_M[vehicleClass]) {
    return `a ${VEHICLE_LABEL[vehicleClass]} needs an orbit radius of at least ${ORBIT_MIN_RADIUS_M[vehicleClass]} m, asked for ${command.radius} m`;
  }
  return null;
}

/**
 * ArduPilot custom_mode numbers, per vehicle, for the modes scdrone commands. From the
 * ArduCopter, ArduRover and ArduPlane mode enums — they are not interchangeable.
 */
export const ARDUPILOT_MODES = {
  multicopter: { GUIDED: 4, LOITER: 5, RTL: 6, LAND: 9, BRAKE: 17 },
  rover: { HOLD: 4, RTL: 11, GUIDED: 15 },
  fixed_wing: { RTL: 11, LOITER: 12, TAKEOFF: 13, GUIDED: 15 },
} as const satisfies Record<VehicleClass, Record<string, number>>;

/** How each class carries out halt: stop and hold, or — for a plane — circle where it is. */
export const HALT_MODE = { multicopter: "BRAKE", rover: "HOLD", fixed_wing: "LOITER" } as const;

/**
 * How each class carries out land. A plane cannot land where it is: RTL flies it home
 * to land (ArduPlane lands on RTL with RTL_AUTOLAND; a quadplane with Q_RTL_MODE).
 */
export const LAND_MODE = { multicopter: "LAND", fixed_wing: "RTL" } as const;

/**
 * The modes this platform flies each class in — what the battery watchdog may override.
 * Any other mode means the vehicle is already recovering, or someone on a radio has it.
 * A rover in HOLD is already stopped, which is as safe as a rover gets.
 */
export const PLATFORM_MODES: Record<VehicleClass, ReadonlySet<string>> = {
  multicopter: new Set(["GUIDED", "BRAKE"]),
  rover: new Set(["GUIDED"]),
  fixed_wing: new Set(["GUIDED", "LOITER"]),
};

/** What the watchdog does with a vehicle low on battery: bring it down, or stop it. */
export const RECOVERY_VERB: Record<VehicleClass, "land" | "halt"> = {
  multicopter: "land",
  rover: "halt",
  fixed_wing: "land",
};
