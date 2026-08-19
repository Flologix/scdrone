import { describe, expect, test } from "vitest";
import { claim, emptyOwnership, ownerOf, release, releaseAgent, unitsOwnedBy } from "./ownership.js";

describe("claim", () => {
  test("claims free units", () => {
    const r = claim(emptyOwnership(), "a-1", ["u-1", "u-2"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(unitsOwnedBy(r.ownership, "a-1").sort()).toEqual(["u-1", "u-2"]);
  });

  test("refuses a unit already owned by another agent", () => {
    const first = claim(emptyOwnership(), "a-1", ["u-1"]);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = claim(first.ownership, "a-2", ["u-1", "u-2"]);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.conflicts).toEqual([{ unitId: "u-1", ownedBy: "a-1" }]);
  });

  test("a refused claim takes nothing — it is all or nothing", () => {
    // Partially applying a claim would leave an agent owning units it does not know it
    // has, which is worse than refusing outright.
    const first = claim(emptyOwnership(), "a-1", ["u-1"]);
    if (!first.ok) throw new Error("setup");
    const second = claim(first.ownership, "a-2", ["u-1", "u-2"]);
    if (second.ok) throw new Error("expected refusal");
    expect(ownerOf(first.ownership, "u-2")).toBeNull();
  });

  test("re-claiming its own units is allowed and idempotent", () => {
    // Rehydration after restart re-claims what the agent already owns.
    const first = claim(emptyOwnership(), "a-1", ["u-1"]);
    if (!first.ok) throw new Error("setup");
    const again = claim(first.ownership, "a-1", ["u-1", "u-2"]);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(unitsOwnedBy(again.ownership, "a-1").sort()).toEqual(["u-1", "u-2"]);
  });

  test("does not mutate the input", () => {
    const before = emptyOwnership();
    claim(before, "a-1", ["u-1"]);
    expect(before.size).toBe(0);
  });

  test("an empty claim succeeds and changes nothing", () => {
    const r = claim(emptyOwnership(), "a-1", []);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ownership.size).toBe(0);
  });
});

describe("release", () => {
  test("releases named units only", () => {
    const c = claim(emptyOwnership(), "a-1", ["u-1", "u-2"]);
    if (!c.ok) throw new Error("setup");
    const after = release(c.ownership, ["u-1"]);
    expect(ownerOf(after, "u-1")).toBeNull();
    expect(ownerOf(after, "u-2")).toBe("a-1");
  });

  test("releasing an unowned unit is a no-op, not an error", () => {
    expect(release(emptyOwnership(), ["u-9"]).size).toBe(0);
  });

  test("releaseAgent drops everything that agent held", () => {
    const a = claim(emptyOwnership(), "a-1", ["u-1", "u-2"]);
    if (!a.ok) throw new Error("setup");
    const b = claim(a.ownership, "a-2", ["u-3"]);
    if (!b.ok) throw new Error("setup");
    const after = releaseAgent(b.ownership, "a-1");
    expect(unitsOwnedBy(after, "a-1")).toEqual([]);
    expect(unitsOwnedBy(after, "a-2")).toEqual(["u-3"]);
  });
});

describe("ownerOf", () => {
  test("returns null for a unit nobody owns", () => {
    expect(ownerOf(emptyOwnership(), "u-1")).toBeNull();
  });

  test("exactly one owner per unit is representable", () => {
    // The type makes divided ownership unrepresentable: a Map has one value per key.
    const a = claim(emptyOwnership(), "a-1", ["u-1"]);
    if (!a.ok) throw new Error("setup");
    expect(claim(a.ownership, "a-2", ["u-1"]).ok).toBe(false);
  });
});
