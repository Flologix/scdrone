// Vector arithmetic in a local East-North-Up frame. Metres.
//
// Deliberately named by axis (`e`, `n`, `u`) rather than `x`, `y`, `z`: this package
// spends its life converting between frames, and a component called `y` invites the
// reader to guess whether it means north or up. It never does here.
//
// Right-handed: east × north = up.

export type Vec3 = { e: number; n: number; u: number };

export const ZERO: Vec3 = { e: 0, n: 0, u: 0 };

/**
 * Build a vector.
 *
 * `+ 0` on each component is not decoration: JavaScript produces `-0` from ordinary
 * arithmetic (`-0 * 20`, `0 * -1`), and `-0` is not `Object.is`-equal to `0`, so it
 * fails strict equality in tests and comparisons while being invisible in output.
 * Adding zero collapses it — `-0 + 0` is `+0` — and changes no other value.
 */
export const vec3 = (e: number, n: number, u: number): Vec3 => ({ e: e + 0, n: n + 0, u: u + 0 });

export const add = (a: Vec3, b: Vec3): Vec3 => ({ e: a.e + b.e, n: a.n + b.n, u: a.u + b.u });

export const sub = (a: Vec3, b: Vec3): Vec3 => ({ e: a.e - b.e, n: a.n - b.n, u: a.u - b.u });

export const scale = (a: Vec3, k: number): Vec3 => ({ e: a.e * k, n: a.n * k, u: a.u * k });

export const dot = (a: Vec3, b: Vec3): number => a.e * b.e + a.n * b.n + a.u * b.u;

export const norm = (a: Vec3): number => Math.hypot(a.e, a.n, a.u);

export const cross = (a: Vec3, b: Vec3): Vec3 => ({
  e: a.n * b.u - a.u * b.n,
  n: a.u * b.e - a.e * b.u,
  u: a.e * b.n - a.n * b.e,
});
