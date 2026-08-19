import { describe, expect, test } from "vitest";
import { deconflict, type Claim } from "./deconflict.js";
import { vec3, ZERO } from "./vec3.js";

const claim = (
  unitId: string,
  owner: Claim["owner"],
  p: { e: number; n: number; u: number },
  v = ZERO,
): Claim => ({ unitId, owner, at: p, velocity: v });

const pilot = { kind: "pilot" } as const;
const agent = (id: string) => ({ kind: "agent", agentId: id }) as const;

describe("ownership arbitration", () => {
  test("reports nothing when no unit is claimed twice", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", agent("g1"), vec3(500, 0, 0))];
    expect(deconflict(c, 5).filter((x) => x.kind === "contested_unit")).toEqual([]);
  });

  test("flags a unit claimed by two agents", () => {
    const c = [claim("a", agent("g1"), vec3(0, 0, 0)), claim("a", agent("g2"), vec3(100, 0, 0))];
    const contested = deconflict(c, 5).find((x) => x.kind === "contested_unit");
    expect(contested).toBeDefined();
    expect(contested!.message).toMatch(/a.*g1.*g2/);
  });

  test("does not flag a pilot overriding an agent — the pilot always wins", () => {
    const c = [claim("a", agent("g1"), vec3(0, 0, 0)), claim("a", pilot, vec3(100, 0, 0))];
    expect(deconflict(c, 5).filter((x) => x.kind === "contested_unit")).toEqual([]);
  });
});

describe("separation — now genuinely 3D", () => {
  test("flags two units routed into the same point", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(0, 0, 0))];
    const s = deconflict(c, 5).find((x) => x.kind === "separation");
    expect(s).toBeDefined();
    expect(s!.message).toMatch(/a.*b/);
  });

  test("vertical separation counts toward the distance, not as a special case", () => {
    // 4 m apart horizontally, 3 m vertically → exactly 5 m.
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(4, 0, 3))];
    expect(deconflict(c, 5).filter((x) => x.kind === "separation")).toEqual([]);
    expect(deconflict(c, 6).filter((x) => x.kind === "separation")).toHaveLength(1);
  });

  test("purely vertical separation is sufficient on its own", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(0, 0, 20))];
    expect(deconflict(c, 5).filter((x) => x.kind === "separation")).toEqual([]);
  });

  test("never compares a unit against itself", () => {
    expect(deconflict([claim("a", pilot, vec3(0, 0, 0))], 5)).toEqual([]);
  });

  test("two claims on the SAME unit are not a separation conflict", () => {
    // The same aircraft cannot collide with itself; that is a contested_unit finding.
    const c = [claim("a", agent("g1"), vec3(0, 0, 0)), claim("a", agent("g2"), vec3(0, 0, 0))];
    expect(deconflict(c, 5).filter((x) => x.kind === "separation")).toEqual([]);
  });
});

describe("predicted conflicts", () => {
  test("warns about a collision course, even though the units are far apart now", () => {
    // 400 m apart, closing at 20 m/s → meet in 20 s. Present separation looks fine.
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(10, 0, 0)),
      claim("b", agent("g1"), vec3(400, 0, 0), vec3(-10, 0, 0)),
    ];
    const conflicts = deconflict(c, 5);
    expect(conflicts.filter((x) => x.kind === "separation")).toEqual([]);
    const pred = conflicts.find((x) => x.kind === "predicted");
    expect(pred).toBeDefined();
    if (pred?.kind === "predicted") {
      expect(pred.inSeconds).toBeCloseTo(20, 0);
      expect(pred.distanceM).toBeCloseTo(0, 1);
      expect(pred.message).toMatch(/20 s/);
    }
  });

  test("does not warn about units flying parallel", () => {
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(10, 0, 0)),
      claim("b", pilot, vec3(0, 50, 0), vec3(10, 0, 0)),
    ];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("does not warn about units already separating", () => {
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(-10, 0, 0)),
      claim("b", pilot, vec3(100, 0, 0), vec3(10, 0, 0)),
    ];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("does not warn when the closure resolves above the separation floor", () => {
    // Converging, but the closest they ever get is 60 m.
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(10, 0, 0)),
      claim("b", pilot, vec3(400, 60, 0), vec3(-10, 0, 0)),
    ];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("a present separation breach is reported once, not also as predicted", () => {
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(1, 0, 0)),
      claim("b", pilot, vec3(2, 0, 0), vec3(-1, 0, 0)),
    ];
    const conflicts = deconflict(c, 5);
    expect(conflicts.filter((x) => x.kind === "separation")).toHaveLength(1);
    expect(conflicts.filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("stationary units never produce a prediction", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(500, 0, 0))];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("catches a purely vertical conflict — one climbing into another", () => {
    // The case a horizontal-distance check would miss entirely.
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(0, 0, 5)),
      claim("b", pilot, vec3(0, 0, 50), ZERO),
    ];
    const pred = deconflict(c, 5).find((x) => x.kind === "predicted");
    expect(pred).toBeDefined();
    if (pred?.kind === "predicted") expect(pred.inSeconds).toBeCloseTo(10, 0);
  });

  test("respects a supplied horizon", () => {
    // Closing so slowly that the conflict is 1000 s away; a 60 s horizon should not
    // report it, because at t=60 they are still 94 m apart.
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(0.05, 0, 0)),
      claim("b", pilot, vec3(100, 0, 0), vec3(-0.05, 0, 0)),
    ];
    expect(deconflict(c, 5, 60).filter((x) => x.kind === "predicted")).toEqual([]);
  });
});

describe("determinism", () => {
  test("produces the same conflicts across calls", () => {
    const c = [
      claim("a", agent("g1"), vec3(0, 0, 0), vec3(5, 0, 0)),
      claim("a", agent("g2"), vec3(0, 0, 0)),
      claim("b", pilot, vec3(1, 0, 0)),
    ];
    expect(deconflict(c, 5)).toEqual(deconflict(c, 5));
  });
});
