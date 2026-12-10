// Turning a gesture into a Command, and posting it.
//
// The map builds exactly the same `Command` values a language model produces — that
// symmetry is the whole architecture. Nothing here knows about MQTT, formations
// geometry, or safety limits; it names units and a verb, and the one server-side path
// does the rest.

import { normalizeFormationId, type Command, type LatLng } from "@scdrone/commands";

/** sysid → database unit id. The map speaks sysids; the API speaks unit ids. */
export type UnitIdMap = Record<number, string>;

/** The single-verb members of the Command union, so callers keep the narrow type. */
type Of<V extends Command["verb"]> = Extract<Command, { verb: V }>;

function resolve(sysids: readonly number[], ids: UnitIdMap): string[] {
  if (sysids.length === 0) throw new Error("no_selection: select at least one unit");
  return sysids.map((s) => {
    const id = ids[s];
    // Commanding a drone we cannot identify is worse than refusing: a wrong id would
    // fly a different aircraft.
    if (!id) throw new Error(`unmapped_sysid: ${s} has no unit record`);
    return id;
  });
}

export function buildGoto(sysids: readonly number[], ids: UnitIdMap, at: LatLng): Of<"goto"> {
  return { verb: "goto", units: resolve(sysids, ids), at };
}

export function buildFormUp(
  sysids: readonly number[],
  ids: UnitIdMap,
  shape: string,
  at: LatLng | null,
): Of<"form_up"> {
  const units = resolve(sysids, ids);
  const normalised = normalizeFormationId(shape);
  if (!normalised) throw new Error(`unknown_formation: ${shape}`);
  return at
    ? { verb: "form_up", units, shape: normalised, at }
    : { verb: "form_up", units, shape: normalised };
}

/**
 * Get airborne. Altitude is a real parameter here rather than a derived one — how high to
 * climb is the operator's decision and nothing else in the world determines it.
 */
export function buildTakeoff(
  sysids: readonly number[],
  ids: UnitIdMap,
  altM: number,
): Of<"takeoff"> {
  const units = resolve(sysids, ids);
  if (!Number.isFinite(altM) || altM <= 0) {
    throw new Error(`bad_altitude: takeoff altitude must be greater than 0, got ${altM}`);
  }
  return { verb: "takeoff", units, alt: altM };
}

export function buildLand(sysids: readonly number[], ids: UnitIdMap): Of<"land"> {
  return { verb: "land", units: resolve(sysids, ids) };
}

/** Stop and hold. The one order an operator reaches for when something looks wrong. */
export function buildHalt(sysids: readonly number[], ids: UnitIdMap): Of<"halt"> {
  return { verb: "halt", units: resolve(sysids, ids) };
}

/**
 * Survey a zone — what a right-click inside one means when every selected unit can. The
 * zone goes by id; the planner works out the lanes.
 */
export function buildSurvey(sysids: readonly number[], ids: UnitIdMap, zoneId: string): Of<"survey"> {
  return { verb: "survey", units: resolve(sysids, ids), zone: zoneId };
}

export type CommandResult = {
  ok: boolean;
  verdict: string;
  detail?: string;
};

/** POST a Command to the one server-side execution path. */
export async function postCommand(command: Command): Promise<CommandResult> {
  const r = await fetch("/api/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command }),
  });
  const body = (await r.json()) as {
    verdict?: string;
    violations?: Array<{ message: string }>;
    reasons?: Array<{ message: string }>;
    error?: string;
    detail?: string;
  };
  if (!r.ok) {
    const why = body.violations?.[0]?.message ?? body.reasons?.[0]?.message ?? body.detail ?? body.error;
    return { ok: false, verdict: body.verdict ?? body.error ?? "error", detail: why };
  }
  return { ok: true, verdict: body.verdict ?? "pass" };
}
