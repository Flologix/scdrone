// The web app's link to the commander process.
//
// Every call is best-effort by design. The commander being down must never stop a pilot
// from flying: preemption failing means an agent keeps believing it owns a unit for a
// few seconds, while the order itself has already gone to the aircraft.

const BASE = process.env.SCDRONE_COMMANDER_URL ?? "http://127.0.0.1:8710";
const TOKEN = process.env.SCDRONE_COMMANDER_TOKEN ?? "";

async function call(path: string, init: RequestInit = {}): Promise<Response | null> {
  try {
    return await fetch(`${BASE}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...init.headers },
      signal: AbortSignal.timeout(4_000),
    });
  } catch {
    return null;
  }
}

/** Tell the commander the pilot has taken these units. Fire and forget. */
export async function preempt(units: readonly string[]): Promise<void> {
  if (units.length === 0) return;
  const r = await call("/preempt", { method: "POST", body: JSON.stringify({ units }) });
  if (!r?.ok) console.warn("[web] preempt failed — an agent may briefly still think it owns", units);
}

export type AgentsResponse = {
  /** The model behind every agent, so the UI can show what is flying the aircraft. */
  model?: string;
  agents: Array<{
    id: string; units: string[]; objective: string; state: string; notes: string[];
    history?: Array<{ at: string; woken_by: string; orders: string[]; state: string; notes: string }>;
  }>;
  ownership: Record<string, string>;
};

export async function fetchAgents(): Promise<AgentsResponse> {
  const r = await call("/agents");
  if (!r?.ok) return { agents: [], ownership: {} };
  return (await r.json()) as AgentsResponse;
}

export async function delegate(units: string[], objective: string): Promise<{ status: number; body: unknown }> {
  const r = await call("/agents", { method: "POST", body: JSON.stringify({ units, objective }) });
  if (!r) return { status: 503, body: { error: "commander_unreachable" } };
  return { status: r.status, body: await r.json() };
}

export async function releaseAgent(agentId: string): Promise<number> {
  const r = await call(`/agents/${agentId}`, { method: "DELETE" });
  return r?.status ?? 503;
}
