"use client";

// Agents and the approval queue, polled at 1 Hz.
//
// Chrome, not canvas: neither changes at telemetry rate, and both are read by React
// components rather than the render loop.

import { useEffect, useState } from "react";

export type AgentSummary = {
  id: string;
  units: string[];
  objective: string;
  state: string;
  notes: string[];
  history?: Array<{ at: string; woken_by: string; orders: string[]; state: string; notes: string }>;
};

export type PendingApproval = {
  id: string;
  command: { verb: string; units: string[] };
  issued_by: { kind: string; agentId?: string };
  reasons: Array<{ rule: string; message: string }>;
  issued_at: string;
};

const POLL_MS = 1_000;

export function useAgents() {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [ownership, setOwnership] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const [model, setModel] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const [a, p] = await Promise.all([
          fetch("/api/agents").then((r) => r.json()),
          fetch("/api/approvals").then((r) => r.json()),
        ]);
        if (!live) return;
        setAgents(a.agents ?? []);
        setOwnership(a.ownership ?? {});
        setModel(a.model ?? null);
        setPending(p.pending ?? []);
      } catch {
        // A commander that is down leaves the panels empty rather than throwing into the
        // render tree. The map keeps flying either way.
      }
    };
    void poll();
    const t = setInterval(() => void poll(), POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, []);

  return { agents, ownership, pending, model };
}

export async function decide(orderId: string, decision: "approve" | "refuse"): Promise<void> {
  await fetch(`/api/approvals/${orderId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision }),
  });
}

export async function delegateAgent(
  unitIds: string[],
  objective: string,
): Promise<{ ok: boolean; detail?: string }> {
  const r = await fetch("/api/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ units: unitIds, objective }),
  });
  if (r.ok) return { ok: true };
  const body = (await r.json().catch(() => ({}))) as { error?: string; detail?: unknown };
  return { ok: false, detail: body.error ?? "could not reach the commander" };
}

export async function releaseAgent(agentId: string): Promise<void> {
  await fetch(`/api/agents/${agentId}`, { method: "DELETE" });
}
