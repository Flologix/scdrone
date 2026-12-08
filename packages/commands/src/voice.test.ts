import { describe, expect, test } from "vitest";
import { parseUtterance, readNumber, voiceReply, normalize, type VoiceContext } from "./voice.js";

const P = (lat: number, lng: number) => ({ lat, lng });
const ctx: VoiceContext = {
  units: [
    { id: "u1", name: "Falcon-1", sysid: 1, position: P(-35.3632, 149.1652) },
    { id: "u2", name: "Aircraft 2", sysid: 2, position: P(-35.3633, 149.1655) },
    { id: "u3", name: "Aircraft 3", sysid: 3, position: P(-35.3634, 149.1658) },
    { id: "u12", name: "Falcon-12", sysid: 12, position: null },
  ],
  groups: new Map([[1, [1, 2]], [2, [2, 3]]]),
  selected: [3],
};
const parse = (t: string) => parseUtterance(t, ctx);
const cmd = (t: string) => {
  const r = parse(t);
  if (!r.ok) throw new Error(`"${t}" → ${r.reason}`);
  return r.command;
};

describe("readNumber", () => {
  test.each([
    ["200", 200], ["two hundred", 200], ["a hundred", 100], ["two hundred and fifty", 250],
    ["twenty five", 25], ["one fifty", 150], ["two twenty five", 225], ["fifteen", 15],
    ["one thousand five hundred", 1500], ["three", 3],
  ])("%s → %d", (text, n) => {
    const r = readNumber(normalize(text), 0);
    expect(r?.value).toBe(n);
    expect(r?.used).toBe(normalize(text).length);
  });

  test("homophones count only where asked, and only alone", () => {
    expect(readNumber(["to"], 0)).toBeNull();
    expect(readNumber(["to"], 0, true)?.value).toBe(2);
    expect(readNumber(["for"], 0, true)?.value).toBe(4);
  });

  test("stops at the first word that is not part of the number", () => {
    expect(readNumber(normalize("two hundred metres north"), 0)).toEqual({ value: 200, used: 2 });
  });
});

describe("who", () => {
  test("the same order, every way of naming the aircraft", () => {
    expect(cmd("all units halt").units).toEqual(["u1", "u2", "u3", "u12"]);
    expect(cmd("everyone stop").units).toEqual(["u1", "u2", "u3", "u12"]);
    expect(cmd("group two halt").units).toEqual(["u2", "u3"]);
    expect(cmd("group 2 halt").units).toEqual(["u2", "u3"]);
    expect(cmd("group to halt").units).toEqual(["u2", "u3"]); // speech-to-text's "two"
    expect(cmd("aircraft three land").units).toEqual(["u3"]);
    expect(cmd("unit 2 land").units).toEqual(["u2"]);
    expect(cmd("falcon one land").units).toEqual(["u1"]);
    expect(cmd("Falcon-1, land.").units).toEqual(["u1"]);
    expect(cmd("aircraft one and three halt").units).toEqual(["u1", "u3"]);
    expect(cmd("halt").units).toEqual(["u3"]); // the selection
  });

  test("the longer name wins, and callsigns may be read digit by digit", () => {
    expect(cmd("falcon twelve halt").units).toEqual(["u12"]);
    expect(cmd("falcon one two halt").units).toEqual(["u12"]); // radio style: "one two" is 12
    expect(cmd("falcon one halt").units).toEqual(["u1"]);
  });

  test("\"one and three\" is two aircraft, not four", () => {
    expect(readNumber(normalize("one and three"), 0)).toEqual({ value: 1, used: 1 });
  });

  test("nothing to command is said plainly", () => {
    const r = parseUtterance("halt", { ...ctx, selected: [] });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/no aircraft/) });
    expect(parse("group nine halt")).toMatchObject({ ok: false, reason: expect.stringMatching(/group 9 is empty/) });
  });
});

describe("verbs", () => {
  test("halt and land run at once; nothing else does", () => {
    expect(parse("halt")).toMatchObject({ ok: true, immediate: true, command: { verb: "halt" } });
    expect(parse("land")).toMatchObject({ ok: true, immediate: true, command: { verb: "land" } });
    for (const t of ["take off", "move north 100", "form wedge", "orbit falcon one", "follow falcon one", "look at falcon one"]) {
      expect(parse(t), t).toMatchObject({ ok: true, immediate: false });
    }
  });

  test("take off, with and without an altitude", () => {
    expect(cmd("take off")).toMatchObject({ verb: "takeoff", alt: 15 });
    expect(cmd("takeoff to twenty metres")).toMatchObject({ verb: "takeoff", alt: 20 });
    expect(cmd("group one take-off to 30")).toMatchObject({ verb: "takeoff", alt: 30, units: ["u1", "u2"] });
    expect(cmd("launch to fifty feet").verb).toBe("takeoff");
  });

  test("move: direction and distance in either order, in words or digits", () => {
    const want = { verb: "move", bearingDeg: 0, distanceM: 200 };
    expect(cmd("move north 200 metres")).toMatchObject(want);
    expect(cmd("move north two hundred")).toMatchObject(want);
    expect(cmd("go two hundred meters north")).toMatchObject(want);
    expect(cmd("fly 200m north")).toMatchObject(want);
    expect(cmd("all units move north-east one fifty")).toMatchObject({ bearingDeg: 45, distanceM: 150 });
    expect(cmd("move bearing 120 degrees 1 kilometre")).toMatchObject({ bearingDeg: 120, distanceM: 1000 });
  });

  test("move without a direction or a distance asks for it", () => {
    expect(parse("move 200 metres")).toMatchObject({ ok: false, reason: expect.stringMatching(/which way/) });
    expect(parse("move north")).toMatchObject({ ok: false, reason: expect.stringMatching(/how far/) });
  });

  test("formations by id, alias, or the name the UI shows", () => {
    expect(cmd("form wedge")).toMatchObject({ verb: "form_up", shape: "wedge" });
    expect(cmd("form up in a column")).toMatchObject({ shape: "column" });
    expect(cmd("form arrowhead")).toMatchObject({ shape: "wedge" });
    expect(cmd("formation grid")).toMatchObject({ shape: "square" });
    expect(cmd("form diagonal left")).toMatchObject({ shape: "echelon_left" });
    expect(cmd("form echelon right")).toMatchObject({ shape: "echelon_right" });
    expect(parse("form blob")).toMatchObject({ ok: false, reason: expect.stringMatching(/which formation/) });
  });

  test("orbit, follow and look at name a reference aircraft, which is never in its own order", () => {
    expect(cmd("group one orbit aircraft three radius 60")).toMatchObject({ verb: "orbit", units: ["u1", "u2"], around: ctx.units[2]!.position, radius: 60 });
    expect(cmd("all orbit falcon one")).toMatchObject({ units: ["u2", "u3", "u12"], radius: 40 });
    expect(cmd("group two follow falcon one")).toMatchObject({ verb: "follow", units: ["u2", "u3"], target: "u1" });
    expect(cmd("look at the falcon one")).toMatchObject({ verb: "look_at", units: ["u3"], at: ctx.units[0]!.position });
    expect(parse("aircraft three follow aircraft three")).toMatchObject({ ok: false, reason: expect.stringMatching(/itself/) });
    expect(parse("orbit falcon twelve")).toMatchObject({ ok: false, reason: expect.stringMatching(/no position/) });
  });

  test("anything else is refused with the vocabulary, never guessed at", () => {
    const r = parse("do a barrel roll");
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/not an order I know/) });
  });

  test("readbacks say who and what", () => {
    expect(parse("group two move north two hundred")).toMatchObject({ readback: "Group 2, 2 aircraft: move north 200 metres" });
    expect(parse("halt")).toMatchObject({ readback: "Selection, 1 aircraft: halt" });
  });
});

describe("what Whisper actually wrote", () => {
  // Transcripts from whisper-tiny.en and whisper-base.en of Piper-synthesised orders
  // (2026-12-08). Capitals, stray full stops, "hold" for "halt", "radio" for "radius".
  test.each([
    ["All units hold.", { verb: "halt", units: ["u1", "u2", "u3", "u12"] }],
    ["Group 2, Move North 200 meters.", { verb: "move", units: ["u2", "u3"], bearingDeg: 0, distanceM: 200 }],
    ["Aircraft 3. Take off to 20 meters.", { verb: "takeoff", units: ["u3"], alt: 20 }],
    ["Group 1, Form Wedge.", { verb: "form_up", units: ["u1", "u2"], shape: "wedge" }],
    ["All units, orbit aircraft, 3, radius 60.", { verb: "orbit", radius: 60 }],
    ["All units, Orbit Aircraft 3, Radio 60.", { verb: "orbit", radius: 60 }],
    ["Falcon 1, Land", { verb: "land", units: ["u1"] }],
    ["Group 2. Follow Falcon 1.", { verb: "follow", units: ["u2", "u3"], target: "u1" }],
  ] as const)("%s", (heard, want) => expect(cmd(heard)).toMatchObject(want));

  test("confirm, as heard", () => {
    expect(voiceReply("confirm.")).toBe("confirm");
    expect(voiceReply("Confirm")).toBe("confirm");
  });
});

describe("voiceReply", () => {
  test.each([
    ["confirm", "confirm"], ["Confirmed.", "confirm"], ["execute", "confirm"], ["yes", "confirm"],
    ["cancel", "cancel"], ["abort", "cancel"], ["never mind", "cancel"], ["move north", null],
  ])("%s → %s", (t, r) => expect(voiceReply(t)).toBe(r));
});
