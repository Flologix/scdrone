// The LLM tool surface, derived from the Command vocabulary.
//
// One tool per verb, and nothing else. Two properties follow:
//
//   * The tool surface cannot drift from the executor, because both are anchored to the
//     same union. Adding a verb without a tool, or a tool without a verb, fails a test.
//   * No tool exposes a derived value. There is no `bearing_deg` and no `spacing_m`,
//     because the planner computes both. A model cannot hallucinate a parameter that
//     does not exist.

import { isVerb, type Command, type Verb } from "./command.js";
import { FORMATION_IDS, normalizeFormationId } from "./formations.js";
import type { UnitId } from "./types.js";

type JsonSchema = {
  type: string;
  description?: string;
  enum?: readonly string[];
  items?: { type: string };
};

export type ToolSchema = {
  type: "function";
  function: {
    name: Verb;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, JsonSchema>;
      required: string[];
      additionalProperties: false;
    };
  };
};

const units: JsonSchema = {
  type: "array",
  description: "Ids of the units this order applies to.",
  items: { type: "string" },
};

const lat: JsonSchema = { type: "number", description: "Latitude in decimal degrees." };
const lng: JsonSchema = { type: "number", description: "Longitude in decimal degrees." };

const tool = (
  name: Verb,
  description: string,
  properties: Record<string, JsonSchema>,
  required: string[],
): ToolSchema => ({
  type: "function",
  function: {
    name,
    description,
    parameters: {
      type: "object",
      properties: { units, ...properties },
      required: ["units", ...required],
      additionalProperties: false,
    },
  },
});

/** The complete tool payload sent to the model. One entry per verb, always. */
export function commandTools(): ToolSchema[] {
  return [
    tool(
      "goto",
      "Fly units to a location, keeping their current relative arrangement. Use form_up instead when the units should rearrange into a shape.",
      {
        lat,
        lng,
        alt: { type: "number", description: "Altitude above home in metres. Omit to keep the current altitude." },
      },
      ["lat", "lng"],
    ),
    tool(
      "move",
      "Move units along a bearing from where they are now, keeping their arrangement. Prefer this over goto for relative movement like \"80 m north\": do not compute coordinates yourself.",
      {
        bearing_deg: {
          type: "number",
          description: "Travel direction: 0 = north, 90 = east, 180 = south, 270 = west.",
        },
        distance_m: { type: "number", description: "Distance to travel in metres. Zero or greater." },
        alt: { type: "number", description: "Altitude above home in metres. Omit to keep the current altitude." },
      },
      ["bearing_deg", "distance_m"],
    ),
    tool(
      "form_up",
      "Arrange units into a named formation. Give lat/lng to form up at that point, or omit both to form up in place. Heading and spacing are computed automatically.",
      {
        shape: { type: "string", description: "Formation name.", enum: FORMATION_IDS },
        lat: { type: "number", description: "Optional latitude of the formation centre." },
        lng: { type: "number", description: "Optional longitude of the formation centre." },
      },
      ["shape"],
    ),
    tool(
      "takeoff",
      "Launch units and climb to an altitude above home.",
      { alt: { type: "number", description: "Altitude above home in metres." } },
      ["alt"],
    ),
    tool("land", "Land units at their current position.", {}, []),
    tool("halt", "Stop units immediately and hold position.", {}, []),
    tool(
      "orbit",
      "Circle units around a point at a fixed radius, spaced evenly around the ring and facing inward.",
      { lat, lng, radius: { type: "number", description: "Orbit radius in metres." } },
      ["lat", "lng", "radius"],
    ),
    tool(
      "follow",
      "Keep units stationed on another unit as it moves.",
      { target: { type: "string", description: "Id of the unit to follow." } },
      ["target"],
    ),
    tool("look_at", "Point unit sensors at a location without moving them.", { lat, lng }, ["lat", "lng"]),
    tool(
      "survey",
      "Survey a named zone: the units fly it in parallel lanes, sharing the work, until every lane is flown. Lane spacing and direction are computed. Needs units with a camera, thermal camera or lidar in their loadout. get_fleet lists the zones.",
      {
        zone: { type: "string", description: "Name of the zone, as get_fleet lists it." },
        alt: { type: "number", description: "Optional. Altitude above home in metres; lower means more detail and more lanes. Default 30." },
      },
      ["zone"],
    ),
  ];
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function requireUnits(args: Record<string, unknown>): UnitId[] {
  const raw = args.units;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((u) => typeof u === "string")) {
    throw new Error("missing_units: `units` must be a non-empty array of unit ids");
  }
  return raw as UnitId[];
}

function requireLatLng(args: Record<string, unknown>): { lat: number; lng: number } {
  const la = num(args.lat);
  const lo = num(args.lng);
  if (la == null || lo == null) {
    throw new Error("missing_coordinates: `lat` and `lng` must both be numbers");
  }
  return { lat: la, lng: lo };
}

/**
 * Turn a model tool call into a Command. Throws with a machine-readable prefix on bad
 * input so the agent loop can hand the message straight back to the model as a
 * correctable tool result.
 */
export function parseToolCall(name: string, args: Record<string, unknown>): Command {
  if (!isVerb(name)) throw new Error(`unknown_verb: ${name}`);
  const unitIds = requireUnits(args);

  switch (name) {
    case "goto": {
      const at = requireLatLng(args);
      const alt = num(args.alt);
      return alt == null
        ? { verb: "goto", units: unitIds, at }
        : { verb: "goto", units: unitIds, at, alt };
    }

    case "move": {
      const bearing = num(args.bearing_deg);
      if (bearing == null) throw new Error("missing_bearing_deg: `bearing_deg` must be a number");
      const distance = num(args.distance_m);
      // Negative distance is refused rather than reinterpreted: bearing already carries
      // direction, so a negative distance means the caller is confused about one or the
      // other, and guessing which would fly the aircraft somewhere nobody asked for.
      if (distance == null || distance < 0) {
        throw new Error("missing_distance_m: `distance_m` must be a number of metres, zero or greater");
      }
      // Accept any bearing and normalise: 450 is 90, -90 is 270. Cheap to allow, and a
      // refusal here would cost a whole turn to correct.
      const bearingDeg = ((bearing % 360) + 360) % 360;
      const alt = num(args.alt);
      return alt == null
        ? { verb: "move", units: unitIds, bearingDeg, distanceM: distance }
        : { verb: "move", units: unitIds, bearingDeg, distanceM: distance, alt };
    }

    case "form_up": {
      const raw = typeof args.shape === "string" ? args.shape : "";
      const shape = normalizeFormationId(raw);
      if (!shape) throw new Error(`unknown_formation: ${raw}`);
      const la = num(args.lat);
      const lo = num(args.lng);
      return la != null && lo != null
        ? { verb: "form_up", units: unitIds, shape, at: { lat: la, lng: lo } }
        : { verb: "form_up", units: unitIds, shape };
    }

    case "takeoff": {
      const alt = num(args.alt);
      if (alt == null) throw new Error("missing_altitude: `alt` must be a number");
      return { verb: "takeoff", units: unitIds, alt };
    }

    case "land":
      return { verb: "land", units: unitIds };

    case "halt":
      return { verb: "halt", units: unitIds };

    case "orbit": {
      const around = requireLatLng(args);
      const radius = num(args.radius);
      // Zero or less would plan every unit onto the centre point.
      if (radius == null || radius <= 0) throw new Error("missing_radius: `radius` must be a number of metres, above zero");
      return { verb: "orbit", units: unitIds, around, radius };
    }

    case "follow": {
      if (typeof args.target !== "string" || args.target.length === 0) {
        throw new Error("missing_target: `target` must be a unit id");
      }
      return { verb: "follow", units: unitIds, target: args.target };
    }

    case "look_at":
      return { verb: "look_at", units: unitIds, at: requireLatLng(args) };

    case "survey": {
      if (typeof args.zone !== "string" || args.zone.trim().length === 0) {
        throw new Error("missing_zone: `zone` must be the name of a zone");
      }
      const alt = num(args.alt);
      if (alt != null && alt <= 0) throw new Error("bad_altitude: `alt` must be above zero");
      return alt == null
        ? { verb: "survey", units: unitIds, zone: args.zone.trim() }
        : { verb: "survey", units: unitIds, zone: args.zone.trim(), alt };
    }
  }
}
