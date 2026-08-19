// The formation catalogue. This is the LLM's entire vocabulary for shape — the model
// emits one of these ids and never a coordinate. Ported from
// FLAI_GCS_Version/frontend/src/lib/formationPositions.ts.

export const FORMATION_IDS = [
  "column",
  "sweep",
  "v",
  "wedge",
  "scattered",
  "square",
  "echelon_left",
  "echelon_right",
  "stack",
] as const;

export type FormationId = (typeof FORMATION_IDS)[number];

/** Pilot-facing display names. Single source of truth for UI copy. */
export const FORMATION_LABELS: Record<FormationId, string> = {
  column: "Column",
  sweep: "Sweep",
  v: "V",
  wedge: "Arrowhead",
  scattered: "Scattered",
  square: "Grid",
  echelon_left: "Diagonal left",
  echelon_right: "Diagonal right",
  stack: "Stack",
};

/** Natural-language aliases → canonical id. Keys must be lowercase. */
const FORMATION_ALIASES: Record<string, FormationId> = {
  arrow: "v",
  arrowhead: "wedge",
  line: "column",
  diamond: "square",
  grid: "square",
  "v-formation": "v",
  "v formation": "v",
  stacked: "stack",
  tower: "stack",
  "vertical stack": "stack",
};

const CANONICAL = new Set<string>(FORMATION_IDS);

/**
 * Normalise a free-text formation name to a canonical id.
 * Returns null on no match; callers decide whether that is an error.
 */
export function normalizeFormationId(raw: string): FormationId | null {
  const key = raw.trim().toLowerCase();
  if (CANONICAL.has(key)) return key as FormationId;
  return FORMATION_ALIASES[key] ?? null;
}
