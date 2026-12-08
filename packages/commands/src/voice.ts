// Spoken orders → Commands. A grammar, not a model.
//
// The vocabulary is nine verbs over named things — groups, aircraft, formations, compass
// directions — which is exactly what a grammar does well and a language model does
// unreliably (CLAUDE.md: a 7B could not turn "80 m north" into a coordinate). It is also
// instant and works offline, which matters when the order is "halt".
//
// Shape of an order: [who] <verb phrase>.
//
//   who        "all" · "group two" · "aircraft three" / "unit 3" / a name ("falcon one") ·
//              "aircraft one and three" · omitted → the current selection
//   verbs      halt · land · take off [to N] · move/go <direction> N [metres] ·
//              form <formation> · orbit <aircraft> [radius N] · follow <aircraft> ·
//              look at <aircraft>
//
// Speech-to-text writes numbers both ways ("200", "two hundred") and mishears the small
// ones ("to"/"too" for two, "for" for four), so numbers are read from words, and the
// homophones are taken as numbers only where a number is expected.

import type { Command } from "./command.js";
import { FORMATION_IDS, FORMATION_LABELS, normalizeFormationId, type FormationId } from "./formations.js";
import type { LatLng, UnitId } from "./types.js";

export type VoiceUnit = { id: UnitId; name: string; sysid: number; position: LatLng | null };
export type VoiceContext = {
  units: readonly VoiceUnit[];
  /** Control groups, as the map holds them: group number → sysids. */
  groups: ReadonlyMap<number, readonly number[]>;
  /** The current selection, by sysid. */
  selected: readonly number[];
};

export type VoiceResult =
  | {
      ok: true;
      command: Command;
      /** What the operator hears back before it flies, e.g. "Group 2, 3 aircraft: move north 200 metres". */
      readback: string;
      /** Safe to execute without a confirm: halt and land only ever bring aircraft to rest. */
      immediate: boolean;
    }
  | { ok: false; reason: string; heard: string };

/** Defaults for what an operator usually leaves unsaid. */
export const VOICE_DEFAULTS = { takeoffAltM: 15, orbitRadiusM: 40 } as const;

const ONES: Record<string, number> = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
/** Misheard small numbers, accepted only where a number is expected. */
const HOMOPHONES: Record<string, number> = { to: 2, too: 2, for: 4, won: 1, ate: 8, tree: 3 };

const DIRECTIONS: Record<string, number> = {
  north: 0, northeast: 45, east: 90, southeast: 135, south: 180, southwest: 225, west: 270, northwest: 315,
};

/**
 * Read a number starting at words[i]: digits ("200"), or words ("two hundred and fifty",
 * "a hundred", "twenty five", and the radio habit "one fifty" = 150). Returns the value
 * and how many words it used, or null. With `allowHomophones`, a lone "to"/"for"/… counts
 * as its number — for slots where only a number can follow ("group to").
 */
export function readNumber(words: readonly string[], i: number, allowHomophones = false): { value: number; used: number } | null {
  const first = words[i];
  if (first == null) return null;
  if (/^\d+(\.\d+)?$/.test(first)) return { value: Number(first), used: 1 };

  // Collect the run of number words; "a" only before "hundred", "and" only between numbers.
  const isNum = (x: string) => ONES[x] != null || TENS[x] != null || x === "hundred" || x === "thousand";
  const run: string[] = [];
  let j = i;
  for (; j < words.length; j++) {
    const x = words[j]!;
    const prev = run[run.length - 1];
    // Two digit-words in a row ("one two") are not one number in English — spoken digit by
    // digit, that is a callsign, which spells() reads. Stop rather than add them.
    if (ONES[x] != null && prev != null && ONES[prev] != null) break;
    if (isNum(x)) { run.push(x); continue; }
    if (x === "a" && run.length === 0 && words[j + 1] === "hundred") continue;
    // "and" joins only after hundred/thousand: "two hundred and fifty", but "one and three"
    // is two numbers.
    if (x === "and" && (prev === "hundred" || prev === "thousand") && isNum(words[j + 1] ?? "")) continue;
    break;
  }
  if (run.length === 0) {
    const h = allowHomophones ? HOMOPHONES[first] : undefined;
    return h == null ? null : { value: h, used: 1 };
  }
  // "one fifty", "two twenty five": a digit then a tens word is hundreds, as on the radio.
  if (ONES[run[0]!]! < 10 && TENS[run[1] ?? ""] != null && !run.includes("hundred")) {
    return { value: ONES[run[0]!]! * 100 + TENS[run[1]!]! + (ONES[run[2] ?? ""] ?? 0), used: j - i };
  }
  let total = 0;
  let current = 0;
  for (const x of run) {
    if (x === "hundred") current = (current || 1) * 100;
    else if (x === "thousand") { total += (current || 1) * 1000; current = 0; }
    else current += ONES[x] ?? TENS[x]!;
  }
  return { value: total + current, used: j - i };
}

/** Lowercase, words only; "take-off" → "take off", "north-east" → "northeast". */
export function normalize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/north[\s-]+east/g, "northeast").replace(/north[\s-]+west/g, "northwest")
    .replace(/south[\s-]+east/g, "southeast").replace(/south[\s-]+west/g, "southwest")
    .replace(/(\d)\s*(m|metres|meters)\b/g, "$1 metres")
    .replace(/[^a-z0-9.\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && w !== ".")
    .map((w) => w.replace(/\.$/, ""));
}

/** A name as words: "Falcon-1" → ["falcon", "1"], so "falcon one" can match it. */
function nameWords(name: string): string[] {
  return name.toLowerCase().replace(/(\d+)/g, " $1 ").replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/);
}

/** Digits read one word each, as callsigns are: "one two" → "12". */
function readDigits(words: readonly string[], i: number): { digits: string; used: number } | null {
  let j = i;
  let digits = "";
  for (; j < words.length; j++) {
    const w = words[j]!;
    const d = /^\d$/.test(w) ? w : ONES[w] != null && ONES[w]! < 10 ? String(ONES[w]) : null;
    if (d == null) break;
    digits += d;
  }
  return digits ? { digits, used: j - i } : null;
}

/** Does `words` at i spell `target` (number words allowed for digits)? Returns words used. */
function spells(words: readonly string[], i: number, target: readonly string[]): number {
  let j = i;
  for (const t of target) {
    if (/^\d+$/.test(t)) {
      // "falcon twelve", "falcon 12", or digit by digit, "falcon one two".
      const n = readNumber(words, j, true);
      const d = readDigits(words, j);
      if (n && n.value === Number(t)) j += n.used;
      else if (d && d.digits === t) j += d.used;
      else return 0;
    } else {
      if (words[j] !== t) return 0;
      j++;
    }
  }
  return j - i;
}

/** An aircraft named at words[i]: by its name, or "aircraft/unit/drone N" (sysid). */
function readUnit(words: readonly string[], i: number, ctx: VoiceContext): { unit: VoiceUnit; used: number } | null {
  // Longest name first, so "falcon one two" is Falcon-12, not Falcon-1 followed by "two".
  const byLength = [...ctx.units].sort((a, b) =>
    nameWords(b.name).length - nameWords(a.name).length || b.name.length - a.name.length);
  for (const u of byLength) {
    const used = spells(words, i, nameWords(u.name));
    if (used) return { unit: u, used };
  }
  if (["aircraft", "unit", "drone", "number"].includes(words[i] ?? "")) {
    const n = readNumber(words, i + 1, true);
    const u = n && ctx.units.find((x) => x.sysid === n.value);
    if (u) return { unit: u, used: 1 + n!.used };
  }
  return null;
}

type Who = { sysids: number[]; label: string; used: number };

function readWho(words: readonly string[], ctx: VoiceContext): Who | null | { error: string } {
  const w0 = words[0];
  if (w0 === "all" || w0 === "everyone" || w0 === "everybody") {
    const used = ["units", "aircraft", "drones"].includes(words[1] ?? "") ? 2 : 1;
    return { sysids: ctx.units.map((u) => u.sysid), label: "All units", used };
  }
  if (w0 === "group" || w0 === "squad") {
    const n = readNumber(words, 1, true);
    if (!n) return { error: "which group? say \"group\" and a number" };
    const g = ctx.groups.get(n.value);
    if (!g?.length) return { error: `group ${n.value} is empty — select aircraft and press Ctrl+${n.value}` };
    return { sysids: [...g], label: `Group ${n.value}`, used: 1 + n.used };
  }
  if (w0 === "selected" || w0 === "selection") return { sysids: [...ctx.selected], label: "Selection", used: 1 };

  // One or more aircraft: "aircraft one and three", "falcon one, falcon two".
  const picked: VoiceUnit[] = [];
  let i = 0;
  for (;;) {
    const u = readUnit(words, i, ctx);
    if (u) { picked.push(u.unit); i += u.used; }
    else if (picked.length && (words[i - 1] === "and" || ["aircraft", "unit", "drone"].includes(words[0]!))) {
      // "aircraft one and three": the second needs no noun.
      const n = readNumber(words, i, true);
      const v = n && ctx.units.find((x) => x.sysid === n.value);
      if (v) { picked.push(v); i += n!.used; } else break;
    } else break;
    if (words[i] === "and") { i++; continue; }
    break;
  }
  if (picked.length) {
    if (words[i - 1] === "and") i--;
    return { sysids: picked.map((u) => u.sysid), label: picked.map((u) => u.name).join(", "), used: i };
  }
  return null;
}

function readDistance(words: readonly string[], i: number): { metres: number; used: number } | null {
  const n = readNumber(words, i);
  if (!n) return null;
  let used = n.used;
  const unit = words[i + used];
  let metres = n.value;
  if (["metres", "meters", "meter", "metre", "m"].includes(unit ?? "")) used++;
  else if (["kilometre", "kilometer", "kilometres", "kilometers", "k", "km", "klick", "klicks"].includes(unit ?? "")) { metres *= 1000; used++; }
  else if (unit === "feet" || unit === "foot" || unit === "ft") { metres *= 0.3048; used++; }
  return { metres: Math.round(metres * 10) / 10, used };
}

function formation(words: readonly string[], i: number): FormationId | null {
  const rest = words.slice(i).filter((w) => !["a", "an", "the", "formation", "up", "into", "in"].includes(w));
  for (let n = Math.min(3, rest.length); n >= 1; n--) {
    const phrase = rest.slice(0, n).join(" ");
    const id = normalizeFormationId(phrase)
      ?? FORMATION_IDS.find((f) => FORMATION_LABELS[f].toLowerCase() === phrase || f.replace("_", " ") === phrase);
    if (id) return id;
  }
  return null;
}

const plural = (n: number) => `${n} aircraft`;
const fmtM = (m: number) => (m >= 1000 ? `${m / 1000} kilometres` : `${m} metres`);

export function parseUtterance(text: string, ctx: VoiceContext): VoiceResult {
  const heard = text.trim();
  const fail = (reason: string): VoiceResult => ({ ok: false, reason, heard });
  let words = normalize(text);
  // Politeness and radio habit carry no meaning.
  words = words.filter((w, k) => !(["please", "now", "okay", "ok", "uh", "um", "over"].includes(w) && !(w === "now" && k === 0)));
  if (!words.length) return fail("nothing heard");

  const who = readWho(words, ctx);
  if (who && "error" in who) return fail(who.error);
  const sysids = who ? who.sysids : [...ctx.selected];
  const label = who ? who.label : "Selection";
  let rest = who ? words.slice(who.used) : words;
  // "group two, move…" — a stray "comma" word, or a repeated verb lead-in.
  if (rest[0] === "then") rest = rest.slice(1);
  if (!sysids.length) return fail("no aircraft — select some, or say which (\"all\", \"group one\", \"aircraft two\")");

  const idOf = new Map(ctx.units.map((u) => [u.sysid, u.id]));
  const units = sysids.map((s) => idOf.get(s)).filter((x): x is UnitId => x != null);
  if (!units.length) return fail("those aircraft are not registered");
  const who_ = `${label}, ${plural(units.length)}`;
  const v = rest[0] ?? "";
  const ok = (command: Command, what: string, immediate = false): VoiceResult =>
    ({ ok: true, command, readback: `${who_}: ${what}`, immediate });

  if (["halt", "stop", "hold", "freeze", "brake"].includes(v)) return ok({ verb: "halt", units }, "halt", true);
  if (v === "land" || (v === "come" && rest[1] === "down")) return ok({ verb: "land", units }, "land", true);

  if ((v === "take" && rest[1] === "off") || v === "takeoff" || v === "launch" || (v === "lift" && rest[1] === "off")) {
    let i = v === "take" || v === "lift" ? 2 : 1;
    if (["to", "at"].includes(rest[i] ?? "")) i++;
    const d = readDistance(rest, i);
    const alt = d?.metres ?? VOICE_DEFAULTS.takeoffAltM;
    return ok({ verb: "takeoff", units, alt }, `take off to ${fmtM(alt)}`);
  }

  if (["move", "go", "fly", "head", "proceed"].includes(v)) {
    let i = 1;
    let bearing: number | null = null;
    let dist: { metres: number; used: number } | null = null;
    // Either order: "north two hundred" or "two hundred metres north".
    for (let k = 0; k < 2; k++) {
      const w = rest[i];
      if (w && DIRECTIONS[w] != null && bearing == null) { bearing = DIRECTIONS[w]!; i++; continue; }
      if ((w === "bearing" || w === "heading") && bearing == null) {
        const n = readNumber(rest, i + 1);
        if (n) { bearing = n.value % 360; i += 1 + n.used; if (rest[i] === "degrees") i++; continue; }
      }
      if (dist == null) { const d = readDistance(rest, i); if (d) { dist = d; i += d.used; continue; } }
    }
    if (bearing == null) return fail("which way? say a direction — north, southwest — or \"bearing\" and degrees");
    if (dist == null) return fail("how far? say a distance, e.g. \"two hundred metres\"");
    const dir = Object.entries(DIRECTIONS).find(([, b]) => b === bearing)?.[0] ?? `bearing ${bearing}°`;
    return ok({ verb: "move", units, bearingDeg: bearing, distanceM: dist.metres }, `move ${dir} ${fmtM(dist.metres)}`);
  }

  if (v === "form" || v === "formation" || v === "assume") {
    const f = formation(rest, 1);
    if (!f) return fail(`which formation? ${FORMATION_IDS.map((x) => FORMATION_LABELS[x].toLowerCase()).join(", ")}`);
    return ok({ verb: "form_up", units, shape: f }, `form ${FORMATION_LABELS[f].toLowerCase()}`);
  }

  const target = (i: number) => readUnit(rest, rest[i] === "the" ? i + 1 : i, ctx);
  if (v === "orbit" || v === "circle") {
    const t = target(1);
    if (!t) return fail("orbit what? name an aircraft, e.g. \"orbit aircraft three\"");
    if (!t.unit.position) return fail(`${t.unit.name} has no position yet`);
    let radius: number = VOICE_DEFAULTS.orbitRadiusM;
    // Whisper (base.en) heard "radius" as "radio" in testing; silently orbiting at the
    // default instead would be the worst way to get it wrong.
    const ri = rest.findIndex((w) => ["radius", "radio", "radios", "radii"].includes(w));
    if (ri >= 0) { const d = readDistance(rest, ri + 1); if (d) radius = d.metres; }
    return ok({ verb: "orbit", units: units.filter((u) => u !== t.unit.id), around: t.unit.position, radius },
      `orbit ${t.unit.name}, radius ${fmtM(radius)}`);
  }
  if (v === "follow" || v === "escort") {
    const t = target(1);
    if (!t) return fail("follow whom? name an aircraft");
    const followers = units.filter((u) => u !== t.unit.id);
    if (!followers.length) return fail(`${t.unit.name} cannot follow itself`);
    return ok({ verb: "follow", units: followers, target: t.unit.id }, `follow ${t.unit.name}`);
  }
  if ((v === "look" && rest[1] === "at") || v === "face" || v === "watch") {
    const t = target(v === "look" ? 2 : 1);
    if (!t) return fail("look at what? name an aircraft");
    if (!t.unit.position) return fail(`${t.unit.name} has no position yet`);
    return ok({ verb: "look_at", units: units.filter((u) => u !== t.unit.id), at: t.unit.position }, `look at ${t.unit.name}`);
  }

  return fail(v ? `"${rest.join(" ")}" is not an order I know — try halt, land, take off, move, form, orbit, follow, look at` : "say what to do");
}

/** Words that confirm or cancel a pending spoken order. */
export function voiceReply(text: string): "confirm" | "cancel" | null {
  const w = normalize(text).join(" ");
  if (/^(confirm|confirmed|execute|affirmative|yes|go|do it|send it)\b/.test(w)) return "confirm";
  if (/^(cancel|abort|negative|no|belay|scratch that|never mind|nevermind)\b/.test(w)) return "cancel";
  return null;
}
