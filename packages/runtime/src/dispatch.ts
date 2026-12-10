// dispatch() — the I/O half of execution, counterpart to plan().
//
// plan() answered "where should each unit go". dispatch() answers "how do I tell them",
// and it is where the capability-tier branch lives:
//
//   intent-tier unit accepting this verb  → publish the Command as-is; the unit's own
//                                           edge AI resolves it
//   everything else                       → publish the resolved waypoint
//
// Every v1 unit is waypoint-tier, so the intent branch is nearly dead code today. It
// exists now because the command stays intent-shaped on the wire, which makes a future
// tier-1 vehicle a new branch rather than a new protocol.

import {
  ARDUPILOT_MODES, HALT_MODE, LAND_MODE, unsupportedReason,
  type Command, type UnitTarget, type VehicleClass, type WorldState,
} from "@scdrone/commands";
import type { Publisher } from "./mqttClient.js";
import { commandTopic, type UnitRecord } from "./registry.js";

export type DispatchConfig = { commandPrefix: string };

export type DispatchResult = {
  published: Array<{ unitId: string; topic: string }>;
  failed: Array<{ unitId: string; topic: string; error: string }>;
};

/** ArduCopter flight modes used to express verbs that are mode changes, not positions. */
export const MODE_FOR_VERB: Partial<Record<Command["verb"], string>> = {
  land: LAND_MODE.multicopter,
  halt: HALT_MODE.multicopter,
};

/**
 * A mode change, for this kind of vehicle. Copters send names, which the bridge resolves
 * through its copter table (dispatch.test keeps the two in step). Rovers and planes send
 * the number: the bridge's table is copter-only, and a copter name resolved for a plane
 * is a different mode — GUIDED (4) is ArduPlane's ACRO, BRAKE (17) its QSTABILIZE.
 */
function modePayload(cls: VehicleClass, name: string): Record<string, unknown> {
  if (cls === "multicopter") return { mode: name };
  const n = (ARDUPILOT_MODES[cls] as Record<string, number>)[name];
  if (n == null) throw new Error(`no ${name} mode for a ${cls}`);
  return { custom_mode: n };
}

/** The mode a verb maps to on this vehicle, or null when the verb is not a mode change. */
function modeFor(verb: Command["verb"], cls: VehicleClass): string | null {
  if (verb === "halt") return HALT_MODE[cls];
  if (verb === "land") return (LAND_MODE as Partial<Record<VehicleClass, string>>)[cls] ?? null;
  return null;
}

/**
 * Delay between ARM and NAV_TAKEOFF. ArduPilot needs a moment to latch the armed state
 * before it will accept a takeoff; sending both in the same tick reliably produces
 * `COMMAND_ACK NAV_TAKEOFF → FAILED`. 450 ms is the value the predecessor project
 * settled on after SITL testing (MQTT_SWARM_AFTER_ARM_MS).
 */
const AFTER_ARM_MS = Number(process.env.SCDRONE_AFTER_ARM_MS ?? 450);

/** Delay between the GUIDED mode change and ARM, for the mode to latch on the heartbeat. */
const AFTER_MODE_MS = Number(process.env.SCDRONE_AFTER_MODE_MS ?? 400);

/** Below this an aircraft is treated as on the ground, where a goto would launch it. */
const TURN_IN_PLACE_MIN_ALT_M = 3;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function dispatch(
  command: Command,
  targets: readonly UnitTarget[],
  units: readonly UnitRecord[],
  publisher: Publisher,
  config: DispatchConfig,
  /** Where units are now. Only needed to turn a waypoint-tier unit in place (look_at). */
  world?: WorldState,
): Promise<DispatchResult> {
  const byId = new Map(units.map((u) => [u.id, u]));
  const now = new Map((world?.units ?? []).map((u) => [u.id, u]));
  const result: DispatchResult = { published: [], failed: [] };

  for (const t0 of targets) {
    const unit = byId.get(t0.unitId);
    if (!unit) throw new Error(`unregistered_unit: ${t0.unitId} has no registry entry`);

    // A heading with no destination — look_at — on an autopilot that only takes
    // positions. Expressed as "hold where you are, facing this way". The predecessor sent
    // nothing at all here, so look_at was silently a no-op on every real aircraft.
    let t = t0;
    if (!t0.at && t0.facingDeg != null && unit.tier.tier === "waypoint") {
      const here = now.get(t0.unitId);
      if (!here?.position) {
        result.failed.push({ unitId: t0.unitId, topic: "", error: `no_position: cannot turn ${t0.unitId} in place` });
        continue;
      }
      // A goto to a grounded aircraft is a takeoff in the bridge. Turning to look at
      // something must never launch the aircraft.
      if (here.altRelM < TURN_IN_PLACE_MIN_ALT_M) {
        result.failed.push({ unitId: t0.unitId, topic: "", error: `on_ground: ${t0.unitId} must be airborne to turn` });
        continue;
      }
      t = { ...t0, at: here.position };
    }

    const steps = stepsFor(command, t, unit, config);
    // A verb that neither moves the unit nor changes its mode (look_at on a
    // waypoint-tier unit) has nothing to send. Not an error — just no traffic.
    if (steps.length === 0) continue;

    for (const [i, step] of steps.entries()) {
      try {
        await publisher.publishJson(step.topic, step.payload);
        result.published.push({ unitId: t.unitId, topic: step.topic });
      } catch (err) {
        result.failed.push({
          unitId: t.unitId,
          topic: step.topic,
          // One unreachable vehicle must not ground the rest of the group.
          error: err instanceof Error ? err.message : String(err),
        });
        // Abandon this unit's remaining steps: a takeoff whose ARM never landed would
        // only earn a FAILED ack from the vehicle.
        break;
      }
      if (step.delayAfterMs && i < steps.length - 1) await sleep(step.delayAfterMs);
    }
  }

  return result;
}

type Step = { topic: string; payload: Record<string, unknown>; delayAfterMs?: number };

function stepsFor(
  command: Command,
  t: UnitTarget,
  unit: UnitRecord,
  config: DispatchConfig,
): Step[] {
  // ── Tier branch ──
  if (unit.tier.tier === "intent" && unit.tier.verbs.includes(command.verb)) {
    // Published as-is so the unit's own edge AI resolves it — no coordinates on the
    // wire, and no ARM: its onboard autonomy owns the whole sequence. `units` is
    // dropped deliberately, since the topic already addresses this aircraft and
    // forwarding the list would hand every airframe the ids of its peers.
    // Destructure it away rather than assigning undefined — a spread with an
    // undefined-valued key still leaves that key present on the object; only
    // JSON.stringify (not e.g. this fake Publisher) would later drop it.
    const { units: _units, ...rest } = command;
    return [{
      topic: commandTopic(config.commandPrefix, unit.sysid, "intent"),
      payload: rest,
    }];
  }

  const mode = modeFor(command.verb, unit.vehicleClass);
  if (mode) {
    return [{
      topic: commandTopic(config.commandPrefix, unit.sysid, "mode"),
      payload: modePayload(unit.vehicleClass, mode),
    }];
  }
  // check() refuses verbs a vehicle cannot do (a rover told to land); if one arrives
  // anyway, nothing is sent rather than the copter's version of it.
  if (command.verb === "land" || unsupportedReason(command, unit.vehicleClass)) return [];

  if (command.verb === "takeoff") {
    // GUIDED, then ARM, then TAKEOFF. The bridge's takeoff handler waits for the armed
    // flag but never sets it — sequencing that is the caller's job, and this is the
    // caller. GUIDED leads because a just-landed aircraft is still in LAND, which
    // ArduPilot refuses to arm in ("Arm: Land mode not armable").
    return [
      {
        topic: commandTopic(config.commandPrefix, unit.sysid, "mode"),
        payload: modePayload(unit.vehicleClass, "GUIDED"),
        delayAfterMs: AFTER_MODE_MS,
      },
      {
        topic: commandTopic(config.commandPrefix, unit.sysid, "arm"),
        payload: { arm: true },
        delayAfterMs: AFTER_ARM_MS,
      },
      {
        topic: commandTopic(config.commandPrefix, unit.sysid, "takeoff"),
        payload: { alt_rel_m: t.altRelM ?? command.alt },
      },
    ];
  }

  if (!t.at) return [];

  const payload: Record<string, unknown> = { lat: t.at.lat, lng: t.at.lng };
  if (t.altRelM != null) payload.alt_rel_m = t.altRelM;
  if (t.facingDeg != null) payload.yaw_deg = t.facingDeg;

  return [{ topic: commandTopic(config.commandPrefix, unit.sysid, "goto"), payload }];
}
