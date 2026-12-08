import { describe, expect, test } from "vitest";
import { VERBS, type Command } from "./command.js";
import { DEFAULT_ENVELOPE, check, type Envelope } from "./envelope.js";
import { ARDUPILOT_MODES, HALT_MODE, LAND_MODE, PLATFORM_MODES, SUPPORTED_VERBS, unsupportedReason } from "./vehicles.js";
import type { Unit, WorldState } from "./world.js";
import { ZERO } from "./vec3.js";

const HOME = { lat: 45.4215, lng: -75.6972 };
const env: Envelope = { ...DEFAULT_ENVELOPE, home: HOME };
const unit = (id: string, vehicleClass: Unit["vehicleClass"], altRelM = 30): Unit => ({
  id, name: id, vehicleClass, tier: { tier: "waypoint" }, position: HOME, altRelM, velocity: ZERO,
  batteryPct: 90, armed: true, lastTelemetryAt: 0,
});
const order = (command: Command) => ({ id: "x", command, issuedBy: { kind: "pilot" as const }, issuedAt: 0 });

describe("what each vehicle can do", () => {
  test("a multicopter can do everything", () => {
    expect([...SUPPORTED_VERBS.multicopter].sort()).toEqual([...VERBS].sort());
  });

  test("a rover does not take off or land; a plane does not stop, turn in place, or keep formation", () => {
    expect(SUPPORTED_VERBS.rover.has("takeoff")).toBe(false);
    expect(SUPPORTED_VERBS.rover.has("land")).toBe(false);
    for (const v of ["form_up", "follow", "look_at"] as const) expect(SUPPORTED_VERBS.fixed_wing.has(v)).toBe(false);
    expect(SUPPORTED_VERBS.fixed_wing.has("halt")).toBe(true); // as LOITER
    expect(SUPPORTED_VERBS.fixed_wing.has("land")).toBe(true); // as RTL
  });

  test("every refusal says why", () => {
    for (const cls of ["rover", "fixed_wing"] as const) {
      for (const verb of VERBS) {
        if (SUPPORTED_VERBS[cls].has(verb)) continue;
        expect(unsupportedReason({ verb, units: ["a"] } as Command, cls), `${cls} ${verb}`).toMatch(/\w{8,}/);
      }
    }
  });

  test("a plane's orbit needs room to turn", () => {
    expect(unsupportedReason({ verb: "orbit", units: ["a"], around: HOME, radius: 40 }, "fixed_wing")).toMatch(/at least 80 m/);
    expect(unsupportedReason({ verb: "orbit", units: ["a"], around: HOME, radius: 120 }, "fixed_wing")).toBeNull();
    expect(unsupportedReason({ verb: "orbit", units: ["a"], around: HOME, radius: 10 }, "multicopter")).toBeNull();
  });
});

describe("mode numbers", () => {
  // The bug class this file exists for: a mode name resolved through the wrong table.
  test("every halt and land mode has a number on its own vehicle", () => {
    for (const cls of ["multicopter", "rover", "fixed_wing"] as const) {
      expect((ARDUPILOT_MODES[cls] as Record<string, number>)[HALT_MODE[cls]], `halt on ${cls}`).toBeTypeOf("number");
      const land = (LAND_MODE as Record<string, string | undefined>)[cls];
      if (land) expect((ARDUPILOT_MODES[cls] as Record<string, number>)[land], `land on ${cls}`).toBeTypeOf("number");
    }
  });

  test("GUIDED is 4 on a copter and 15 on a plane or rover — the copter's 4 is ArduPlane's ACRO", () => {
    expect(ARDUPILOT_MODES.multicopter.GUIDED).toBe(4);
    expect(ARDUPILOT_MODES.fixed_wing.GUIDED).toBe(15);
    expect(ARDUPILOT_MODES.rover.GUIDED).toBe(15);
  });

  test("the watchdog only overrides modes the platform itself flies in", () => {
    for (const cls of ["multicopter", "rover", "fixed_wing"] as const) {
      for (const m of PLATFORM_MODES[cls]) expect((ARDUPILOT_MODES[cls] as Record<string, number>)[m], `${m} on ${cls}`).toBeTypeOf("number");
    }
  });
});

describe("check() refuses what a vehicle cannot do", () => {
  const w = (u: Unit): WorldState => ({ nowMs: 0, units: [u] });

  test("a rover told to take off, or to land, is refused with the reason", () => {
    for (const c of [{ verb: "takeoff", units: ["r"], alt: 20 }, { verb: "land", units: ["r"] }] as Command[]) {
      const v = check(order(c), env, w(unit("r", "rover", 0)));
      expect(v.kind).toBe("violate");
      if (v.kind === "violate") expect(v.violations[0]).toMatchObject({ rule: "unsupported", message: expect.stringMatching(/^unsupported: r — ground vehicles/) });
    }
  });

  test("a plane told to look at something is refused; told to halt, it passes (it will circle)", () => {
    expect(check(order({ verb: "look_at", units: ["p"], at: HOME }), env, w(unit("p", "fixed_wing"))).kind).toBe("violate");
    expect(check(order({ verb: "halt", units: ["p"] }), env, w(unit("p", "fixed_wing"))).kind).toBe("pass");
  });

  test("a mixed group is refused when any member cannot do it, naming that member", () => {
    const world: WorldState = { nowMs: 0, units: [{ ...unit("c", "multicopter"), position: { lat: 45.4216, lng: -75.6972 } }, unit("r", "rover", 0)] };
    const v = check(order({ verb: "takeoff", units: ["c", "r"], alt: 20 }), env, world);
    expect(v.kind).toBe("violate");
    if (v.kind === "violate") expect(v.violations.map((x) => x.message).join()).toMatch(/r — ground vehicles do not take off/);
  });
});
