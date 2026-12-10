// The public surface of @scdrone/commands.
//
// Everything exported here is pure: no I/O, no clock, no randomness. That is what lets
// the browser and the server run identical code — the browser to draw a ghost preview,
// the server to dispatch the real order.
//
// `hungarian` is deliberately not exported. It is an implementation detail of slot
// assignment, and callers that reach for it are solving the wrong problem.

export type { AgentId, Bearing, LatLng, Meters, OrderId, UnitId } from "./types.js";

export { distanceMeters, getBearing, movePoint, offsetMeters } from "./geodesy.js";

export {
  FORMATION_IDS,
  FORMATION_LABELS,
  normalizeFormationId,
  type FormationId,
} from "./formations.js";

export {
  clampSpacingForVehicle,
  DEFAULT_SPACING_M,
  getFormationPositions,
  VEHICLE_MIN_SPACING_M,
  type VehicleClass,
} from "./formationGeometry.js";

export { assignNearestSlots, assignSlotIndices, type PositionedUnit } from "./slots.js";

export {
  centroidOf,
  positionedUnits,
  unitsById,
  type Unit,
  type UnitTier,
  type WorldState,
} from "./world.js";

export {
  isVerb,
  unitsOf,
  VERBS,
  type Command,
  type Issuer,
  type Order,
  type UnitTarget,
  type Verb,
} from "./command.js";

export { plan } from "./plan.js";

export {
  check,
  targetViolations,
  DEFAULT_ENVELOPE,
  type Envelope,
  type Rule,
  type Verdict,
  type Violation,
} from "./envelope.js";

export { clearLandingSpot, landingBlockers } from "./landing.js";

export { deconflict, type Claim, type Conflict } from "./deconflict.js";

export {
  isContinuous,
  orbitPhases,
  orbitRateDegPerS,
  orbitStep,
  ORBIT_LOOKAHEAD_S,
  ORBIT_SPEED_MPS,
  type ContinuousCommand,
} from "./continuous.js";

export { commandTools, parseToolCall, type ToolSchema } from "./tools.js";

export { parseTelemetry, type TelemetrySample } from "./telemetry.js";

export {
  add, cross, dot, norm, scale, sub, vec3, ZERO,
  type Vec3,
} from "./vec3.js";

export {
  bodyToENU, frameAt, fromENU, toENU,
  type Frame, type Geo,
} from "./frame.js";

export { formationOffsets } from "./formationOffsets.js";

export { closestApproach, DEFAULT_HORIZON_S, type Approach, type Kinematic } from "./cpa.js";
export { normalize as normalizeUtterance, parseUtterance, readNumber, voiceReply, VOICE_DEFAULTS, type VoiceContext, type VoiceResult, type VoiceUnit } from "./voice.js";
export {
  CAMERA_HFOV_DEG, laneSpacingM, splitStrips, startSurvey, SURVEY_DEFAULT_ALT_M, SURVEY_REACHED_M, SURVEY_SIDELAP,
  pathObstruction, surveyComplete, surveyLanes, surveyProgress, surveySkip, surveyStep, surveyTargets, surveyWaypoints,
  type Lane, type Leg, type SurveyJob, type Zone,
} from "./survey.js";
export { ABILITY_NEEDS, canDo, isLoadoutItem, LOADOUT_ITEMS, rolesOf, type Ability, type LoadoutItem } from "./roles.js";
export {
  ARDUPILOT_MODES, HALT_MODE, LAND_MODE, ORBIT_MIN_RADIUS_M, PLATFORM_MODES, RECOVERY_VERB, SUPPORTED_VERBS,
  unsupportedReason, VEHICLE_LABEL,
} from "./vehicles.js";
