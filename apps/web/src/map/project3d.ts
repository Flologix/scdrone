// A small perspective projection, so altitude becomes visible.
//
// The 2D map is authoritative for where units are on the ground and deliberately says
// nothing about height — which means the `stack` formation, whose whole purpose is to
// layer units vertically, renders as a single dot. This is the missing dimension, in a
// panel rather than a replacement: you fly on the map and glance here to see the shape.
//
// Hand-rolled rather than a 3D library. The scene is a few dozen points and lines, and a
// dependency that ships a scene graph, a material system and a loader to draw them would
// be most of a megabyte for arithmetic that fits on a screen.
//
// Pure: metres in, screen pixels out. No canvas, no clock.

import type { Vec3 } from "@scdrone/commands";

export type Camera = {
  /** Azimuth in degrees. 0 looks from due south toward north. */
  yawDeg: number;
  /** Elevation in degrees. 0 is level with the fleet, 90 is directly overhead. */
  pitchDeg: number;
  /** How far the eye sits from the focus point, in metres. Sets the perspective. */
  distanceM: number;
  /** Metres across the viewport's smaller axis. The zoom. */
  scaleM: number;
};

export type Viewport = { width: number; height: number };

export type Projected = {
  x: number;
  y: number;
  /** Distance from the eye along the view axis, for painter-order sorting. */
  depth: number;
};

/** Looking down from behind at a shallow angle — enough to read height without becoming
 *  the top-down view the map already provides. */
export function defaultCamera(): Camera {
  return { yawDeg: 30, pitchDeg: 28, distanceM: 260, scaleM: 220 };
}

const RAD = Math.PI / 180;

/**
 * Project a point in local ENU metres, relative to the camera's focus, onto the panel.
 *
 * Returns null when the point is at or behind the eye — without that check a point behind
 * the camera comes back mirrored in front of it, which looks like a unit teleporting.
 */
export function project3d(p: Vec3, cam: Camera, view: Viewport): Projected | null {
  const yaw = cam.yawDeg * RAD;
  const pitch = cam.pitchDeg * RAD;

  // Rotate the world about the vertical (up) axis, so the camera's azimuth is applied.
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const rx = p.e * cosY - p.n * sinY;
  const ry = p.e * sinY + p.n * cosY;

  // Then tilt about the horizontal axis. `forward` runs away from the eye; `up` is what
  // ends up as screen-vertical, and carries the altitude that makes this view worth having.
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const forward = ry * cosP - p.u * sinP;
  const up = ry * sinP + p.u * cosP;

  const eye = cam.distanceM + forward;
  if (eye <= 1) return null;

  // Perspective divide, normalised so a point at the focus distance is drawn at 1:1.
  const k = cam.distanceM / eye;
  const pxPerM = Math.min(view.width, view.height) / cam.scaleM;

  return {
    x: view.width / 2 + rx * k * pxPerM,
    y: view.height / 2 - up * k * pxPerM,
    depth: eye,
  };
}
