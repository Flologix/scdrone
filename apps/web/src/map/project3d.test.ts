// The 2D map cannot show altitude: a `stack` formation, which layers units vertically,
// renders as one dot. This projection exists to make the vertical dimension visible.

import { describe, expect, test } from "vitest";
import { defaultCamera, project3d, type Camera } from "./project3d";

const view = { width: 320, height: 240 };
// Looking from due south, level with the fleet: the simplest orientation to reason about.
const cam: Camera = { ...defaultCamera(), yawDeg: 0, pitchDeg: 0, distanceM: 200, scaleM: 200 };

describe("project3d", () => {
  test("the frame origin lands in the middle of the viewport", () => {
    const p = project3d({ e: 0, n: 0, u: 0 }, cam, view);
    expect(p).not.toBeNull();
    expect(p!.x).toBeCloseTo(view.width / 2, 6);
    expect(p!.y).toBeCloseTo(view.height / 2, 6);
  });

  test("altitude moves a unit UP the screen", () => {
    // Screen y grows downward, so higher altitude must give a smaller y.
    const ground = project3d({ e: 0, n: 0, u: 0 }, cam, view)!;
    const high = project3d({ e: 0, n: 0, u: 50 }, cam, view)!;
    expect(high.y).toBeLessThan(ground.y);
  });

  test("altitude is the only thing that separates a stacked column", () => {
    // Exactly the case the 2D map cannot show.
    const a = project3d({ e: 0, n: 0, u: 0 }, cam, view)!;
    const b = project3d({ e: 0, n: 0, u: 20 }, cam, view)!;
    const c = project3d({ e: 0, n: 0, u: 40 }, cam, view)!;
    expect(new Set([a.y, b.y, c.y]).size).toBe(3);
    expect(a.x).toBeCloseTo(b.x, 6);
    expect(b.x).toBeCloseTo(c.x, 6);
  });

  test("yaw rotates the scene about the vertical axis", () => {
    const east = { e: 50, n: 0, u: 0 };
    const from0 = project3d(east, cam, view)!;
    const from90 = project3d(east, { ...cam, yawDeg: 90 }, view)!;
    expect(from0.x).not.toBeCloseTo(from90.x, 1);
  });

  test("a point behind the camera is culled rather than mirrored", () => {
    // The eye sits south of the focus looking north, so +n is away and −n comes toward
    // and then past it. Without the cull, a point behind reappears in front, flipped.
    const infront = project3d({ e: 0, n: 5_000, u: 0 }, { ...cam, distanceM: 100 }, view);
    expect(infront).not.toBeNull();
    const behind = project3d({ e: 0, n: -5_000, u: 0 }, { ...cam, distanceM: 100 }, view);
    expect(behind).toBeNull();
  });

  test("depth increases with distance from the camera, for painter ordering", () => {
    const near = project3d({ e: 0, n: -50, u: 0 }, cam, view)!;
    const far = project3d({ e: 0, n: 50, u: 0 }, cam, view)!;
    expect(far.depth).toBeGreaterThan(near.depth);
  });

  test("pitching down puts the horizon higher and the ground below it", () => {
    const looking = { ...cam, pitchDeg: 35 };
    const origin = project3d({ e: 0, n: 0, u: 0 }, looking, view)!;
    const north = project3d({ e: 0, n: 80, u: 0 }, looking, view)!;
    // Further away along the ground reads as higher up the screen when looking down.
    expect(north.y).toBeLessThan(origin.y);
  });

  test("scaleM zooms without moving the centre", () => {
    const wide = project3d({ e: 40, n: 0, u: 0 }, { ...cam, scaleM: 400 }, view)!;
    const tight = project3d({ e: 40, n: 0, u: 0 }, { ...cam, scaleM: 100 }, view)!;
    expect(Math.abs(tight.x - view.width / 2)).toBeGreaterThan(Math.abs(wide.x - view.width / 2));
  });
});

describe("defaultCamera", () => {
  test("looks down at the fleet from behind, not from directly overhead", () => {
    // Straight down would reproduce the 2D map and show no altitude at all.
    const c = defaultCamera();
    expect(c.pitchDeg).toBeGreaterThan(5);
    expect(c.pitchDeg).toBeLessThan(75);
  });
});
