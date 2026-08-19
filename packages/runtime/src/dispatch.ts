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

import type { Command, UnitTarget } from "@scdrone/commands";
import type { Publisher } from "./mqttClient.js";
import { commandTopic, type UnitRecord } from "./registry.js";

export type DispatchConfig = { commandPrefix: string };

export type DispatchResult = {
  published: Array<{ unitId: string; topic: string }>;
  failed: Array<{ unitId: string; topic: string; error: string }>;
};

/** ArduPilot flight modes used to express verbs that are mode changes, not positions. */
const MODE_FOR_VERB: Partial<Record<Command["verb"], string>> = {
  land: "LAND",
  halt: "BRAKE",
};

export async function dispatch(
  command: Command,
  targets: readonly UnitTarget[],
  units: readonly UnitRecord[],
  publisher: Publisher,
  config: DispatchConfig,
): Promise<DispatchResult> {
  const byId = new Map(units.map((u) => [u.id, u]));
  const result: DispatchResult = { published: [], failed: [] };

  for (const t of targets) {
    const unit = byId.get(t.unitId);
    if (!unit) throw new Error(`unregistered_unit: ${t.unitId} has no registry entry`);

    const plan = payloadFor(command, t, unit, config);
    // A verb that neither moves the unit nor changes its mode (look_at on a
    // waypoint-tier vehicle) has nothing to send. Not an error — just no traffic.
    if (!plan) continue;

    try {
      await publisher.publishJson(plan.topic, plan.payload);
      result.published.push({ unitId: t.unitId, topic: plan.topic });
    } catch (err) {
      result.failed.push({
        unitId: t.unitId,
        topic: plan.topic,
        // One unreachable vehicle must not ground the rest of the group.
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

function payloadFor(
  command: Command,
  t: UnitTarget,
  unit: UnitRecord,
  config: DispatchConfig,
): { topic: string; payload: Record<string, unknown> } | null {
  // ── Tier branch ──
  if (unit.tier.tier === "intent" && unit.tier.verbs.includes(command.verb)) {
    // Published as-is so the unit's own edge AI resolves it — no coordinates on the
    // wire. `units` is dropped deliberately: the topic already addresses this aircraft,
    // and forwarding the list would hand every airframe the internal ids of its peers.
    // Destructure it away rather than assigning undefined — a spread with an
    // undefined-valued key still leaves that key present on the object; only
    // JSON.stringify (not e.g. this fake Publisher) would later drop it.
    const { units: _units, ...rest } = command;
    return {
      topic: commandTopic(config.commandPrefix, unit.sysid, "intent"),
      payload: rest,
    };
  }

  const mode = MODE_FOR_VERB[command.verb];
  if (mode) {
    return {
      topic: commandTopic(config.commandPrefix, unit.sysid, "mode"),
      payload: { mode },
    };
  }

  if (command.verb === "takeoff") {
    return {
      topic: commandTopic(config.commandPrefix, unit.sysid, "takeoff"),
      payload: { alt_rel_m: t.altRelM ?? command.alt },
    };
  }

  if (!t.at) return null;

  const payload: Record<string, unknown> = { lat: t.at.lat, lng: t.at.lng };
  if (t.altRelM != null) payload.alt_rel_m = t.altRelM;
  if (t.facingDeg != null) payload.yaw_deg = t.facingDeg;

  return { topic: commandTopic(config.commandPrefix, unit.sysid, "goto"), payload };
}
