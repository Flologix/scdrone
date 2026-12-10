// The Fleet — executeOrder() plus everything that happens after it returns.
//
// executeOrder() is still the only path from a command to an aircraft; every order here
// goes through it. What the Fleet adds is the part an order needs once it is in the air:
//
//   * Tracking. Each unit of each order moves through sent → accepted → arrived (or
//     rejected, superseded, timed out), decided from autopilot acks and telemetry. A
//     caller — the map, an MCP client — can ask "did it happen?" and get an answer that
//     code decided rather than a model.
//   * Continuous orders. orbit and follow are behaviours, not destinations. The Fleet
//     re-issues their setpoints on a tick, holding every one to the envelope's hard
//     limits, and halts the units through executeOrder if a setpoint would break one.
//   * One owner per unit. A new order that reaches a unit supersedes whatever it was
//     doing, including a running orbit. The pilot needs no special preemption path: their
//     order is simply the latest.
//   * A battery watchdog. check() looks at the battery once, when an order is issued; an
//     orbit started at 25% would otherwise fly on through zero. Each tick, an airborne
//     aircraft below the reserve is landed — through execute(), so it is audited and
//     supersedes whoever was flying it. Code decides this, not the agent: nothing pushes
//     to an MCP client, and a model polling get_fleet is not a safety system.
//
// Setpoints for a continuous order are dispatched without a fresh audit row each. The
// order was audited once when issued; its setpoints are that order continuing, and a row
// per second would bury the log. They do not skip safety: each tick re-runs the same
// hard-limit check the order passed.

import {
  PLATFORM_MODES, RECOVERY_VERB, type VehicleClass,
  clearLandingSpot, distanceMeters, isContinuous, landingBlockers, orbitPhases, orbitStep, plan, targetViolations,
  pathObstruction, startSurvey, surveyComplete, surveyProgress, surveySkip, surveyStep, surveyTargets, type SurveyJob,
  type Command, type ContinuousCommand, type Envelope, type Issuer, type Order,
  type TelemetrySample, type UnitTarget, type Verdict, type WorldState,
} from "@scdrone/commands";
import type { Db } from "./db.js";
import { dispatch } from "./dispatch.js";
import { executeOrder, type ExecuteResult } from "./execute.js";
import type { Publisher } from "./mqttClient.js";
import {
  ackIsRefusal, deadlineMs, goalReached, ORDER_ACK_COMMANDS, TERMINAL, type UnitState,
} from "./progress.js";
import type { UnitRecord } from "./registry.js";

export type FleetDeps = {
  pool: Db;
  publisher: Publisher;
  commandPrefix: string;
  world: () => Promise<WorldState>;
  units: () => Promise<UnitRecord[]>;
  envelope: () => Promise<Envelope>;
  /** The latest raw sample for a sysid — heading, speed and mode live here, not in WorldState. */
  sample: (sysid: number) => TelemetrySample | null;
  now?: () => number;
  /** Injection points for tests. */
  execute?: typeof executeOrder;
  send?: typeof dispatch;
};

export type UnitProgress = {
  unitId: string;
  state: UnitState;
  /** Why it is in this state, when there is more to say: the ack, the autopilot's text. */
  detail: string | null;
  /** Metres from the order-time target, when the target is a position. */
  distanceM: number | null;
  /** True when this unit's telemetry has gone quiet. */
  stale: boolean;
  updatedAt: number;
};

export type OrderEvent = { at: number; unitId: string; kind: "ack" | "status"; text: string };

export type OrderStatus = {
  orderId: string;
  command: Command;
  issuedBy: Issuer;
  issuedAt: number;
  verdict: Verdict["kind"];
  /** Every unit has finished, or settled into a held continuous order. */
  done: boolean;
  units: UnitProgress[];
  events: OrderEvent[];
  /** How much of a task is done — a survey's lanes. Absent for plain orders. */
  progress?: { done: number; total: number; of: string; skipped?: number };
};

type Tracked = {
  status: OrderStatus;
  targets: Map<string, UnitTarget>;
  deadlines: Map<string, number>;
  /** How long each unit's deadline has been held while its telemetry was stale. */
  paused: Map<string, number>;
  lastTickAt: number;
  /** An operator approved it — the authority to fly below the battery reserve. */
  approved: boolean;
};

/** Orders the Fleet keeps working after dispatch: orbit and follow, and the survey job. */
type TaskCommand = ContinuousCommand | Extract<Command, { verb: "survey" }>;

type Task = {
  orderId: string;
  command: TaskCommand;
  units: Set<string>;
  phases: Map<string, number>;
  startedAt: number | null;
  lastSentAt: number;
  /** A survey's lanes and who is flying which (survey.ts). */
  job?: SurveyJob;
  /** The setpoints last sent, so a survey sends as soon as one changes, not on the next period. */
  lastKey?: string | undefined;
  /** When each survey unit's waypoint became blocked, while it stays blocked. */
  blockedSince?: Map<string, number>;
};

/** Telemetry older than this marks a unit stale. */
const STALE_MS = 3_000;
/** Continuous setpoints go out at most this often. The bridge bursts each goto. */
const TASK_PERIOD_MS = 1_000;
/** An orbit starts turning once every unit is on the ring, or after this long regardless. */
const ORBIT_START_MAX_WAIT_MS = 60_000;
/**
 * How long a survey unit waits on a blocked waypoint before it skips that lane. Long
 * enough for an operator to move whatever is in the way; short enough that the job does
 * not sit until a battery runs down, which is what waiting forever did in SITL.
 */
const SURVEY_BLOCKED_GIVE_UP_MS = 20_000;
/** Orders kept in memory for status queries. The database keeps the full history. */
const MAX_TRACKED = 500;
/** An autopilot's explanation arriving this soon after a refusal is attached to it. */
const STATUS_ATTACH_MS = 3_000;

/** How long an ack is kept for replay onto an order still being dispatched. */
const ACK_REPLAY_MS = 15_000;

/** The most a unit's deadline is held while its telemetry is stale. */
const MAX_BLIND_PAUSE_MS = 120_000;

/** STATUSTEXT severities that are worth putting on an order: EMERGENCY..WARNING. */
const STATUS_WORTH_SHOWING = 4;

/** Below this altitude an armed aircraft is on the ground, not flying. */
const AIRBORNE_MIN_ALT_M = 1;
// The modes this platform flies each kind of vehicle in are PLATFORM_MODES (vehicles.ts).
// The watchdog leaves every other mode alone: LAND and RTL are already recovering, and a
// manual mode (LOITER on a copter, ALT_HOLD…) means someone on a radio has it — yanking
// it into LAND under them is not a safety feature.
/**
 * A watchdog landing that was refused or failed is retried this often, not every tick.
 * Short, because the commonest refusal is min_spacing — the aircraft is passing over a
 * parked one — and that clears within seconds while its orbit carries it on. Measured in
 * SITL: at 15 s the aircraft flew on from 13% to 10% before the retry landed it.
 */
const WATCHDOG_RETRY_MS = 3_000;
/** States of a unit an order never reached, or that refused it outright. */
const NOT_SENT = new Set<UnitState>(["refused", "queued", "failed", "rejected"]);
/** States in which a landing is no longer happening. */
const LANDING_FAILED = new Set<UnitState>(["rejected", "refused", "failed", "timeout"]);

/** An agent named units another agent is flying. Refused before anything is sent or logged. */
export class UnitsHeld extends Error {
  override readonly name = "UnitsHeld";
  readonly held: ReadonlyArray<{ unitId: string; agentId: string }>;
  constructor(held: ReadonlyArray<{ unitId: string; agentId: string }>) {
    super(`units_held: ${held.map((h) => `${h.unitId} is being flown by ${h.agentId}`).join("; ")}`);
    this.held = held;
  }

  /**
   * Recognise one by name, not `instanceof`. Next.js bundles this package once per route,
   * and the Fleet on the shared singleton was built by whichever route came first — so
   * the class a caller imports is often not the class that threw.
   */
  static is(err: unknown): err is UnitsHeld {
    return err instanceof Error && err.name === "UnitsHeld" && Array.isArray((err as UnitsHeld).held);
  }
}

export class Fleet {
  readonly #deps: FleetDeps;
  readonly #now: () => number;
  readonly #execute: typeof executeOrder;
  readonly #send: typeof dispatch;
  readonly #orders = new Map<string, Tracked>();
  /** unitId → the order currently responsible for it. */
  readonly #owner = new Map<string, string>();
  readonly #tasks = new Map<string, Task>();
  /** Recent autopilot texts per sysid, for attaching to a refusal that follows them. */
  readonly #recentStatus = new Map<number, { at: number; text: string }[]>();
  /**
   * Recent acks per sysid. ArduPilot refuses an ARM in well under a second, while
   * dispatching a multi-unit takeoff takes seconds — so acks routinely arrive before the
   * order that caused them is registered. They are kept briefly and replayed onto it.
   */
  readonly #recentAcks = new Map<number, { at: number; command: string; result: string }[]>();
  /** When the watchdog last tried to land each unit. */
  readonly #watchdogAt = new Map<string, number>();
  #unitCache: UnitRecord[] = [];
  #ticking = false;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: FleetDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#execute = deps.execute ?? executeOrder;
    this.#send = deps.send ?? dispatch;
  }

  start(intervalMs = 500): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick().catch((e) => console.error("[fleet] tick:", e)), intervalMs);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Execute an order and start tracking it. The single entry point for every caller. */
  async execute(order: Order, opts: { approved?: boolean } = {}): Promise<ExecuteResult & { status: OrderStatus }> {
    // One agent per unit. Two agents commanding one aircraft is a failure that does not
    // announce itself — the aircraft obeys whichever order arrived last, and each agent
    // reads the other's moves as its own orders going wrong. The pilot is exempt: taking
    // a unit back is exactly what supervising by exception means.
    if (order.issuedBy.kind === "agent") {
      const me = order.issuedBy.agentId;
      const held = new Map(this.controllers().flatMap((c) => c.units.map((u) => [u.unitId, c.agentId] as const)));
      const taken = order.command.units.filter((u) => held.has(u) && held.get(u) !== me);
      if (taken.length > 0) throw new UnitsHeld(taken.map((u) => ({ unitId: u, agentId: held.get(u)! })));
    }

    const startedAt = this.#now();
    const [world, envelope, units] = await Promise.all([
      this.#deps.world(), this.#deps.envelope(), this.#deps.units(),
    ]);
    this.#unitCache = units;
    const result = await this.#execute(order, envelope, world, {
      pool: this.#deps.pool,
      publisher: this.#deps.publisher,
      units,
      commandPrefix: this.#deps.commandPrefix,
      ...(opts.approved ? { approved: true } : {}),
    });

    const now = this.#now();
    const v = result.verdict;
    const targets = new Map((v.kind === "violate" ? [] : v.targets).map((t) => [t.unitId, t]));
    const failed = new Map(result.failed.map((f) => [f.unitId, f.error]));
    const sentTo = new Set(result.published.map((p) => p.unitId));
    const sysidOf = new Map(units.map((u) => [u.id, u.sysid]));

    // A unit's own reasons when the messages name it (battery, spacing), else all of them
    // — a rule like max_units is about the order as a whole.
    const reasonsFor = (unitId: string, xs: readonly { message: string }[]) => {
      const mine = xs.filter((x) => x.message.includes(unitId));
      return (mine.length ? mine : xs).map((x) => x.message).join("; ");
    };

    const unitProgress: UnitProgress[] = order.command.units.map((unitId) => {
      let state: UnitState;
      let detail: string | null = null;
      if (v.kind === "violate") {
        state = "refused";
        detail = reasonsFor(unitId, v.violations);
      } else if (!result.dispatched) {
        state = v.kind === "exceeds-authority" ? "queued" : "failed";
        detail = v.kind === "exceeds-authority" ? reasonsFor(unitId, v.reasons) : failed.get(unitId) ?? null;
      } else if (failed.has(unitId) && !sentTo.has(unitId)) {
        state = "failed";
        detail = failed.get(unitId)!;
      } else {
        state = "sent";
      }
      return { unitId, state, detail, distanceM: null, stale: false, updatedAt: now };
    });

    const deadlines = new Map<string, number>();
    for (const [unitId, t] of targets) {
      const sysid = sysidOf.get(unitId);
      deadlines.set(unitId, now + deadlineMs(order.command, t, sysid == null ? null : this.#deps.sample(sysid)));
    }

    const status: OrderStatus = {
      orderId: result.orderId,
      command: order.command,
      issuedBy: order.issuedBy,
      issuedAt: order.issuedAt,
      verdict: v.kind,
      done: false,
      units: unitProgress,
      events: [],
    };
    status.done = isDone(status);
    this.#remember({ status, targets, deadlines, paused: new Map(), lastTickAt: now, approved: opts.approved === true });

    if (result.dispatched) {
      // This order now owns every unit it reached. Whatever owned them before is over.
      for (const p of unitProgress) {
        if (p.state !== "sent") continue;
        this.#supersede(p.unitId, result.orderId, now);
        this.#owner.set(p.unitId, result.orderId);
      }
      const cmd = order.command;
      if (isContinuous(cmd) || cmd.verb === "survey") {
        // Only the units it reached: one the envelope or the publish dropped is not on the job.
        const reached = unitProgress.filter((p) => p.state === "sent").map((p) => p.unitId);
        this.#startTask(result.orderId, { ...cmd, units: reached } as TaskCommand, [...targets.values()], world);
        const job = this.#tasks.get(result.orderId)?.job;
        if (job) status.progress = laneProgress(job);
      }
      // Acks that beat the order's registration, replayed in arrival order.
      for (const p of unitProgress) {
        const sysid = sysidOf.get(p.unitId);
        if (sysid == null) continue;
        for (const a of this.#recentAcks.get(sysid) ?? []) {
          if (a.at >= startedAt) this.#applyAck(sysid, p.unitId, a, a.at);
        }
      }
    }

    return { ...result, status: structuredClone(status) };
  }

  /** The latest status of an order, or null if it is unknown or has aged out. */
  status(orderId: string): OrderStatus | null {
    const t = this.#orders.get(orderId);
    return t ? structuredClone(t.status) : null;
  }

  /** Resolve once the order is done, or after `timeoutMs` with whatever it has reached. */
  async waitFor(orderId: string, timeoutMs: number, pollMs = 250): Promise<OrderStatus | null> {
    const end = this.#now() + timeoutMs;
    for (;;) {
      const s = this.status(orderId);
      if (!s || s.done || this.#now() >= end) return s;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /** Continuous orders currently being held. */
  tasks(): Array<{ orderId: string; verb: string; units: string[]; started: boolean; progress?: OrderStatus["progress"] }> {
    return [...this.#tasks.values()].map((t) => ({
      orderId: t.orderId, verb: t.command.verb, units: [...t.units], started: t.startedAt != null,
      ...(t.job ? { progress: laneProgress(t.job) } : {}),
    }));
  }

  /**
   * Every survey under way, with its lanes — for the map to draw which are flown and
   * which are left. Kept apart from tasks() so an agent's get_fleet is not a list of
   * coordinates.
   */
  surveys(): Array<{
    orderId: string; zoneId: string; issuedBy: Issuer; units: string[];
    lanes: SurveyJob["lanes"]; done: boolean[]; skipped: number[]; progress: NonNullable<OrderStatus["progress"]>;
  }> {
    return [...this.#tasks.values()].filter((t) => t.job).map((t) => ({
      orderId: t.orderId, zoneId: t.job!.zoneId, issuedBy: this.#orders.get(t.orderId)?.status.issuedBy ?? { kind: "pilot" },
      units: [...t.units], lanes: t.job!.lanes, done: t.job!.done, skipped: Object.keys(t.job!.skipped).map(Number),
      progress: laneProgress(t.job!),
    }));
  }

  /**
   * Which agent is in control of which units: the issuer of each unit's current order,
   * while that order is still in progress or holding a continuous behaviour. A finished
   * order hands the unit back — nobody is flying it any more.
   */
  controllers(): Array<{ agentId: string; orderId: string; verb: string; units: Array<{ unitId: string; state: UnitState }> }> {
    const byOrder = new Map<string, { agentId: string; orderId: string; verb: string; units: Array<{ unitId: string; state: UnitState }> }>();
    for (const [unitId, orderId] of this.#owner) {
      const s = this.#orders.get(orderId)?.status;
      if (!s || s.issuedBy.kind !== "agent") continue;
      const p = s.units.find((u) => u.unitId === unitId);
      if (!p || (TERMINAL.has(p.state))) continue;
      const entry = byOrder.get(orderId) ?? { agentId: s.issuedBy.agentId, orderId, verb: s.command.verb, units: [] };
      entry.units.push({ unitId, state: p.state });
      byOrder.set(orderId, entry);
    }
    return [...byOrder.values()];
  }

  /** The order currently responsible for a unit, if any. */
  ownerOf(unitId: string): string | null {
    return this.#owner.get(unitId) ?? null;
  }

  /** An autopilot COMMAND_ACK, as the bridge publishes it. */
  onAck(sysid: number, ack: { command: string; result: string }): void {
    if (!ORDER_ACK_COMMANDS.has(ack.command)) return;
    const now = this.#now();
    const recent = (this.#recentAcks.get(sysid) ?? []).filter((a) => now - a.at <= ACK_REPLAY_MS);
    recent.push({ at: now, ...ack });
    this.#recentAcks.set(sysid, recent);
    const unitId = this.#unitBySysid(sysid);
    if (unitId) this.#applyAck(sysid, unitId, ack, now);
  }

  #applyAck(sysid: number, unitId: string, ack: { command: string; result: string }, now: number): void {
    const tracked = this.#orders.get(this.#owner.get(unitId) ?? "");
    if (!tracked) return;
    const p = tracked.status.units.find((u) => u.unitId === unitId);
    if (!p || TERMINAL.has(p.state)) return;
    // Only acks from after this order began belong to it.
    if (now < tracked.status.issuedAt) return;

    tracked.status.events.push({ at: now, unitId, kind: "ack", text: `${ack.command} → ${ack.result}` });
    if (ackIsRefusal(ack.result)) {
      const why = (this.#recentStatus.get(sysid) ?? []).filter((s) => now - s.at <= STATUS_ATTACH_MS).map((s) => s.text);
      this.#set(tracked, p, "rejected", [`${ack.command} → ${ack.result}`, ...why].join(" · "), now);
      this.#dropFromTask(unitId);
    } else if (p.state === "sent") {
      this.#set(tracked, p, "accepted", null, now);
    }
  }

  /** An autopilot STATUSTEXT. Kept briefly to explain a refusal, and logged on the owning order. */
  onStatusText(sysid: number, msg: { severity: number; text: string }): void {
    if (msg.severity > STATUS_WORTH_SHOWING) return;
    const now = this.#now();
    const list = (this.#recentStatus.get(sysid) ?? []).filter((s) => now - s.at <= STATUS_ATTACH_MS);
    list.push({ at: now, text: msg.text });
    this.#recentStatus.set(sysid, list);

    const unitId = this.#unitBySysid(sysid);
    const tracked = unitId ? this.#orders.get(this.#owner.get(unitId) ?? "") : undefined;
    if (!unitId || !tracked) return;
    tracked.status.events.push({ at: now, unitId, kind: "status", text: msg.text });
    // A refusal that arrived first gets its explanation appended when it turns up.
    const p = tracked.status.units.find((u) => u.unitId === unitId);
    if (p?.state === "rejected" && p.detail && !p.detail.includes(msg.text) && now - p.updatedAt <= STATUS_ATTACH_MS) {
      p.detail = `${p.detail} · ${msg.text}`;
    }
  }

  /** Advance every live order and continuous task. Called on a timer; safe to call by hand. */
  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      this.#unitCache = await this.#deps.units();
      this.#updateProgress();
      // Before the tasks, so an orbit it lands does not get one more setpoint first.
      await this.#watchBatteries();
      await this.#stepTasks();
    } finally {
      this.#ticking = false;
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────────

  #updateProgress(): void {
    const now = this.#now();
    for (const tracked of this.#orders.values()) {
      if (tracked.status.done && !tracked.status.units.some((u) => u.state === "active")) continue;
      const { command } = tracked.status;
      for (const p of tracked.status.units) {
        if (TERMINAL.has(p.state) || p.state === "queued") continue;
        const sysid = this.#sysidOf(p.unitId);
        const s = sysid == null ? null : this.#deps.sample(sysid);
        const t = tracked.targets.get(p.unitId);
        p.stale = !s || now - s.receivedAt > STALE_MS;
        if (s && t?.at) p.distanceM = round1(distanceMeters(t.at.lat, t.at.lng, s.lat, s.lng));
        if (p.state === "active") continue;
        if (s && t && !p.stale) {
          const reached = goalReached(command, t, s);
          if (reached) {
            this.#set(tracked, p, reached, null, now);
            continue;
          }
        }
        // A unit we cannot see cannot be judged, so its clock stops while it is blind —
        // a radio dropout is not the aircraft failing the order. Only for so long: an
        // aircraft that never comes back must still end as a timeout.
        const deadline0 = tracked.deadlines.get(p.unitId);
        if (deadline0 != null && p.stale) {
          const held = tracked.paused.get(p.unitId) ?? 0;
          const step = Math.min(now - tracked.lastTickAt, MAX_BLIND_PAUSE_MS - held);
          if (step > 0) {
            tracked.deadlines.set(p.unitId, deadline0 + step);
            tracked.paused.set(p.unitId, held + step);
          }
        }
        const deadline = tracked.deadlines.get(p.unitId);
        if (deadline != null && now > deadline) {
          this.#set(tracked, p, "timeout", p.stale ? "telemetry lost" : shortfall(command, t, s), now);
          this.#dropFromTask(p.unitId);
        }
      }
      tracked.status.done = isDone(tracked.status);
      tracked.lastTickAt = now;
    }
  }

  async #stepTasks(): Promise<void> {
    if (this.#tasks.size === 0) return;
    const now = this.#now();
    const world = await this.#deps.world();
    const envelope = await this.#deps.envelope();

    for (const task of [...this.#tasks.values()]) {
      if (task.job) {
        await this.#stepSurvey(task, world, envelope, now);
        continue;
      }
      if (now - task.lastSentAt < TASK_PERIOD_MS) continue;
      const command = { ...task.command, units: [...task.units] } as ContinuousCommand;

      let targets: UnitTarget[];
      try {
        if (command.verb === "orbit") {
          if (task.startedAt == null) {
            const onRing = command.units.every((id) => this.#progressOf(task.orderId, id)?.state === "active");
            const waited = now - (this.#orders.get(task.orderId)?.status.issuedAt ?? now);
            if (!onRing && waited < ORBIT_START_MAX_WAIT_MS) continue;
            task.startedAt = now;
          }
          targets = orbitStep(command, task.phases, now - task.startedAt);
        } else {
          targets = plan(command, world);
        }
      } catch (err) {
        // The reference is gone — a follow target that stopped reporting, typically.
        await this.#halt(task, `stopped: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      const violations = targetViolations(targets, envelope, world, command.units);
      if (violations.length > 0) {
        await this.#halt(task, `stopped: ${violations.map((x) => x.message).join("; ")}`);
        continue;
      }

      task.lastSentAt = now;
      await this.#send(command, targets, this.#unitCache, this.#deps.publisher, {
        commandPrefix: this.#deps.commandPrefix,
      }, world);
    }
  }

  /**
   * Land every airborne aircraft whose battery is below the reserve. Below the reserve but
   * above the floor, an order an operator approved is left alone — approving it was the
   * operator saying "fly on this battery". Below the floor nothing is exempt.
   *
   * Reads the raw sample, not WorldState: the world reports an unknown battery as 0 so
   * check() errs toward asking a human, and here that would land every aircraft whose
   * battery has not been reported yet.
   */
  async #watchBatteries(): Promise<void> {
    const now = this.#now();
    const envelope = await this.#deps.envelope();
    const due: Array<{ unitId: string; why: string; cls: VehicleClass }> = [];

    for (const u of this.#unitCache) {
      const cls = u.vehicleClass;
      const s = this.#deps.sample(u.sysid);
      if (!s || s.batteryPct == null || now - s.receivedAt > STALE_MS) continue;
      // "In use": an aircraft in the air, or a rover that is armed (it never leaves the ground).
      if (!s.armed || (cls !== "rover" && (s.altRelM ?? 0) < AIRBORNE_MIN_ALT_M)) continue;
      if (!s.mode || !PLATFORM_MODES[cls].has(s.mode)) continue;

      const belowFloor = envelope.batteryFloorPct > 0 && s.batteryPct < envelope.batteryFloorPct;
      if (!belowFloor && s.batteryPct >= envelope.batteryReservePct) continue;

      const owner = this.#orders.get(this.#owner.get(u.id) ?? "");
      if (!belowFloor && owner?.approved) continue;
      const ownState = owner?.status.units.find((p) => p.unitId === u.id)?.state;
      // Already recovering (landing; a rover stopping): the mode has not caught up yet.
      if (owner?.status.command.verb === RECOVERY_VERB[cls] && ownState && !LANDING_FAILED.has(ownState)) continue;
      // Moving clear to land: let it get there. Landing mid-transit would drift it back
      // toward what it is moving away from while LAND brakes.
      if (owner?.status.issuedBy.kind === "watchdog" && ownState && !TERMINAL.has(ownState)) continue;
      if (now - (this.#watchdogAt.get(u.id) ?? -Infinity) < WATCHDOG_RETRY_MS) continue;

      const [limit, pct] = belowFloor ? ["floor", envelope.batteryFloorPct] : ["reserve", envelope.batteryReservePct];
      due.push({ unitId: u.id, cls, why: `battery_watchdog: ${u.name} at ${s.batteryPct}%, ${limit} is ${pct}%` });
    }
    if (due.length === 0) return;

    // A rover is stopped, a plane sent home to land (its land is RTL) — neither needs a
    // clear patch of ground under it. Copters land in place, after moving clear if needed.
    const rovers = due.filter((d) => d.cls === "rover");
    const planes = due.filter((d) => d.cls === "fixed_wing");
    if (rovers.length) await this.#watchdogOrder({ verb: "halt", units: rovers.map((d) => d.unitId) }, rovers.map((d) => ({ ...d, why: `${d.why} — stopping` })), now);
    if (planes.length) await this.#watchdogOrder({ verb: "land", units: planes.map((d) => d.unitId) }, planes.map((d) => ({ ...d, why: `${d.why} — returning home to land` })), now);

    // Land in place whatever has nothing underneath it; move the rest clear first.
    const world = await this.#deps.world();
    const nameOf = (id: string) => this.#unitCache.find((u) => u.id === id)?.name ?? id;
    const inPlace: typeof due = [];
    for (const d of due.filter((x) => x.cls === "multicopter")) {
      const blockers = landingBlockers(d.unitId, world, envelope.minSpacingM);
      if (blockers.length === 0) { inPlace.push(d); continue; }
      const at = clearLandingSpot(d.unitId, envelope, world);
      const over = blockers.map(nameOf).join(", ");
      if (at) {
        await this.#watchdogOrder({ verb: "goto", units: [d.unitId], at }, [{ ...d, why: `${d.why} — moving clear of ${over} to land` }], now);
      } else {
        // Nowhere legal to go. Try anyway, so the refusal is on the record and retried.
        inPlace.push({ ...d, why: `${d.why} — over ${over} with no clear spot in reach` });
      }
    }
    if (inPlace.length > 0) {
      await this.#watchdogOrder({ verb: "land", units: inPlace.map((d) => d.unitId) }, inPlace.map((d) => ({ ...d, why: `${d.why} — landing` })), now);
    }
  }

  /** Issue one watchdog order, and tell whoever was flying each unit why they lost it. */
  async #watchdogOrder(command: Command, items: Array<{ unitId: string; why: string }>, now: number): Promise<void> {
    for (const d of items) this.#watchdogAt.set(d.unitId, now);
    const before = new Map(items.map((d) => [d.unitId, this.#owner.get(d.unitId)]));
    const result = await this.execute({ id: crypto.randomUUID(), command, issuedBy: { kind: "watchdog" }, issuedAt: now });

    for (const d of items) {
      // "Superseded by order X" alone would leave an agent to guess.
      const prev = this.#orders.get(before.get(d.unitId) ?? "");
      const p = prev?.status.units.find((u) => u.unitId === d.unitId);
      if (p?.state === "superseded") p.detail = `${d.why} (order ${result.orderId})`;
      const mine = result.status.units.find((u) => u.unitId === d.unitId);
      // Not just "sent": the autopilot's ack often lands while the order is dispatching.
      if (mine && result.dispatched && !NOT_SENT.has(mine.state)) console.warn(`[fleet] ${d.why}`);
      else console.error(`[fleet] ${d.why} — NOT SENT: ${mine?.state}: ${mine?.detail ?? "no detail"}`);
    }
  }

  /** End a continuous order and stop its units — through executeOrder, so it is audited. */
  async #halt(task: Task, reason: string): Promise<void> {
    this.#tasks.delete(task.orderId);
    const tracked = this.#orders.get(task.orderId);
    const now = this.#now();
    if (tracked) {
      for (const p of tracked.status.units) {
        if (task.units.has(p.unitId) && !TERMINAL.has(p.state)) this.#set(tracked, p, "stopped", reason, now);
      }
      tracked.status.done = isDone(tracked.status);
    }
    await this.execute({
      id: crypto.randomUUID(),
      command: { verb: "halt", units: [...task.units] },
      issuedBy: tracked?.status.issuedBy ?? { kind: "pilot" },
      issuedAt: now,
    });
  }

  /**
   * One tick of a survey: advance the job every tick (so a unit moves on the moment it
   * reaches a lane end), send setpoints when they change or the period is up, and finish
   * the order when every lane is flown. Each setpoint is held to the envelope, as orbit's are.
   */
  async #stepSurvey(task: Task, world: WorldState, envelope: Envelope, now: number): Promise<void> {
    const tracked = this.#orders.get(task.orderId);
    task.job = surveyStep(task.job!, world, [...task.units]);
    const job = task.job;
    const progress = surveyProgress(job);
    if (tracked) {
      tracked.status.progress = laneProgress(job);
      for (const p of tracked.status.units) {
        const left = job.queues[p.unitId]?.length;
        if (p.state === "active" && left != null) p.detail = left ? `${left} lane${left === 1 ? "" : "s"} left` : "holding — its lanes are flown";
      }
    }

    if (surveyComplete(job)) {
      this.#tasks.delete(task.orderId);
      if (tracked) {
        for (const p of tracked.status.units) {
          const summary = progress.skipped
            ? `survey complete: ${progress.done} of ${progress.total} lanes flown, ${progress.skipped} skipped — ${Object.values(job.skipped).join("; ")}`
            : `survey complete: ${progress.total} lanes`;
          if (task.units.has(p.unitId) && !TERMINAL.has(p.state)) this.#set(tracked, p, "arrived", summary, now);
        }
      }
      return;
    }

    const targets = surveyTargets(job, world);
    const key = JSON.stringify(targets.map((t) => [t.unitId, t.at]));
    if (key === task.lastKey && now - task.lastSentAt < TASK_PERIOD_MS) return;

    const command = { ...task.command, units: [...task.units] } as TaskCommand;
    const violations = targetViolations(targets, envelope, world, command.units);
    if (violations.some((v) => v.rule !== "min_spacing")) {
      await this.#halt(task, `stopped: ${violations.map((x) => x.message).join("; ")}`);
      return;
    }
    // A unit whose waypoint, or the line to it, comes too close to another aircraft holds
    // where it is instead of stopping the job. The usual cause is a unit that left the job
    // and is holding on its old lane — which has just been handed to someone else. Lanes
    // are long, so the line matters as much as its ends (pathObstruction). Measured in the
    // Fleet test: stopping the whole survey there left a lane unflown. The unit waits,
    // says why, goes on once the way is clear, and skips the lane if it stays blocked.
    const blocked = new Map<string, string>();
    if (violations.length > 0) {
      for (const t of targets) {
        const v = targetViolations([t], envelope, world, command.units)[0];
        if (v) blocked.set(t.unitId, v.message);
      }
      for (let i = 0; i < targets.length; i++) {
        for (let j = i + 1; j < targets.length; j++) {
          const v = targetViolations([targets[i]!, targets[j]!], envelope, world, command.units).find((x) => x.message.includes("↔"));
          if (v) { blocked.set(targets[i]!.unitId, v.message); blocked.set(targets[j]!.unitId, v.message); }
        }
      }
    }
    for (const t of targets) {
      if (blocked.has(t.unitId)) continue;
      const hit = pathObstruction(t, world, envelope.minSpacingM);
      if (hit) blocked.set(t.unitId, `path: ${t.unitId} would pass ${hit.distanceM.toFixed(1)} m from ${hit.unitId}, floor is ${envelope.minSpacingM} m`);
    }
    if (blocked.size > 0) {
      for (const [id, why] of blocked) blocked.set(id, this.#named(why));
      for (const p of tracked?.status.units ?? []) {
        const why = blocked.get(p.unitId);
        if (why && !TERMINAL.has(p.state)) p.detail = `waiting — ${why}`;
      }
    }
    // Blocked too long: skip that lane rather than wait on it for good.
    const since = (task.blockedSince ??= new Map());
    for (const id of [...since.keys()]) if (!blocked.has(id)) since.delete(id);
    for (const [id, why] of blocked) {
      if (!since.has(id)) { since.set(id, now); continue; }
      if (now - since.get(id)! < SURVEY_BLOCKED_GIVE_UP_MS) continue;
      task.job = surveySkip(task.job!, id, `${this.#named(id)} skipped a lane: ${why}`);
      since.delete(id);
      task.lastKey = undefined;
    }
    // A blocked unit is told to hold where it is — not merely sent nothing, because it may
    // already be flying the lane the obstruction is on. Like halt, a hold does not move it
    // toward anything, so it is not held to spacing.
    const here = new Map(world.units.map((u) => [u.id, u]));
    const out = targets.map((t) => {
      if (!blocked.has(t.unitId)) return t;
      const u = here.get(t.unitId);
      return u?.position ? { unitId: t.unitId, at: u.position, altRelM: t.altRelM == null ? null : u.altRelM, facingDeg: null } : null;
    }).filter((t): t is UnitTarget => t != null);
    task.lastSentAt = now;
    // A blocked unit is re-checked every tick, not every period.
    task.lastKey = blocked.size ? undefined : key;
    if (out.length === 0) return;
    await this.#send(command, out, this.#unitCache, this.#deps.publisher, { commandPrefix: this.#deps.commandPrefix }, world);
  }

  #startTask(orderId: string, command: TaskCommand, targets: UnitTarget[], world: WorldState): void {
    const units = new Set(command.units);
    this.#tasks.set(orderId, {
      orderId,
      command,
      units,
      phases: command.verb === "orbit" ? orbitPhases(targets, command.around) : new Map(),
      startedAt: null,
      // The initial setpoints just went out through executeOrder.
      lastSentAt: this.#now(),
      // The same pure function check() and plan() ran, so the lanes are the ones approved.
      ...(command.verb === "survey" ? { job: startSurvey(command, world) } : {}),
    });
  }

  #supersede(unitId: string, byOrderId: string, now: number): void {
    const prevId = this.#owner.get(unitId);
    if (!prevId || prevId === byOrderId) return;
    const prev = this.#orders.get(prevId);
    const p = prev?.status.units.find((u) => u.unitId === unitId);
    if (prev && p && (!TERMINAL.has(p.state) || p.state === "arrived")) {
      // An order that already arrived is finished, not superseded — leave it alone.
      if (p.state !== "arrived") this.#set(prev, p, "superseded", `by order ${byOrderId}`, now);
      prev.status.done = isDone(prev.status);
    }
    this.#dropFromTask(unitId);
  }

  #dropFromTask(unitId: string): void {
    for (const [id, task] of this.#tasks) {
      if (!task.units.delete(unitId)) continue;
      if (task.units.size === 0) this.#tasks.delete(id);
    }
  }

  #set(tracked: Tracked, p: UnitProgress, state: UnitState, detail: string | null, now: number): void {
    p.state = state;
    p.detail = detail;
    p.updatedAt = now;
    tracked.status.done = isDone(tracked.status);
  }

  #progressOf(orderId: string, unitId: string): UnitProgress | undefined {
    return this.#orders.get(orderId)?.status.units.find((u) => u.unitId === unitId);
  }

  #remember(t: Tracked): void {
    this.#orders.set(t.status.orderId, t);
    while (this.#orders.size > MAX_TRACKED) {
      const oldest = this.#orders.keys().next().value!;
      this.#orders.delete(oldest);
    }
  }

  /** A message with unit ids replaced by names, for an operator or agent to read. */
  #named(text: string): string {
    let out = text;
    for (const u of this.#unitCache) out = out.split(u.id).join(u.name);
    return out;
  }

  #sysidOf(unitId: string): number | null {
    return this.#unitCache.find((u) => u.id === unitId)?.sysid ?? null;
  }

  #unitBySysid(sysid: number): string | null {
    return this.#unitCache.find((u) => u.sysid === sysid)?.id ?? null;
  }
}

function isDone(s: OrderStatus): boolean {
  // An orbit that has settled is as done as it gets; a survey under way is not — it is
  // done when its last lane is flown, and its units arrive.
  const settled = s.command.verb !== "survey";
  return s.units.every((u) => TERMINAL.has(u.state) || (settled && u.state === "active") || u.state === "queued");
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** A survey's progress as an order reports it; `skipped` only once a lane has been. */
function laneProgress(job: SurveyJob): NonNullable<OrderStatus["progress"]> {
  const p = surveyProgress(job);
  return { done: p.done, total: p.total, of: "lanes", ...(p.skipped ? { skipped: p.skipped } : {}) };
}

/** What a timed-out unit was short of, in the terms of its order. */
function shortfall(command: Command, t: UnitTarget | undefined, s: TelemetrySample | null): string | null {
  if (!s || !t) return null;
  const alt = s.altRelM ?? 0;
  switch (command.verb) {
    case "takeoff":
    case "land":
      return `at ${round1(alt)} m, wanted ${t.altRelM ?? 0} m${s.armed ? "" : " — not armed"}`;
    case "halt":
      return `still moving at ${round1(s.speedMps ?? 0)} m/s`;
    case "look_at":
      return `heading ${round1(s.headingDeg ?? 0)}°, wanted ${round1(t.facingDeg ?? 0)}°`;
    default:
      return t.at ? `${round1(distanceMeters(t.at.lat, t.at.lng, s.lat, s.lng))} m short` : null;
  }
}

