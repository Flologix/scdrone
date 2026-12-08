import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { dispatch, MODE_FOR_VERB } from "./dispatch.js";
import type { Publisher } from "./mqttClient.js";
import type { UnitRecord } from "./registry.js";
import type { Command, UnitTarget, WorldState } from "@scdrone/commands";

function recorder(opts: { failOn?: string } = {}) {
  const sent: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const pub: Publisher = {
    isConnected: () => true,
    async publishJson(topic, payload) {
      if (opts.failOn && topic.includes(opts.failOn)) throw new Error("broker refused");
      sent.push({ topic, payload: payload as Record<string, unknown> });
    },
  };
  return { pub, sent };
}

const wp = (id: string, sysid: number): UnitRecord => ({
  id, name: `U${sysid}`, vehicleClass: "multicopter", tier: { tier: "waypoint" }, sysid,
});
const intent = (id: string, sysid: number, verbs: string[]): UnitRecord => ({
  id, name: `I${sysid}`, vehicleClass: "multicopter", tier: { tier: "intent", verbs }, sysid,
});

const target = (unitId: string, lat: number | null, alt: number | null = null): UnitTarget => ({
  unitId, at: lat == null ? null : { lat, lng: -75 }, altRelM: alt, facingDeg: null,
});

const CFG = { commandPrefix: "gcs/commands" };
const GOTO: Command = { verb: "goto", units: ["a"], at: { lat: 45, lng: -75 } };

describe("waypoint tier", () => {
  test("publishes one goto per target", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45), target("b", 46)], [wp("a", 1), wp("b", 2)], pub, CFG);
    expect(sent.map((s) => s.topic)).toEqual([
      "gcs/commands/drone/1/goto",
      "gcs/commands/drone/2/goto",
    ]);
  });

  test("carries coordinates and altitude into the payload", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45, 30)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.payload).toMatchObject({ lat: 45, lng: -75, alt_rel_m: 30 });
  });

  test("omits altitude when the target leaves it unchanged", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45, null)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.payload).not.toHaveProperty("alt_rel_m");
  });

  test("sends yaw when the target specifies a facing", async () => {
    const { pub, sent } = recorder();
    const t: UnitTarget = { unitId: "a", at: { lat: 45, lng: -75 }, altRelM: null, facingDeg: 90 };
    await dispatch(GOTO, [t], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.payload).toMatchObject({ yaw_deg: 90 });
  });

  test("routes takeoff to the takeoff topic, not goto", async () => {
    // Takeoff now arms first (see "takeoff arms first" below), so the takeoff message
    // itself is the last one sent, not the first.
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "takeoff", units: ["a"], alt: 20 };
    await dispatch(cmd, [target("a", 45, 20)], [wp("a", 1)], pub, CFG);
    expect(sent.at(-1)!.topic).toBe("gcs/commands/drone/1/takeoff");
    expect(sent.at(-1)!.payload).toMatchObject({ alt_rel_m: 20 });
  });

  test("routes land to a mode change", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "land", units: ["a"] };
    await dispatch(cmd, [target("a", 45, 0)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/mode");
    expect(sent[0]!.payload).toMatchObject({ mode: "LAND" });
  });

  test("routes halt to a BRAKE mode change", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "halt", units: ["a"] };
    await dispatch(cmd, [target("a", 45)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/mode");
    expect(sent[0]!.payload).toMatchObject({ mode: "BRAKE" });
  });

  test("publishes nothing for a target with neither destination nor heading", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "look_at", units: ["a"], at: { lat: 45, lng: -75 } };
    await dispatch(cmd, [target("a", null)], [wp("a", 1)], pub, CFG);
    expect(sent).toHaveLength(0);
  });

  test("turns an airborne waypoint unit in place for look_at", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "look_at", units: ["a"], at: { lat: 45, lng: -75 } };
    const t = { unitId: "a", at: null, altRelM: null, facingDeg: 245 };
    const world = worldWith({ id: "a", lat: 45.1, lng: -75.1, altRelM: 20 });
    const r = await dispatch(cmd, [t], [wp("a", 1)], pub, CFG, world);
    expect(r.failed).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/goto");
    // Holds its own position, does not change altitude, turns.
    expect(sent[0]!.payload).toEqual({ lat: 45.1, lng: -75.1, yaw_deg: 245 });
  });

  test("never turns a grounded unit in place, because a goto would launch it", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "look_at", units: ["a"], at: { lat: 45, lng: -75 } };
    const t = { unitId: "a", at: null, altRelM: null, facingDeg: 245 };
    const world = worldWith({ id: "a", lat: 45.1, lng: -75.1, altRelM: 0.2 });
    const r = await dispatch(cmd, [t], [wp("a", 1)], pub, CFG, world);
    expect(sent).toHaveLength(0);
    expect(r.failed[0]!.error).toMatch(/on_ground/);
  });
});

describe("intent tier", () => {
  test("passes the command through untouched when the unit accepts the verb", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45)], [intent("a", 1, ["goto"])], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/intent");
    expect(sent[0]!.payload).toMatchObject({ verb: "goto" });
    // The whole point: no resolved coordinates on the wire for an intent unit.
    expect(sent[0]!.payload).not.toHaveProperty("alt_rel_m");
  });

  test("does not leak the unit list to the vehicle", async () => {
    // The topic already addresses this aircraft, and scdrone's internal UUIDs mean
    // nothing to it. Including `units` would hand every airframe the ids of its peers.
    const { pub, sent } = recorder();
    const multi: Command = { verb: "goto", units: ["a", "b", "c"], at: { lat: 45, lng: -75 } };
    await dispatch(multi, [target("a", 45)], [intent("a", 1, ["goto"])], pub, CFG);
    expect(sent[0]!.payload).not.toHaveProperty("units");
  });

  test("falls back to resolved waypoints when the unit does not accept the verb", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45)], [intent("a", 1, ["orbit"])], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/goto");
    expect(sent[0]!.payload).toMatchObject({ lat: 45 });
  });
});

describe("results and failures", () => {
  test("reports one result per unit with its topic", async () => {
    const { pub } = recorder();
    const r = await dispatch(GOTO, [target("a", 45), target("b", 46)], [wp("a", 1), wp("b", 2)], pub, CFG);
    expect(r.published).toHaveLength(2);
    expect(r.failed).toHaveLength(0);
    expect(r.published[0]).toMatchObject({ unitId: "a", topic: "gcs/commands/drone/1/goto" });
  });

  test("a failed publish is recorded without aborting the rest", async () => {
    // One unreachable vehicle must not ground the whole group.
    const { pub } = recorder({ failOn: "/1/" });
    const r = await dispatch(GOTO, [target("a", 45), target("b", 46)], [wp("a", 1), wp("b", 2)], pub, CFG);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.unitId).toBe("a");
    expect(r.published).toHaveLength(1);
    expect(r.published[0]!.unitId).toBe("b");
  });

  test("throws when a target names a unit absent from the registry", async () => {
    const { pub } = recorder();
    await expect(dispatch(GOTO, [target("ghost", 45)], [wp("a", 1)], pub, CFG)).rejects.toThrow(
      /unregistered_unit: ghost/,
    );
  });
});

describe("takeoff arms first", () => {
  test("publishes GUIDED, then ARM, then TAKEOFF, in that order", async () => {
    // ArduPilot will not climb while disarmed, and the bridge's takeoff handler only
    // waits for the armed flag — it never sends ARM itself. Sequencing that is the
    // caller's job, which is here.
    //
    // GUIDED comes before ARM because an aircraft that has just landed is still in LAND,
    // and ArduPilot refuses to arm in it ("Arm: Land mode not armable"). Measured in SITL:
    // the second takeoff of every session failed this way.
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "takeoff", units: ["a"], alt: 20 };
    await dispatch(cmd, [target("a", 45, 20)], [wp("a", 1)], pub, CFG);
    expect(sent.map((s) => s.topic)).toEqual([
      "gcs/commands/drone/1/mode",
      "gcs/commands/drone/1/arm",
      "gcs/commands/drone/1/takeoff",
    ]);
    expect(sent[0]!.payload).toMatchObject({ mode: "GUIDED" });
    expect(sent[1]!.payload).toMatchObject({ arm: true });
    expect(sent[2]!.payload).toMatchObject({ alt_rel_m: 20 });
  });

  test("arms every unit in a multi-unit takeoff", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "takeoff", units: ["a", "b"], alt: 20 };
    await dispatch(cmd, [target("a", 45, 20), target("b", 46, 20)], [wp("a", 1), wp("b", 2)], pub, CFG);
    expect(sent.map((s) => s.topic)).toEqual([
      "gcs/commands/drone/1/mode",
      "gcs/commands/drone/1/arm",
      "gcs/commands/drone/1/takeoff",
      "gcs/commands/drone/2/mode",
      "gcs/commands/drone/2/arm",
      "gcs/commands/drone/2/takeoff",
    ]);
  });

  test("no other verb publishes an arm", async () => {
    for (const cmd of [
      GOTO,
      { verb: "land", units: ["a"] } as Command,
      { verb: "halt", units: ["a"] } as Command,
    ]) {
      const { pub, sent } = recorder();
      await dispatch(cmd, [target("a", 45)], [wp("a", 1)], pub, CFG);
      expect(sent.some((s) => s.topic.endsWith("/arm"))).toBe(false);
    }
  });

  test("a failed ARM is recorded and the takeoff is not attempted", async () => {
    // Publishing a takeoff the vehicle cannot honour just produces a FAILED ack.
    const { pub } = recorder({ failOn: "/arm" });
    const cmd: Command = { verb: "takeoff", units: ["a"], alt: 20 };
    const r = await dispatch(cmd, [target("a", 45, 20)], [wp("a", 1)], pub, CFG);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.topic).toBe("gcs/commands/drone/1/arm");
    // GUIDED went out before the ARM failed; the takeoff must not follow it.
    expect(r.published.map((p) => p.topic)).not.toContain("gcs/commands/drone/1/takeoff");
  });

  test("an intent-tier unit that accepts takeoff is not armed separately", async () => {
    // Its onboard autonomy owns the whole sequence.
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "takeoff", units: ["a"], alt: 20 };
    await dispatch(cmd, [target("a", 45, 20)], [intent("a", 1, ["takeoff"])], pub, CFG);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/intent");
  });
});

function worldWith(u: { id: string; lat: number; lng: number; altRelM: number }): WorldState {
  return {
    nowMs: 0,
    units: [{
      id: u.id, name: u.id, vehicleClass: "multicopter", tier: { tier: "waypoint" },
      position: { lat: u.lat, lng: u.lng }, altRelM: u.altRelM, velocity: { e: 0, n: 0, u: 0 },
      batteryPct: 90, armed: true, lastTelemetryAt: 0,
    }],
  };
}

describe("modes the bridge can resolve", () => {
  // The bridge drops a mode it does not know with a log line and nothing else. BRAKE was
  // missing from its table, so halt silently did nothing on every aircraft. This reads
  // the bridge's own table so the two cannot drift apart again.
  const bridge = readFileSync(new URL("../../bridge/src/bridge.js", import.meta.url), "utf8");
  const table = bridge.slice(bridge.indexOf("const COPTER_MODES = {"), bridge.indexOf("};", bridge.indexOf("const COPTER_MODES = {")));
  const known = new Set([...table.matchAll(/^\s*([A-Z_]+):\s*\d+/gm)].map((m) => m[1]));

  test("every mode dispatch sends is in the bridge's table", () => {
    for (const mode of [...Object.values(MODE_FOR_VERB), "GUIDED"]) {
      expect(known, `bridge cannot resolve mode ${mode}`).toContain(mode);
    }
  });
});

describe("vehicle types", () => {
  const as = (vehicleClass: UnitRecord["vehicleClass"]): UnitRecord => ({ ...wp("v", 7), vehicleClass });
  const send = async (command: Command, unit: UnitRecord, t: UnitTarget = target("v", 45, 20)) => {
    const { pub, sent } = recorder();
    await dispatch(command, [t], [unit], pub, { commandPrefix: "gcs/commands" });
    return sent;
  };

  test("halt and land use each vehicle's own mode numbers", async () => {
    expect((await send({ verb: "halt", units: ["v"] }, as("rover")))[0]!.payload).toEqual({ custom_mode: 4 });       // HOLD
    expect((await send({ verb: "halt", units: ["v"] }, as("fixed_wing")))[0]!.payload).toEqual({ custom_mode: 12 }); // LOITER
    expect((await send({ verb: "land", units: ["v"] }, as("fixed_wing")))[0]!.payload).toEqual({ custom_mode: 11 }); // RTL
    expect((await send({ verb: "halt", units: ["v"] }, as("multicopter")))[0]!.payload).toEqual({ mode: "BRAKE" });
  });

  test("a plane's takeoff asks for the plane's GUIDED (15), never the copter's (4 — ArduPlane's ACRO)", async () => {
    const sent = await send({ verb: "takeoff", units: ["v"], alt: 40 }, as("fixed_wing"));
    expect(sent[0]).toMatchObject({ topic: "gcs/commands/drone/7/mode", payload: { custom_mode: 15 } });
  });

  test("what a vehicle cannot do sends nothing at all", async () => {
    expect(await send({ verb: "land", units: ["v"] }, as("rover"))).toEqual([]);
    expect(await send({ verb: "takeoff", units: ["v"], alt: 20 }, as("rover"))).toEqual([]);
    expect(await send({ verb: "look_at", units: ["v"], at: { lat: 45, lng: -75 } }, as("fixed_wing"))).toEqual([]);
  });

  test("no rover or plane is ever sent a copter mode name, whatever the verb", async () => {
    const commands: Command[] = [
      { verb: "halt", units: ["v"] }, { verb: "land", units: ["v"] }, { verb: "takeoff", units: ["v"], alt: 30 },
      { verb: "goto", units: ["v"], at: { lat: 45, lng: -75 } }, { verb: "move", units: ["v"], bearingDeg: 90, distanceM: 50 },
      { verb: "orbit", units: ["v"], around: { lat: 45, lng: -75 }, radius: 100 },
    ];
    for (const cls of ["rover", "fixed_wing"] as const) {
      for (const c of commands) {
        for (const m of await send(c, as(cls))) {
          expect(m.payload, `${cls} ${c.verb}`).not.toHaveProperty("mode");
        }
      }
    }
  });
});
