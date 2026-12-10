"use client";

// Who is flying what, and the approval queue, polled at 1 Hz.
//
// Chrome, not canvas: neither changes at telemetry rate, and both are read by React
// components rather than the render loop.

import { useEffect, useState } from "react";

/** One agent's live order — an MCP client flying some units. */
export type Controller = {
  agentId: string;
  orderId: string;
  verb: string;
  units: Array<{ unitId: string; state: string }>;
};

/** A survey under way: its lanes, which are flown, and how far along it is. */
export type RunningSurvey = {
  orderId: string;
  zoneId: string;
  units: string[];
  lanes: Array<{ a: { lat: number; lng: number }; b: { lat: number; lng: number } }>;
  done: boolean[];
  skipped: number[];
  progress: { done: number; total: number; skipped?: number };
};

/** An MCP agent that is connected, whether or not it is flying anything. */
export type ConnectedAgent = { agentId: string; connectedAt: number; lastSeenAt: number };

export type PendingApproval = {
  id: string;
  command: { verb: string; units: string[] };
  issued_by: { kind: string; agentId?: string };
  reasons: Array<{ rule: string; message: string }>;
  issued_at: string;
};

const POLL_MS = 1_000;

export function useFleet() {
  const [controllers, setControllers] = useState<Controller[]>([]);
  const [agents, setAgents] = useState<ConnectedAgent[]>([]);
  const [surveys, setSurveys] = useState<RunningSurvey[]>([]);
  const [ownership, setOwnership] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<PendingApproval[]>([]);

  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const [f, p] = await Promise.all([
          fetch("/api/fleet").then((r) => r.json()),
          fetch("/api/approvals").then((r) => r.json()),
        ]);
        if (!live) return;
        setControllers(f.controllers ?? []);
        setAgents(f.agents ?? []);
        setSurveys(f.surveys ?? []);
        setOwnership(f.ownership ?? {});
        setPending(p.pending ?? []);
      } catch {
        // A failed poll leaves the panels as they were rather than throwing into the
        // render tree. The map keeps flying either way.
      }
    };
    void poll();
    const t = setInterval(() => void poll(), POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, []);

  return { controllers, agents, surveys, ownership, pending };
}

export async function decide(orderId: string, decision: "approve" | "refuse"): Promise<void> {
  await fetch(`/api/approvals/${orderId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision }),
  });
}
