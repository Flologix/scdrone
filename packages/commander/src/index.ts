// The commander process.
//
// It exists as a separate process because agent lifetime must not depend on a browser
// session — closing a tab cannot be allowed to strand delegated units mid-flight.
//
// The loop is: telemetry lands in the cache → a tick builds a world snapshot → detectors
// diff it against the previous one → the registry routes events through shouldWake →
// waking agents take a turn → orders leave through executeOrder, the same function the
// pilot's mouse uses.

import {
  TelemetryCache, buildWorldState, connect, createPublisher, executeOrder, getPool,
  loadSiteEnvelope, loadUnits, parseTelemetry, type UnitRecord,
} from "@scdrone/runtime";
import type { LatLng, Order, UnitId, WorldState } from "@scdrone/commands";
import { runTurn } from "./agentLoop.js";
import { AgentRegistry } from "./agents.js";
import { readCommanderConfig } from "./config.js";
import { detectEvents } from "./detectors.js";
import { openAiCompatible } from "./llm.js";
import { createServer, type Routes } from "./server.js";
import * as store from "./store.js";

/** How often the world is snapshotted and diffed. Fast enough that arrival is prompt,
 *  slow enough that the diff is not most of what the process does. */
const TICK_MS = 1_000;

async function main(): Promise<void> {
  const config = readCommanderConfig();
  const pool = getPool(config.runtime.databaseUrl);
  const cache = new TelemetryCache();

  const client = await connect(config.runtime.mqttUrl, `scdrone-commander-${process.pid}`);
  client.subscribe(`${config.runtime.telemetryPrefix}/+`, { qos: 0 }, (err) => {
    if (err) console.error("[commander] telemetry subscribe failed:", err.message);
  });
  client.on("message", ((topic: string, payload: Buffer) => {
    const sysid = Number(topic.split("/").pop());
    if (!Number.isInteger(sysid)) return;
    const sample = parseTelemetry(payload.toString(), Date.now());
    if (sample) cache.put(sysid, sample);
  }) as never);

  const publisher = createPublisher(client);

  // Unit records change rarely, so they are cached rather than re-read every tick — that
  // would be a query per second for data that is effectively static. But "rarely" is not
  // "never": a unit added to the registry while the commander is running was invisible to
  // it until the next delegation or restart, which reads as a fleet that is mysteriously
  // smaller than the map shows. Refreshed on a slow timer instead.
  let units: UnitRecord[] = await loadUnits(pool);
  const UNIT_REFRESH_MS = 30_000;
  const unitRefresh = setInterval(() => {
    void loadUnits(pool)
      .then((next) => {
        if (next.length !== units.length) {
          console.log(`[commander] unit registry changed: ${units.length} → ${next.length}`);
        }
        units = next;
      })
      .catch((err) => console.error("[commander] unit refresh failed:", err));
  }, UNIT_REFRESH_MS);
  const world = async (): Promise<WorldState> => buildWorldState(units, cache, Date.now());

  // Where each unit was last successfully sent, so the arrival detector has a target.
  const targets = new Map<UnitId, LatLng>();

  // Read per-order, so an operator moving the geofence does not need a restart here
  // either — and so the commander and the web app can never disagree about the limits.
  const envelope = () => loadSiteEnvelope(pool, config.runtime.envelope);

  const execute = async (order: Order) => {
    const result = await executeOrder(order, await envelope(), await world(), {
      pool, publisher, units, commandPrefix: config.runtime.commandPrefix,
    });
    if (result.dispatched && result.verdict.kind === "pass") {
      for (const t of result.verdict.targets) {
        if (t.at) targets.set(t.unitId, t.at);
      }
    }
    return result;
  };

  const llm = openAiCompatible(config.llm);

  const registry = new AgentRegistry({
    pool,
    store,
    world,
    runTurn: (agent, event, history) =>
      runTurn(agent, event, { llm, execute, world, history, nowMs: Date.now() }),
  });

  await registry.rehydrate();

  let previous: WorldState | null = null;
  const tick = setInterval(() => {
    void (async () => {
      const next = await world();
      const events = detectEvents(previous, next, await envelope(), targets);
      previous = next;
      if (events.length > 0) {
        console.log("[commander] events:", events.map((e) => `${e.kind}:${"units" in e ? e.units.join(",") : ""}`).join(" "));
        await registry.handleEvents(events);
      }
    })().catch((err) => console.error("[commander] tick failed:", err));
  }, TICK_MS);

  const routes: Routes = {
    "GET /health": async () => {
      const w = await world();
      return {
        status: 200,
        body: {
          ok: true,
          mqtt: publisher.isConnected(),
          units: w.units.length,
          reporting: w.units.filter((u) => u.position != null).length,
          agents: registry.list().filter((a) => a.state !== "ended").length,
          // Which model is flying the aircraft is not a detail an operator should have
          // to find in a config file.
          model: config.llm.model,
          llm: config.llm.baseUrl,
        },
      };
    },

    "GET /agents": async () => ({
      status: 200,
      body: {
        model: config.llm.model,
        agents: registry.list().map((a) => ({
          id: a.id, units: a.units, objective: a.objective, state: a.state, notes: a.notes,
          // The agent's own account of what it has done, newest last. Cheap to include
          // and it is the first thing anyone asks for when an agent behaves oddly.
          history: a.history.map((t) => ({
            at: new Date(t.atMs).toISOString(),
            woken_by: t.wokenBy,
            orders: t.orderKeys,
            state: t.state,
            notes: t.notes,
          })),
        })),
        ownership: registry.ownershipMap(),
      },
    }),

    "POST /agents": async (body) => {
      const b = body as { units?: unknown; objective?: unknown };
      const wanted = Array.isArray(b.units) ? b.units.filter((u): u is string => typeof u === "string") : [];
      const objective = typeof b.objective === "string" ? b.objective.trim() : "";
      if (wanted.length === 0) return { status: 400, body: { error: "units_required" } };
      if (!objective) return { status: 400, body: { error: "objective_required" } };
      const env = await envelope();
      if (wanted.length > env.maxUnitsPerAgent) {
        return { status: 422, body: {
          error: "too_many_units",
          detail: `cap is ${env.maxUnitsPerAgent}, asked for ${wanted.length}`,
        } };
      }

      // Refuse ids that are not real units, rather than creating an agent that can never
      // command anything.
      units = await loadUnits(pool);
      const known = new Set(units.map((u) => u.id));
      const unknown = wanted.filter((u) => !known.has(u));
      if (unknown.length > 0) return { status: 400, body: { error: "unknown_units", detail: unknown } };

      const result = await registry.delegate(wanted, objective);
      return result.ok
        ? { status: 201, body: { agent_id: result.agentId } }
        : { status: 409, body: { error: "units_owned", conflicts: result.conflicts } };
    },

    "DELETE /agents/:id": async (_body, params) => {
      await registry.release(params.id!);
      return { status: 200, body: { ok: true } };
    },

    // Called by the web API the instant a pilot order is accepted. §4.1: the pilot always
    // preempts, and ownership is gone before the agent is told.
    "POST /preempt": async (body) => {
      const b = body as { units?: unknown };
      const list = Array.isArray(b.units) ? b.units.filter((u): u is string => typeof u === "string") : [];
      await registry.preempt(list);
      return { status: 200, body: { ok: true, released: list } };
    },
  };

  const server = await createServer({ port: config.port, token: config.token, routes });
  console.log(`[commander] control port http://127.0.0.1:${server.port}`);
  console.log(`[commander] mqtt ${config.runtime.mqttUrl} · llm ${config.llm.baseUrl} (${config.llm.model})`);

  const shutdown = async () => {
    console.log("[commander] shutting down");
    clearInterval(tick);
    clearInterval(unitRefresh);
    // Let in-flight turns finish, so no agent is killed between deciding and dispatching.
    await registry.drain();
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main().catch((err) => {
  console.error("[commander] failed to start:", err);
  process.exit(1);
});
