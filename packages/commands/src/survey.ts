// survey — the first task: fly a zone in parallel lanes, as a job a group of units shares.
//
// Pure, like plan(): the job is a value, and every function here takes one and returns
// the next. The Fleet holds the job and calls surveyStep() on its tick, which is what lets
// the same lanes be drawn as a ghost preview in the browser, tested without a clock, and
// flown by the server.
//
// The command carries only the zone's name and an altitude. Lane spacing is derived from
// the camera footprint at that altitude, the sweep direction from the zone's own shape —
// a model asked to "survey North Field" never authors a coordinate.
//
// The job, not the drone, owns the lanes. A unit that leaves (landed by the watchdog,
// taken back by a pilot) hands its unflown lanes back, and a unit that finishes its share
// takes lanes from whoever has the most left. See the roles-and-tasks spec.

import type { Command, UnitTarget } from "./command.js";
import { frameAt, fromENU, toENU, type Frame } from "./frame.js";
import { distanceMeters, getBearing } from "./geodesy.js";
import type { LatLng, Meters, UnitId } from "./types.js";
import { vec3 } from "./vec3.js";
import { centroidOf, unitsById, type WorldState } from "./world.js";

/** A named area on the map. Tasks target zones by name, never by coordinates. */
export type Zone = { id: string; name: string; polygon: readonly LatLng[] };

/** One pass over the ground, flown a → b (or b → a when a leg says so). */
export type Lane = { a: LatLng; b: LatLng };

/** A lane as one unit will fly it. `on` is false while it is still flying to the start. */
export type Leg = { lane: number; reverse: boolean; on: boolean };

export type SurveyJob = {
  zoneId: string;
  altRelM: Meters;
  spacingM: Meters;
  lanes: Lane[];
  done: boolean[];
  /** Lanes given up on, with why — a waypoint that stayed blocked. Never flown, never lost. */
  skipped: Record<number, string>;
  /** Each unit's remaining legs, head first. */
  queues: Record<UnitId, Leg[]>;
};

export type SurveyCommand = Extract<Command, { verb: "survey" }>;

export const SURVEY_DEFAULT_ALT_M = 30;
/**
 * A typical mapping camera's horizontal field of view, and the side overlap
 * photogrammetry wants between neighbouring lanes. One camera for every unit until a
 * loadout says otherwise.
 */
export const CAMERA_HFOV_DEG = 70;
export const SURVEY_SIDELAP = 0.7;
/** How close a unit must get to a lane end to count as there. */
export const SURVEY_REACHED_M = 3;
/** Shorter lanes than this — slivers at a zone's corners — are not worth a pass. */
const MIN_LANE_M = 1;

/** Distance between lanes: the ground the camera covers at `altM`, less the overlap. */
export function laneSpacingM(altM: number): number {
  const footprint = 2 * altM * Math.tan((CAMERA_HFOV_DEG / 2) * Math.PI / 180);
  return Math.max(footprint * (1 - SURVEY_SIDELAP), 1);
}

/** The zone's own frame: origin at its centroid, x along its longest edge. */
type SweepFrame = { frame: Frame; cos: number; sin: number };

function sweepFrame(polygon: readonly LatLng[]): SweepFrame {
  const frame = frameAt(centroidOf(polygon));
  const pts = polygon.map((p) => toENU(frame, p));
  let best = 0;
  let angle = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    const len = Math.hypot(q.e - p.e, q.n - p.n);
    if (len > best) { best = len; angle = Math.atan2(q.n - p.n, q.e - p.e); }
  }
  return { frame, cos: Math.cos(angle), sin: Math.sin(angle) };
}

/** Geodetic → sweep coordinates: x along the lanes, y across them. */
function toSweep(s: SweepFrame, p: LatLng): { x: number; y: number } {
  const v = toENU(s.frame, p);
  return { x: v.e * s.cos + v.n * s.sin, y: -v.e * s.sin + v.n * s.cos };
}

function fromSweep(s: SweepFrame, x: number, y: number): LatLng {
  const g = fromENU(s.frame, vec3(x * s.cos - y * s.sin, x * s.sin + y * s.cos, 0));
  return { lat: g.lat, lng: g.lng };
}

/**
 * Lanes covering `polygon`, `spacingM` apart, parallel to its longest edge (fewest turns
 * for the usual field), ordered across the zone. Lanes sit half a spacing in from the
 * edges, so the outermost pass still sees to the boundary. A concave zone can cut one
 * line into several lanes; each is its own pass.
 */
export function surveyLanes(polygon: readonly LatLng[], spacingM: number): Lane[] {
  if (polygon.length < 3) throw new Error(`bad_zone: a zone needs at least 3 corners, got ${polygon.length}`);
  if (!(spacingM > 0)) throw new Error(`bad_spacing: ${spacingM}`);
  const s = sweepFrame(polygon);
  const pts = polygon.map((p) => toSweep(s, p));
  const ys = pts.map((p) => p.y);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const rows: number[] = [];
  if (maxY - minY <= spacingM) rows.push((minY + maxY) / 2);
  else for (let y = minY + spacingM / 2; y < maxY; y += spacingM) rows.push(y);

  const lanes: Lane[] = [];
  for (const y of rows) {
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      const q = pts[(i + 1) % pts.length]!;
      // Half-open, so a row through a vertex counts it once.
      if ((p.y <= y && y < q.y) || (q.y <= y && y < p.y)) xs.push(p.x + ((y - p.y) * (q.x - p.x)) / (q.y - p.y));
    }
    xs.sort((m, n) => m - n);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (xs[i + 1]! - xs[i]! < MIN_LANE_M) continue;
      lanes.push({ a: fromSweep(s, xs[i]!, y), b: fromSweep(s, xs[i + 1]!, y) });
    }
  }
  return lanes;
}

/** Split lane indices into `n` contiguous strips of roughly equal flying distance. */
export function splitStrips(lanes: readonly Lane[], n: number): number[][] {
  const strips: number[][] = Array.from({ length: Math.max(n, 0) }, () => []);
  if (n <= 0 || lanes.length === 0) return strips;
  const len = lanes.map((l) => distanceMeters(l.a.lat, l.a.lng, l.b.lat, l.b.lng));
  const total = len.reduce((a, b) => a + b, 0);
  let acc = 0;
  for (let i = 0; i < lanes.length; i++) {
    // A lane goes to the strip its midpoint falls in, by cumulative distance.
    const k = Math.min(Math.floor(((acc + len[i]! / 2) / total) * n), n - 1);
    strips[k]!.push(i);
    acc += len[i]!;
  }
  return strips;
}

const dist = (p: LatLng, q: LatLng) => distanceMeters(p.lat, p.lng, q.lat, q.lng);
const startOf = (lanes: readonly Lane[], l: Leg) => (l.reverse ? lanes[l.lane]!.b : lanes[l.lane]!.a);
const endOf = (lanes: readonly Lane[], l: Leg) => (l.reverse ? lanes[l.lane]!.a : lanes[l.lane]!.b);

/**
 * Legs for flying `idx` from `from`: start at whichever end of the strip is nearer, then
 * each lane from the end nearest where the last one finished — boustrophedon, and still
 * sensible where a concave zone has split a row.
 */
function orient(lanes: readonly Lane[], idx: readonly number[], from: LatLng): Leg[] {
  if (idx.length === 0) return [];
  const near = (i: number) => Math.min(dist(from, lanes[i]!.a), dist(from, lanes[i]!.b));
  const order = near(idx[0]!) <= near(idx[idx.length - 1]!) ? [...idx] : [...idx].reverse();
  const legs: Leg[] = [];
  let at = from;
  for (const lane of order) {
    const l = lanes[lane]!;
    const reverse = dist(at, l.b) < dist(at, l.a);
    legs.push({ lane, reverse, on: false });
    at = reverse ? l.a : l.b;
  }
  return legs;
}

function zoneFor(command: SurveyCommand, world: WorldState): Zone {
  const z = (world.zones ?? []).find((x) => x.id === command.zone || x.name.toLowerCase() === command.zone.toLowerCase());
  if (!z) throw new Error(`unknown_zone: ${command.zone}`);
  return z;
}

/**
 * The job for a survey order: lanes, split into one strip per unit, each strip going to
 * the unit on its side of the zone — so no two units cross each other getting started.
 */
export function startSurvey(command: SurveyCommand, world: WorldState): SurveyJob {
  const zone = zoneFor(command, world);
  const units = unitsById(world, command.units);
  const altRelM = command.alt ?? SURVEY_DEFAULT_ALT_M;
  const spacingM = laneSpacingM(altRelM);
  const lanes = surveyLanes(zone.polygon, spacingM);
  if (lanes.length === 0) throw new Error(`empty_zone: ${zone.name} is too small to survey`);

  const located = units.map((u) => {
    if (!u.position) throw new Error(`no_position: ${u.id}`);
    return { id: u.id, at: u.position };
  });
  const s = sweepFrame(zone.polygon);
  located.sort((p, q) => toSweep(s, p.at).y - toSweep(s, q.at).y);
  const strips = splitStrips(lanes, located.length);
  const queues: Record<UnitId, Leg[]> = {};
  located.forEach((u, i) => { queues[u.id] = orient(lanes, strips[i]!, u.at); });
  return { zoneId: zone.id, altRelM, spacingM, lanes, done: lanes.map(() => false), skipped: {}, queues };
}

/** Where each unit with lanes left should be heading now. */
export function surveyTargets(job: SurveyJob, world: WorldState): UnitTarget[] {
  const cls = new Map(world.units.map((u) => [u.id, u.vehicleClass]));
  const out: UnitTarget[] = [];
  for (const [unitId, queue] of Object.entries(job.queues)) {
    const head = queue[0];
    if (!head) continue;
    const a = startOf(job.lanes, head);
    const b = endOf(job.lanes, head);
    out.push({
      unitId,
      at: head.on ? b : a,
      // A rover surveys at ground level; altitude means nothing to it.
      altRelM: cls.get(unitId) === "rover" ? null : job.altRelM,
      // Along the lane, so the camera's footprint lies across it both ways.
      facingDeg: getBearing(a.lat, a.lng, b.lat, b.lng),
    });
  }
  return out;
}

/**
 * One tick of the job. Units not in `active` have left: their lanes go to whoever is
 * nearest. A unit at its waypoint moves on — onto the lane, or to the next one. A unit
 * with nothing left takes the far half of the longest queue.
 */
export function surveyStep(job: SurveyJob, world: WorldState, active: readonly UnitId[], reachedM = SURVEY_REACHED_M): SurveyJob {
  const next: SurveyJob = { ...job, done: [...job.done], skipped: { ...job.skipped }, queues: {} };
  const pos = new Map(world.units.filter((u) => u.position).map((u) => [u.id, u.position!]));
  const here = new Set(active);
  const orphans: Leg[] = [];

  for (const [id, queue] of Object.entries(job.queues)) {
    if (!here.has(id)) { orphans.push(...queue); continue; }
    const q = queue.map((l) => ({ ...l }));
    const p = pos.get(id);
    const head = q[0];
    if (head && p) {
      const goal = head.on ? endOf(job.lanes, head) : startOf(job.lanes, head);
      if (dist(p, goal) <= reachedM) {
        if (!head.on) head.on = true;
        else { next.done[head.lane] = true; q.shift(); }
      }
    }
    next.queues[id] = q;
  }

  const workers = Object.keys(next.queues);
  // Where a unit will be when its own queue runs out — that is where it would start on
  // anything it is handed.
  const tail = (id: string): LatLng | undefined => {
    const q = next.queues[id]!;
    return q.length ? endOf(job.lanes, q[q.length - 1]!) : pos.get(id);
  };

  // A leaver's lanes go to the worker who will finish nearest to them.
  const left = orphans.filter((l) => !next.done[l.lane] && !(l.lane in next.skipped)).map((l) => l.lane);
  if (left.length && workers.length) {
    const first = job.lanes[left[0]!]!;
    let best = workers[0]!;
    let bestD = Infinity;
    for (const id of workers) {
      const t = tail(id);
      if (!t) continue;
      const d = Math.min(dist(t, first.a), dist(t, first.b));
      if (d < bestD) { bestD = d; best = id; }
    }
    const from = tail(best);
    if (from) next.queues[best] = [...next.queues[best]!, ...orient(job.lanes, left, from)];
  }

  // Idle workers take the far half of the longest queue. The head is never taken: its
  // owner is already on its way to it.
  for (const id of workers) {
    if (next.queues[id]!.length > 0) continue;
    const victim = workers.reduce((m, w) => (next.queues[w]!.length > next.queues[m]!.length ? w : m), id);
    const vq = next.queues[victim]!;
    const take = Math.floor((vq.length - 1) / 2);
    const p = pos.get(id);
    if (take < 1 || !p) continue;
    const stolen = vq.splice(vq.length - take, take).map((l) => l.lane);
    next.queues[id] = orient(job.lanes, stolen, p);
  }
  return next;
}

export function surveyProgress(job: SurveyJob): { done: number; total: number; skipped: number } {
  return { done: job.done.filter(Boolean).length, total: job.lanes.length, skipped: Object.keys(job.skipped).length };
}

/**
 * Give up on the lane a unit is heading for, and move it on to its next. For a waypoint
 * that has stayed blocked — measured in SITL: a unit taken back from a survey and parked
 * on a lane end it had handed over held the inheritor waiting until the battery watchdog
 * landed both. The lane is reported as skipped, with why, not quietly dropped.
 */
export function surveySkip(job: SurveyJob, unitId: UnitId, why: string): SurveyJob {
  const q = job.queues[unitId];
  if (!q?.length) return job;
  const [head, ...rest] = q;
  return { ...job, skipped: { ...job.skipped, [head!.lane]: why }, queues: { ...job.queues, [unitId]: rest } };
}

/**
 * Every lane flown. Units stay on the job until then — one that has run out of lanes holds
 * where it finished, and can still be handed a leaver's.
 */
export function surveyComplete(job: SurveyJob): boolean {
  return job.done.every((d, i) => d || i in job.skipped);
}

/**
 * The closest any other unit is to the straight line a unit will fly to `t`, in three
 * dimensions, if closer than `minSpacingM`. The envelope checks waypoints; a survey lane
 * is a long line between two of them. Measured in SITL: a unit taken back from a survey
 * and parked mid-lane at survey height, and the unit that inherited the lane flew past it
 * at 3.3 m, with both lane ends clear.
 */
export function pathObstruction(
  t: UnitTarget, world: WorldState, minSpacingM: number,
): { unitId: UnitId; distanceM: number } | null {
  const me = world.units.find((u) => u.id === t.unitId);
  if (!me?.position || !t.at) return null;
  const frame = frameAt(me.position);
  const a = toENU(frame, me.position);
  const b = toENU(frame, t.at);
  const fromAlt = me.altRelM;
  const toAlt = t.altRelM ?? me.altRelM;
  let worst: { unitId: UnitId; distanceM: number } | null = null;
  for (const o of world.units) {
    if (o.id === me.id || !o.position) continue;
    const p = toENU(frame, o.position);
    const dx = b.e - a.e, dy = b.n - a.n, dz = toAlt - fromAlt;
    const len2 = dx * dx + dy * dy + dz * dz;
    const k = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.e - a.e) * dx + (p.n - a.n) * dy + (o.altRelM - fromAlt) * dz) / len2));
    const d = Math.hypot(a.e + k * dx - p.e, a.n + k * dy - p.n, fromAlt + k * dz - o.altRelM);
    if (d < minSpacingM && (!worst || d < worst.distanceM)) worst = { unitId: o.id, distanceM: d };
  }
  return worst;
}

/** Every lane end, for holding the whole job to the envelope before it starts. */
export function surveyWaypoints(job: SurveyJob, world: WorldState): UnitTarget[] {
  const cls = new Map(world.units.map((u) => [u.id, u.vehicleClass]));
  const out: UnitTarget[] = [];
  for (const [unitId, queue] of Object.entries(job.queues)) {
    for (const l of queue) {
      for (const at of [job.lanes[l.lane]!.a, job.lanes[l.lane]!.b]) {
        out.push({ unitId, at, altRelM: cls.get(unitId) === "rover" ? null : job.altRelM, facingDeg: null });
      }
    }
  }
  return out;
}
