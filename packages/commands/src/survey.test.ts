import { describe, expect, test } from "vitest";
import { check, DEFAULT_ENVELOPE, type Envelope } from "./envelope.js";
import { distanceMeters, getBearing, movePoint } from "./geodesy.js";
import { plan } from "./plan.js";
import {
  laneSpacingM, pathObstruction, splitStrips, startSurvey, surveyComplete, surveyLanes, surveyProgress, surveySkip, surveyStep, surveyTargets,
  type Lane, type SurveyJob, type Zone,
} from "./survey.js";
import type { LatLng } from "./types.js";
import type { Unit, WorldState } from "./world.js";

const HOME = { lat: -35.363262, lng: 149.165237 };
const at = (north: number, east: number): LatLng => {
  const [la, lo] = movePoint(HOME.lat, HOME.lng, 0, north);
  const [lat, lng] = movePoint(la, lo, 90, east);
  return { lat, lng };
};
/** 200 m east-west by 100 m north-south, south-west corner 50 m north of home. */
const FIELD: Zone = { id: "z1", name: "North Field", polygon: [at(50, -100), at(50, 100), at(150, 100), at(150, -100)] };

/** Even-odd point-in-polygon, in degrees — fine at field scale. */
function inside(p: LatLng, poly: readonly LatLng[]): boolean {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a.lat > p.lat) !== (b.lat > p.lat) && p.lng < ((b.lng - a.lng) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lng) c = !c;
  }
  return c;
}
const mid = (l: Lane): LatLng => ({ lat: (l.a.lat + l.b.lat) / 2, lng: (l.a.lng + l.b.lng) / 2 });
const dist = (p: LatLng, q: LatLng) => distanceMeters(p.lat, p.lng, q.lat, q.lng);

function unit(id: string, position: LatLng, extra: Partial<Unit> = {}): Unit {
  return {
    id, name: id, vehicleClass: "multicopter", tier: { tier: "waypoint" }, position, altRelM: 30,
    velocity: { e: 0, n: 0, u: 0 }, batteryPct: 90, armed: true, lastTelemetryAt: 0, loadout: ["camera"], ...extra,
  };
}
const worldOf = (units: Unit[], zones: Zone[] = [FIELD]): WorldState => ({ units, zones, nowMs: 0 });

/** Fly the job by putting every unit exactly on its target, tick after tick. */
function fly(job: SurveyJob, world: WorldState, active: string[], ticks = 500, onTick?: (j: SurveyJob, t: number) => string[] | void) {
  let units = [...world.units];
  for (let t = 0; t < ticks && !surveyComplete(job); t++) {
    const next = onTick?.(job, t);
    if (next) active = next;
    const w = { ...world, units };
    const targets = new Map(surveyTargets(job, w).map((x) => [x.unitId, x.at!]));
    units = units.map((u) => (targets.has(u.id) ? { ...u, position: targets.get(u.id)! } : u));
    job = surveyStep(job, { ...world, units }, active);
    assertEachLaneOnce(job);
  }
  return job;
}

/** No lane in two queues, none queued that is done, and every lane either done or queued. */
function assertEachLaneOnce(job: SurveyJob) {
  const queued = Object.values(job.queues).flat().map((l) => l.lane);
  expect(new Set(queued).size, "a lane is queued twice").toBe(queued.length);
  for (const l of queued) expect(job.done[l], `lane ${l} is done and still queued`).toBe(false);
  const missing = job.lanes.map((_, i) => i).filter((i) => !job.done[i] && !(i in job.skipped) && !queued.includes(i));
  expect(missing, "lanes neither flown nor queued").toEqual([]);
}

describe("lanes", () => {
  test("spacing comes from the camera footprint: 12.6 m at 30 m", () => {
    expect(laneSpacingM(30)).toBeCloseTo(12.6, 1);
    expect(laneSpacingM(60)).toBeCloseTo(2 * laneSpacingM(30), 6);
  });

  test("cover a rectangle: inside it, spacing apart, along its long side", () => {
    const s = laneSpacingM(30);
    const lanes = surveyLanes(FIELD.polygon, s);
    expect(lanes.length).toBe(Math.ceil(100 / s - 0.5));
    for (const l of lanes) {
      expect(inside(mid(l), FIELD.polygon)).toBe(true);
      const b = getBearing(l.a.lat, l.a.lng, l.b.lat, l.b.lng);
      expect(Math.min(Math.abs(b - 90), Math.abs(b - 270))).toBeLessThan(0.5);
      expect(dist(l.a, l.b)).toBeCloseTo(200, 0);
    }
    for (let i = 1; i < lanes.length; i++) expect(dist(mid(lanes[i - 1]!), mid(lanes[i]!))).toBeCloseTo(s, 1);
    // Half a spacing in from each long edge, so the outer passes see to the boundary.
    expect(dist(mid(lanes[0]!), at(50, 0))).toBeCloseTo(s / 2, 1);
  });

  test("follow a rotated zone's longest edge", () => {
    // A 300 m × 60 m strip running north-east.
    const c = at(100, 0);
    const corner = (fwd: number, side: number) => {
      const [a, b] = movePoint(c.lat, c.lng, 45, fwd);
      const [lat, lng] = movePoint(a, b, 135, side);
      return { lat, lng };
    };
    const strip = [corner(-150, -30), corner(150, -30), corner(150, 30), corner(-150, 30)];
    for (const l of surveyLanes(strip, laneSpacingM(30))) {
      const b = getBearing(l.a.lat, l.a.lng, l.b.lat, l.b.lng);
      expect(Math.min(Math.abs(b - 45), Math.abs(b - 225))).toBeLessThan(0.5);
    }
  });

  test("a concave zone splits a row instead of flying across the notch", () => {
    // A U: 200 m wide, 100 m tall, with a 100 m × 60 m notch cut from the top middle.
    const u = [at(0, -100), at(0, 100), at(100, 100), at(100, 50), at(40, 50), at(40, -50), at(100, -50), at(100, -100)];
    const lanes = surveyLanes(u, laneSpacingM(30));
    for (const l of lanes) expect(inside(mid(l), u), "lane crosses the notch").toBe(true);
    const rows = new Map<number, number>();
    for (const l of lanes) { const k = Math.round(l.a.lat * 1e6); rows.set(k, (rows.get(k) ?? 0) + 1); }
    expect([...rows.values()].some((n) => n === 2)).toBe(true);
  });

  test("a zone narrower than one spacing still gets one lane, down its middle", () => {
    const thin = [at(0, 0), at(0, 100), at(5, 100), at(5, 0)];
    const lanes = surveyLanes(thin, laneSpacingM(30));
    expect(lanes).toHaveLength(1);
    expect(dist(mid(lanes[0]!), at(2.5, 50))).toBeLessThan(0.5);
  });
});

describe("strips", () => {
  test("every lane goes to exactly one strip, in contiguous runs", () => {
    const lanes = surveyLanes(FIELD.polygon, laneSpacingM(30));
    for (const n of [1, 2, 3, 5, 20]) {
      const strips = splitStrips(lanes, n);
      expect(strips).toHaveLength(n);
      expect(strips.flat().sort((a, b) => a - b)).toEqual(lanes.map((_, i) => i));
      for (const s of strips) for (let i = 1; i < s.length; i++) expect(s[i]).toBe(s[i - 1]! + 1);
    }
  });
});

describe("the job", () => {
  test("each unit gets the strip on its side, and starts at its near end", () => {
    const south = unit("s", at(40, -90));
    const north = unit("n", at(160, 90));
    const job = startSurvey({ verb: "survey", units: ["n", "s"], zone: "North Field" }, worldOf([south, north]));
    const t = new Map(surveyTargets(job, worldOf([south, north])).map((x) => [x.unitId, x.at!]));
    expect(t.get("s")!.lat).toBeLessThan(t.get("n")!.lat);
    expect(dist(t.get("s")!, south.position!)).toBeLessThan(25);
    expect(dist(t.get("n")!, north.position!)).toBeLessThan(25);
    assertEachLaneOnce(job);
  });

  test("is found by name, case-insensitively, and targets the order's altitude", () => {
    const w = worldOf([unit("a", at(40, 0))]);
    const targets = plan({ verb: "survey", units: ["a"], zone: "north field", alt: 45 }, w);
    expect(targets[0]!.altRelM).toBe(45);
    expect(() => plan({ verb: "survey", units: ["a"], zone: "Nowhere" }, w)).toThrow(/unknown_zone/);
  });

  test("flies every lane exactly once", () => {
    const units = [unit("a", at(40, -90)), unit("b", at(40, 0)), unit("c", at(40, 90))];
    const w = worldOf(units);
    const done = fly(startSurvey({ verb: "survey", units: ["a", "b", "c"], zone: "z1" }, w), w, ["a", "b", "c"]);
    expect(surveyComplete(done)).toBe(true);
    expect(surveyProgress(done)).toEqual({ done: done.lanes.length, total: done.lanes.length, skipped: 0 });
  });

  test("a unit that leaves hands its lanes on, and they are still flown", () => {
    const units = [unit("a", at(40, -90)), unit("b", at(160, 90))];
    const w = worldOf(units);
    const job0 = startSurvey({ verb: "survey", units: ["a", "b"], zone: "z1" }, w);
    const bLanes = job0.queues.b!.length;
    let handedOver = false;
    const done = fly(job0, w, ["a", "b"], 500, (j, t) => {
      if (t === 3) return ["a"];
      if (t === 4) handedOver = j.queues.b === undefined && j.queues.a!.length >= bLanes;
    });
    expect(handedOver).toBe(true);
    expect(surveyComplete(done)).toBe(true);
  });

  test("a unit that runs out takes the far half of the longest queue", () => {
    const w = worldOf([unit("a", at(40, -90)), unit("b", at(160, 90))]);
    const job = startSurvey({ verb: "survey", units: ["a", "b"], zone: "z1" }, w);
    const before = job.queues.a!.length;
    const idle = { ...job, queues: { ...job.queues, b: [] } };
    const next = surveyStep(idle, w, ["a", "b"]);
    expect(next.queues.b!.length).toBe(Math.floor((before - 1) / 2));
    expect(next.queues.a!.length + next.queues.b!.length).toBe(before);
    // The far half: what b took is the end of a's strip, not where a is working.
    expect(next.queues.a![0]!.lane).toBe(job.queues.a![0]!.lane);
  });
});

describe("the path to a waypoint", () => {
  const leg = (to: LatLng, alt = 30) => ({ unitId: "a", at: to, altRelM: alt, facingDeg: null });

  test("finds a unit parked mid-lane though both ends are clear", () => {
    const w = worldOf([unit("a", at(60, -100)), unit("b", at(60.5, 0))]);
    const hit = pathObstruction(leg(at(60, 100)), w, 5);
    expect(hit?.unitId).toBe("b");
    expect(hit!.distanceM).toBeCloseTo(0.5, 1);
  });

  test("measures in three dimensions: below the lane, or beside it, is clear", () => {
    expect(pathObstruction(leg(at(60, 100)), worldOf([unit("a", at(60, -100)), unit("b", at(60, 0), { altRelM: 0 })]), 5)).toBeNull();
    expect(pathObstruction(leg(at(60, 100)), worldOf([unit("a", at(60, -100)), unit("b", at(72.6, 0))]), 5)).toBeNull();
  });

  test("ignores what lies beyond the end of the leg", () => {
    expect(pathObstruction(leg(at(60, 0)), worldOf([unit("a", at(60, -100)), unit("b", at(60, 20))]), 5)).toBeNull();
  });
});

describe("skipping a blocked lane", () => {
  test("moves the unit on, records why, and the job still completes", () => {
    const w = worldOf([unit("a", at(40, -90))]);
    const job = startSurvey({ verb: "survey", units: ["a"], zone: "z1" }, w);
    const head = job.queues.a![0]!.lane;
    const skipped = surveySkip(job, "a", "blocked by b");
    expect(skipped.skipped).toEqual({ [head]: "blocked by b" });
    expect(skipped.queues.a!.map((l) => l.lane)).not.toContain(head);
    assertEachLaneOnce(skipped);
    const done = fly(skipped, w, ["a"]);
    expect(surveyComplete(done)).toBe(true);
    expect(surveyProgress(done)).toMatchObject({ done: job.lanes.length - 1, skipped: 1 });
  });

  test("a skipped lane is not handed on when its unit leaves", () => {
    const w = worldOf([unit("a", at(40, -90)), unit("b", at(160, 90))]);
    const job = surveySkip(startSurvey({ verb: "survey", units: ["a", "b"], zone: "z1" }, w), "b", "blocked");
    const next = surveyStep(job, w, ["a"]);
    assertEachLaneOnce(next);
    expect(Object.keys(next.skipped)).toHaveLength(1);
  });
});

describe("check()", () => {
  const env: Envelope = { ...DEFAULT_ENVELOPE, home: HOME };
  const order = (units: string[], zone = "North Field") => ({
    id: "o", command: { verb: "survey" as const, units, zone }, issuedBy: { kind: "pilot" as const }, issuedAt: 0,
  });

  test("passes a surveyor over a zone inside the fence", () => {
    expect(check(order(["a"]), env, worldOf([unit("a", at(40, 0))])).kind).toBe("pass");
  });

  test("refuses a unit with nothing to survey with, and says why", () => {
    const v = check(order(["a"]), env, worldOf([unit("a", at(40, 0), { loadout: [] })]));
    expect(v.kind).toBe("violate");
    expect(JSON.stringify(v)).toMatch(/unsupported.*camera/);
  });

  test("refuses a zone that runs outside the geofence, whatever the start point", () => {
    const far: Zone = { id: "z2", name: "Far", polygon: [at(900, -50), at(900, 50), at(1100, 50), at(1100, -50)] };
    const v = check(order(["a"], "Far"), env, worldOf([unit("a", at(40, 0))], [far]));
    expect(v.kind).toBe("violate");
    expect(JSON.stringify(v)).toMatch(/geofence/);
  });

  test("refuses an aircraft still on the ground — a survey must not launch it", () => {
    const v = check(order(["a"]), env, worldOf([unit("a", at(40, 0), { altRelM: 0 })]));
    expect(JSON.stringify(v)).toMatch(/on_ground: a is not flying/);
    const rover = check(order(["r"]), env, worldOf([unit("r", at(40, 0), { altRelM: 0, vehicleClass: "rover" })]));
    expect(rover.kind).toBe("pass");
  });

  test("refuses an unknown zone as unplannable", () => {
    expect(JSON.stringify(check(order(["a"], "Nowhere"), env, worldOf([unit("a", at(40, 0))])))).toMatch(/unknown_zone/);
  });
});
