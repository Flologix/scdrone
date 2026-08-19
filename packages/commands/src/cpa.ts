// Closest point of approach between two units in motion.
//
// This is what makes deconfliction predictive rather than reactive. Present separation
// says little on its own: two aircraft 200 m apart closing at 30 m/s are in more trouble
// than two 20 m apart flying parallel. CPA answers "how close will they get, and when" —
// precisely the reasoning a unit that sees only its own situation cannot do.
//
// Straight-line extrapolation. Real aircraft turn, so treat the result as a warning
// signal rather than ground truth; it is deliberately not wired to block orders.

import { add, dot, norm, scale, sub, type Vec3 } from "./vec3.js";

export type Kinematic = { p: Vec3; v: Vec3 };

export type Approach = {
  /** Seconds from now until closest approach. 0 when the pair is already separating. */
  tSeconds: number;
  /** Separation in metres at that moment. */
  distanceM: number;
};

/** How far ahead to look. Beyond this, a slow convergence is not actionable. */
export const DEFAULT_HORIZON_S = 120;

export function closestApproach(
  a: Kinematic,
  b: Kinematic,
  horizonSeconds: number = DEFAULT_HORIZON_S,
): Approach {
  const dp = sub(b.p, a.p);
  const dv = sub(b.v, a.v);
  const vv = dot(dv, dv);

  // Zero relative velocity: the pair holds its separation, so "closest" is now. Also
  // catches the common case of two stationary units.
  let t = vv < 1e-12 ? 0 : -dot(dp, dv) / vv;

  // A negative time means they were closest in the past and are now separating; the
  // nearest future approach is the present. Clamp forward to the horizon so a pair
  // converging imperceptibly slowly does not report a conflict twenty minutes out.
  if (t < 0) t = 0;
  else if (t > horizonSeconds) t = horizonSeconds;

  return { tSeconds: t, distanceM: norm(add(dp, scale(dv, t))) };
}
