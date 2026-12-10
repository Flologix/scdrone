// Which MCP agents are connected, flying or not.
//
// The Fleet only knows agents through their orders, so an agent that has connected and
// read the fleet — the usual first minute — was invisible to the operator. This records
// each one when it initialises or calls a tool, and forgets it when its session closes or
// it has been silent for IDLE_FORGET_MS. Most clients never close their session (they just
// exit), so the timeout is what actually removes them.
//
// On globalThis for the same reason as the MCP sessions: Next bundles this module once per
// route, and /api/mcp and /api/fleet must share one map.

const IDLE_FORGET_MS = 30 * 60_000;

export type ConnectedAgent = { agentId: string; connectedAt: number; lastSeenAt: number; sessions: number };

type Entry = { connectedAt: number; lastSeenAt: number; sessions: Set<string> };
const KEY = Symbol.for("scdrone.mcp.agents");
const holder = globalThis as unknown as { [KEY]?: Map<string, Entry> };
const agents: Map<string, Entry> = (holder[KEY] ??= new Map());

/** An agent was heard from, on a session (or on none yet, before its id is assigned). */
export function agentSeen(agentId: string, sessionId: string | undefined, now = Date.now()): void {
  let e = agents.get(agentId);
  if (!e) agents.set(agentId, (e = { connectedAt: now, lastSeenAt: now, sessions: new Set() }));
  e.lastSeenAt = now;
  if (sessionId) e.sessions.add(sessionId);
}

/** A session closed; the agent goes when its last session does. */
export function sessionClosed(sessionId: string): void {
  for (const [id, e] of agents) {
    if (e.sessions.delete(sessionId) && e.sessions.size === 0) agents.delete(id);
  }
}

export function connectedAgents(now = Date.now()): ConnectedAgent[] {
  for (const [id, e] of agents) if (now - e.lastSeenAt > IDLE_FORGET_MS) agents.delete(id);
  return [...agents].map(([agentId, e]) => ({ agentId, connectedAt: e.connectedAt, lastSeenAt: e.lastSeenAt, sessions: e.sessions.size }));
}
