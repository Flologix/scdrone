import { beforeEach, describe, expect, it } from "vitest";
import { agentSeen, connectedAgents, sessionClosed } from "./agents";

const KEY = Symbol.for("scdrone.mcp.agents");

describe("connected agents", () => {
  beforeEach(() => (globalThis as unknown as Record<symbol, Map<string, unknown>>)[KEY]!.clear());

  it("lists an agent that has connected but issued no order", () => {
    agentSeen("mcp:claude-code", "s1", 1_000);
    expect(connectedAgents(2_000).map((a) => a.agentId)).toEqual(["mcp:claude-code"]);
  });

  it("forgets an agent when its last session closes, not before", () => {
    agentSeen("mcp:marv", "s1", 0);
    agentSeen("mcp:marv", "s2", 0);
    sessionClosed("s1");
    expect(connectedAgents(1)).toHaveLength(1);
    sessionClosed("s2");
    expect(connectedAgents(1)).toHaveLength(0);
  });

  it("forgets an agent that went silent without closing, as most clients do", () => {
    agentSeen("mcp:claude-code", "s1", 0);
    expect(connectedAgents(29 * 60_000)).toHaveLength(1);
    expect(connectedAgents(31 * 60_000)).toHaveLength(0);
  });

  it("a call keeps it listed", () => {
    agentSeen("mcp:claude-code", "s1", 0);
    agentSeen("mcp:claude-code", "s1", 25 * 60_000);
    expect(connectedAgents(50 * 60_000)).toHaveLength(1);
  });
});
