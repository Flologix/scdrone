# scdrone Plan 5 — Commander Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delegate a group of units and an objective to an agent that owns them, wakes only when something material happens, issues orders through the same executor a pilot uses, and queues for approval when it reaches the edge of its authority — with the pilot able to take any unit back at any moment.

**Architecture:** A new long-lived `packages/commander` process holds live world state, runs event detectors, and hosts agents. It reaches the outside world through exactly one function — `executeOrder()` — which is extracted from the web API route in Task 2 so that the commander cannot become a second execution pipeline. Agents are woken by a pure `shouldWake()` guard that drops immaterial events before any token is spent. Next.js proxies to the commander over a localhost control port guarded by a shared secret.

**Tech Stack:** Node 22+, TypeScript 5.7, `pg`, `mqtt`, vLLM serving an OpenAI-compatible endpoint with tool calling, Next.js 15 for the supervision UI.

**Spec:** `docs/superpowers/specs/2026-08-18-scdrone-design.md` §2.1, §4, §5.4 — including the five Plan 5 amendments in §3.4, §4.1, §4.2, §4.3 and §4.6.

---

## What already exists

Plans 1–4 built the pieces this plan assembles. Do not rebuild them:

| Already done | Where |
|---|---|
| `Command`, `Order`, `Issuer`, `Verdict` types | `packages/commands/src/command.ts`, `envelope.ts` |
| `plan(command, world) → UnitTarget[]` — pure | `packages/commands/src/plan.ts` |
| `check(order, envelope, world) → Verdict` — pure, already returns `exceeds-authority` | `packages/commands/src/envelope.ts` |
| `deconflict()` — pure | `packages/commands/src/deconflict.ts` |
| `commandTools()` → OpenAI tool schemas, `parseToolCall()` | `packages/commands/src/tools.ts` |
| `dispatch()`, `writeOrder()`, `buildWorldState()`, `TelemetryCache`, MQTT client | `packages/runtime/src/` |
| Map, selection, right-click move, ghost preview, VANTA chrome | `apps/web/` |

**The eight verbs are fixed.** This plan adds no verbs. An agent commands the same vocabulary a mouse does — that symmetry is the architecture, and breaking it here would undo Plans 1–4.

---

## The load-bearing rule

```
                  ┌──────────────────────────────┐
   pilot ────────►│                              │
   (web API)      │   executeOrder()             │──► check() ──► dispatch() ──► orders
                  │   packages/runtime           │
   agent ────────►│                              │
   (commander)    └──────────────────────────────┘
```

Through Plan 4 the `check → dispatch → log` sequence lived inline in `apps/web/app/api/command/route.ts`. If the commander re-implements it, this plan creates precisely the second execution pipeline the whole design exists to prevent — and the failure would be silent, because both paths would work.

**Task 2 extracts that sequence before any agent code is written.** Every later task calls it. If a task finds itself publishing to MQTT directly, or calling `check()` without `executeOrder()`, that is a design failure rather than a shortcut.

---

## File structure

| File | Responsibility |
|---|---|
| `packages/runtime/src/execute.ts` | **The one executor.** `check → dispatch → log`, called by web and commander alike. |
| `packages/commands/src/ownership.ts` | Pure: exclusive unit→agent ownership as immutable map operations. |
| `packages/commands/src/wake.ts` | Pure: `shouldWake()` and the `AgentEvent` union. |
| `packages/commander/src/config.ts` | The one place the commander reads env. |
| `packages/commander/src/llm.ts` | `LlmClient` interface + OpenAI-compatible and scripted implementations. |
| `packages/commander/src/agentLoop.ts` | One turn: build context → model → tool calls → `executeOrder`. |
| `packages/commander/src/detectors.ts` | Pure: world-diff → `AgentEvent[]`. |
| `packages/commander/src/agents.ts` | The registry: live agents, ownership, wake dispatch. |
| `packages/commander/src/store.ts` | Durability: persist and rehydrate agents. |
| `packages/commander/src/server.ts` | Localhost control port, bearer-token guarded. |
| `packages/commander/src/index.ts` | Process entry: wire MQTT, detectors, registry, server. |
| `apps/web/app/api/agents/route.ts` | Proxy to the commander for the UI. |
| `apps/web/app/api/approvals/route.ts` | Approval queue: list, approve, refuse. |
| `apps/web/src/ui/ApprovalPanel.tsx` | The supervise-by-exception surface. |
| `db/init.sql` | `agents` table; `orders` gains `approval`. |

---

## Task 1: Stand up vLLM

**Files:**
- Modify: `.env.example`, `apps/web/.env.local`
- Create: `scripts/vllm-up.sh`

No application code. This task exists because every later verification depends on a model that actually emits tool calls, and finding out at Task 8 that the engine cannot is expensive.

**Hardware reality:** the target machine has an RTX 3060 with 12 GB VRAM. A 7B in FP16 needs ~15 GB and will not fit. The plan pins a 4-bit AWQ build (~5 GB), leaving roughly 6 GB for the paged KV cache. The GGUF files under `~/Projects/AI Models` are **not** usable — vLLM's GGUF support is experimental and not the path here.

- [ ] **Step 1: Create the virtualenv and install vLLM**

**The system `python3` is 3.14, which vLLM has no wheels for.** Use `uv` (already installed)
to build the venv on 3.12, which it does support:

```bash
cd ~/Projects/scdrone
printf '\n# vLLM lives in its own venv (system python is 3.14; vllm needs <=3.12)\n.venv-vllm/\n' >> .gitignore
uv venv --python 3.12 .venv-vllm
VIRTUAL_ENV=.venv-vllm uv pip install vllm
```

This pulls several GB of CUDA and torch wheels and takes a while. Note the machine had
**34 GB free** when this plan was written, against roughly 15 GB of wheels plus ~5 GB of
model weights — check `df -h /home` first if it has filled since.

Verify:
```bash
.venv-vllm/bin/python -c "import vllm, torch; print('vllm', vllm.__version__, '| cuda', torch.cuda.is_available(), '|', torch.cuda.get_device_name(0))"
```
Expected: a version, `True`, and `NVIDIA GeForce RTX 3060`.

If `torch.cuda.is_available()` is `False`, stop and report — everything downstream depends on it.

- [ ] **Step 2: Write the launcher**

`scripts/vllm-up.sh`:
```bash
#!/usr/bin/env bash
# Serve the commander's model on an OpenAI-compatible endpoint.
#
# --enable-auto-tool-choice + --tool-call-parser hermes is what makes vLLM emit
# `tool_calls` in the response rather than describing the call in prose. Qwen2.5
# instruct models use the hermes parser; a different model family needs a different
# parser and the agent loop will silently see zero tool calls if it is wrong.
#
# --gpu-memory-utilization 0.90 leaves headroom on a 12 GB card. --max-model-len caps
# the KV cache; raise it only if agent context actually needs it, because it trades
# directly against how much cache fits.
set -euo pipefail
cd "$(dirname "$0")/.."

MODEL=${SCDRONE_LLM_MODEL:-Qwen/Qwen2.5-7B-Instruct-AWQ}
PORT=${SCDRONE_LLM_PORT:-8009}

exec .venv-vllm/bin/vllm serve "$MODEL" \
  --port "$PORT" \
  --quantization awq \
  --max-model-len 8192 \
  --gpu-memory-utilization 0.90 \
  --enable-auto-tool-choice \
  --tool-call-parser hermes
```

```bash
chmod +x scripts/vllm-up.sh
```

- [ ] **Step 3: Start it and wait for readiness**

```bash
cd ~/Projects/scdrone
nohup ./scripts/vllm-up.sh > /tmp/scdrone-vllm.log 2>&1 &
# First run downloads ~5 GB of weights. Poll rather than guessing a sleep.
timeout 1800 bash -c 'until curl -s -o /dev/null http://127.0.0.1:8009/v1/models; do sleep 10; done'
curl -s http://127.0.0.1:8009/v1/models | head -20
```
Expected: JSON naming the model. If it OOMs, drop to `--max-model-len 4096`, then to a 3B AWQ, and **report which you settled on** — later tasks state the model in their env.

- [ ] **Step 4: Prove it emits tool calls against the real schema**

This is the actual acceptance criterion for the task. Create `packages/commander/src/_probe.test.ts` temporarily — no, run it as a one-off script so no test file is committed:

```bash
cd ~/Projects/scdrone
cat > /tmp/vllm-probe.mjs <<'EOF'
const tools = [
  { type: "function", function: { name: "goto",
    description: "Fly units to a location, keeping their current relative arrangement.",
    parameters: { type: "object", additionalProperties: false,
      required: ["units", "lat", "lng"],
      properties: {
        units: { type: "array", items: { type: "string" }, description: "Unit ids." },
        lat: { type: "number" }, lng: { type: "number" },
      } } } },
];
const r = await fetch("http://127.0.0.1:8009/v1/chat/completions", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: process.env.SCDRONE_LLM_MODEL ?? "Qwen/Qwen2.5-7B-Instruct-AWQ",
    messages: [
      { role: "system", content: 'You command drones. You own ["u-1"]. It is at lat -35.36326, lng 149.16524. Use tools only.' },
      { role: "user", content: "Objective: hold station 100 m north of your current position." },
    ],
    tools, temperature: 0, stream: false,
  }),
});
const b = await r.json();
const m = b.choices?.[0]?.message;
console.log("http", r.status);
console.log("tool_calls:", JSON.stringify(m?.tool_calls ?? null));
console.log("content:", (m?.content ?? "").slice(0, 200));
process.exit(m?.tool_calls?.length ? 0 : 1);
EOF
node /tmp/vllm-probe.mjs; echo "exit=$?"
```
Expected: `exit=0` and a `goto` call. **If `tool_calls` is null but `content` contains a
`<tool_call>` block, read the JSON inside it before blaming the parser.** Two different
failures look identical here:

- *Parser wrong* — the JSON inside the tags is valid and the tags are simply not being
  extracted. Try `--tool-call-parser llama3_json`, or the parser matching your model family.
- *Model wrong* — the JSON is invalid, so the parser correctly declines it and falls back
  to prose. Observed with Qwen2.5-7B-AWQ, which emitted `"lat": -35.36326 + 0.001` — an
  arithmetic expression rather than a number. Giving the model concrete figures to use
  instead of values to derive fixes it.

**Known limitation of the 7B, measured during Task 1:** asked to move 100 m *north* from
latitude −35.36326 it produced −35.36416, which is 100 m *south*. In the southern
hemisphere north means latitude increases toward zero, and the model gets the sign wrong.
Tool calling works; the spatial reasoning is weak. Task 8's system prompt and Task 15's
acceptance criteria both have to account for that — see the note in Task 8 Step 1.

- [ ] **Step 5: Record the configuration**

Append to `.env.example` and `apps/web/.env.local`:
```bash
# Commander runtime
SCDRONE_COMMANDER_URL=http://127.0.0.1:8710
SCDRONE_COMMANDER_TOKEN=dev-commander-token-change-me
SCDRONE_COMMANDER_PORT=8710

# Inference (OpenAI-compatible; vLLM in v1)
SCDRONE_LLM_BASE_URL=http://127.0.0.1:8009/v1
SCDRONE_LLM_MODEL=Qwen/Qwen2.5-7B-Instruct-AWQ
SCDRONE_LLM_TIMEOUT_MS=60000
```

Use the model you actually got serving, not the default, if they differ.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add scripts/vllm-up.sh .env.example .gitignore
git commit -m "chore(commander): serve the agent model on vLLM

Pins the tool-call parser: without --enable-auto-tool-choice the model
describes calls in prose instead of emitting tool_calls, which the agent
loop would read as 'no action taken'."
```

---

## Task 2: One executor, two callers

**Files:**
- Create: `packages/runtime/src/execute.ts`
- Test: `packages/runtime/src/execute.test.ts`
- Modify: `packages/runtime/src/index.ts`, `apps/web/app/api/command/route.ts`

Pure refactor — behaviour must not change. Do this before any agent code exists, so there is never a moment where two execution paths are possible.

- [ ] **Step 1: Write the failing test**

`packages/runtime/src/execute.test.ts`:
```ts
import { describe, expect, test, vi } from "vitest";
import { DEFAULT_ENVELOPE, type Envelope, type Order, type WorldState } from "@scdrone/commands";
import { executeOrder } from "./execute.js";
import type { UnitRecord } from "./registry.js";

const envelope: Envelope = { ...DEFAULT_ENVELOPE, home: { lat: -35.363262, lng: 149.165237 } };

const unit = (id: string, sysid: number): UnitRecord => ({
  id, name: `SITL-${sysid}`, vehicleClass: "multicopter", tier: { tier: "waypoint" }, sysid,
});

const world = (id: string): WorldState => ({
  nowMs: 1_000,
  units: [{
    id, name: "SITL-1", vehicleClass: "multicopter", tier: { tier: "waypoint" },
    position: { lat: -35.363262, lng: 149.165237 }, altRelM: 30,
    velocity: { e: 0, n: 0, u: 0 }, batteryPct: 90, armed: true, lastTelemetryAt: 1_000,
  }],
});

const order = (id: string, at = { lat: -35.3630, lng: 149.1655 }): Order => ({
  id: "order-1",
  command: { verb: "goto", units: [id], at },
  issuedBy: { kind: "pilot" },
  issuedAt: 1_000,
});

/** A publisher that records rather than connecting to a broker. */
function fakePublisher() {
  const sent: Array<{ topic: string; payload: unknown }> = [];
  return {
    sent,
    isConnected: () => true,
    publishJson: async (topic: string, payload: unknown) => { sent.push({ topic, payload }); },
  };
}

/** A pool that records the inserted order row and returns a fixed id. */
function fakePool() {
  const inserted: unknown[][] = [];
  return {
    inserted,
    query: vi.fn(async (_sql: string, params: unknown[]) => {
      inserted.push(params);
      return { rows: [{ id: "order-row-1" }] };
    }),
  };
}

describe("executeOrder", () => {
  test("a passing order dispatches and logs as dispatched", async () => {
    const id = "u-1";
    const pub = fakePublisher();
    const pool = fakePool();
    const r = await executeOrder(order(id), envelope, world(id), {
      pool: pool as never, publisher: pub, units: [unit(id, 1)], commandPrefix: "gcs/commands",
    });

    expect(r.verdict.kind).toBe("pass");
    expect(r.dispatched).toBe(true);
    expect(r.published).toHaveLength(1);
    expect(pub.sent[0]!.topic).toBe("gcs/commands/drone/1/goto");
    expect(r.orderId).toBe("order-row-1");
  });

  test("a violating order is logged but never published", async () => {
    // 900 m is above the 120 m ceiling.
    const id = "u-1";
    const pub = fakePublisher();
    const pool = fakePool();
    const bad: Order = {
      ...order(id),
      command: { verb: "goto", units: [id], at: { lat: -35.3630, lng: 149.1655 }, alt: 900 },
    };
    const r = await executeOrder(bad, envelope, world(id), {
      pool: pool as never, publisher: pub, units: [unit(id, 1)], commandPrefix: "gcs/commands",
    });

    expect(r.verdict.kind).toBe("violate");
    expect(r.dispatched).toBe(false);
    expect(pub.sent).toHaveLength(0);
    // Refusals are still audited — "why did it not do that" needs a record too.
    expect(pool.inserted).toHaveLength(1);
  });

  test("an exceeds-authority order does not dispatch", async () => {
    // Battery under the 20% reserve puts a goto beyond delegated authority.
    const id = "u-1";
    const w = world(id);
    w.units[0]!.batteryPct = 5;
    const pub = fakePublisher();
    const pool = fakePool();
    const r = await executeOrder(order(id), envelope, w, {
      pool: pool as never, publisher: pub, units: [unit(id, 1)], commandPrefix: "gcs/commands",
    });

    expect(r.verdict.kind).toBe("exceeds-authority");
    expect(r.dispatched).toBe(false);
    expect(pub.sent).toHaveLength(0);
  });

  test("logs the issuer, so an agent order is distinguishable from a pilot order", async () => {
    const id = "u-1";
    const pool = fakePool();
    await executeOrder(
      { ...order(id), issuedBy: { kind: "agent", agentId: "agent-7" } },
      envelope, world(id),
      { pool: pool as never, publisher: fakePublisher(), units: [unit(id, 1)], commandPrefix: "gcs/commands" },
    );
    // issued_by is the second bound parameter of the INSERT.
    expect(JSON.parse(pool.inserted[0]![1] as string)).toEqual({ kind: "agent", agentId: "agent-7" });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ~/Projects/scdrone/packages/runtime && npx vitest run src/execute.test.ts
```
Expected: FAIL — cannot resolve `./execute.js`.

- [ ] **Step 3: Write the executor**

`packages/runtime/src/execute.ts`:
```ts
// The one execution path. Every order in the system — pilot gesture, agent tool call,
// approved queue entry — passes through this function.
//
// It exists as a function rather than a convention because the commander process is a
// second caller. A convention would have been re-implemented there in good faith, and
// the resulting divergence would be invisible: both paths would work, and they would
// slowly stop agreeing about what is allowed.

import { check, type Envelope, type Order, type Verdict, type WorldState } from "@scdrone/commands";
import type { Pool } from "pg";
import { dispatch, type DispatchResult } from "./dispatch.js";
import type { Publisher } from "./mqttClient.js";
import { orderLogRow, writeOrder } from "./orders.js";
import type { UnitRecord } from "./registry.js";

export type ExecuteDeps = {
  pool: Pool;
  publisher: Publisher;
  units: readonly UnitRecord[];
  commandPrefix: string;
};

export type ExecuteResult = {
  /** Row id in `orders`. Every call produces one, including refusals. */
  orderId: string;
  verdict: Verdict;
  dispatched: boolean;
  published: DispatchResult["published"];
  failed: DispatchResult["failed"];
};

export async function executeOrder(
  order: Order,
  envelope: Envelope,
  world: WorldState,
  deps: ExecuteDeps,
): Promise<ExecuteResult> {
  const verdict = check(order, envelope, world);

  let result: DispatchResult | null = null;
  if (verdict.kind === "pass") {
    result = await dispatch(order.command, verdict.targets, deps.units, deps.publisher, {
      commandPrefix: deps.commandPrefix,
    });
  }

  const dispatched = (result?.published.length ?? 0) > 0;
  // Refusals are audited too: "why did it not do that" is as important a question as
  // "why did it do that", and the agent's correction loop depends on the record.
  const orderId = await writeOrder(deps.pool, orderLogRow(order, verdict, dispatched));

  return {
    orderId,
    verdict,
    dispatched,
    published: result?.published ?? [],
    failed: result?.failed ?? [],
  };
}
```

- [ ] **Step 4: Run to verify it passes**

```bash
cd ~/Projects/scdrone/packages/runtime && npx vitest run src/execute.test.ts
```
Expected: 4 passed.

- [ ] **Step 5: Export it**

Add to `packages/runtime/src/index.ts`, after the `dispatch` export:
```ts
export { executeOrder, type ExecuteDeps, type ExecuteResult } from "./execute.js";
```

- [ ] **Step 6: Rewrite the web route to call it**

In `apps/web/app/api/command/route.ts`, replace the whole block from `const rt = await getRuntime();` down to the closing `);` of the final `return json(...)` in `POST` with:

```ts
  const rt = await getRuntime();
  const world = await rt.world();

  const order: Order = {
    id: crypto.randomUUID(),
    command,
    issuedBy: { kind: "pilot" },
    issuedAt: Date.now(),
  };

  const result = await executeOrder(order, rt.config.envelope, world, {
    pool: getPool(rt.config.databaseUrl),
    publisher: rt.publisher,
    units: await rt.units(),
    commandPrefix: rt.config.commandPrefix,
  });
  const { verdict } = result;

  return json({
    order_id: result.orderId,
    verdict: verdict.kind,
    ...(verdict.kind === "violate" ? { violations: verdict.violations } : {}),
    ...(verdict.kind === "exceeds-authority" ? { reasons: verdict.reasons } : {}),
    published: result.published,
    failed: result.failed,
  }, verdict.kind === "pass" ? 200 : 422);
```

And change the imports at the top of that file to:
```ts
import { parseToolCall, type Command, type Order } from "@scdrone/commands";
import { executeOrder, getPool } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";
```

`check`, `dispatch`, `orderLogRow` and `writeOrder` are no longer imported there — the executor owns them now.

- [ ] **Step 7: Verify nothing changed**

```bash
npm test && npm run typecheck
```
Expected: all pass, with 4 new tests in `runtime`. Report the counts.

Then confirm the API still behaves identically, with the stack up (`./scripts/dev-up.sh` plus SITL and the MAVProxy relay):
```bash
curl -s -X POST http://127.0.0.1:3210/api/command -H 'Content-Type: application/json' \
  -d '{"tool":{"name":"takeoff","args":{"units":["<unit-uuid>"],"alt":20}}}'
```
Expected: `"verdict": "pass"` and two published topics — `arm` then `takeoff`. Get `<unit-uuid>` from `curl -s http://127.0.0.1:3210/api/command`.

- [ ] **Step 8: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime apps/web
git commit -m "refactor(runtime): extract executeOrder — one path, two callers

The commander process is about to become a second caller of check → dispatch
→ log. Making that a function rather than a convention is what keeps a second
execution pipeline structurally impossible rather than merely discouraged."
```

---

## Task 3: Exclusive ownership

**Files:**
- Create: `packages/commands/src/ownership.ts`
- Test: `packages/commands/src/ownership.test.ts`
- Modify: `packages/commands/src/index.ts`

Pure, immutable map operations. Ownership is the rule that keeps two agents from fighting over one aircraft, so it belongs in the dependency-free package where it can be tested exhaustively without a process.

- [ ] **Step 1: Write the failing test**

`packages/commands/src/ownership.test.ts`:
```ts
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
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ~/Projects/scdrone/packages/commands && npx vitest run src/ownership.test.ts
```
Expected: FAIL — cannot resolve `./ownership.js`.

- [ ] **Step 3: Implement**

`packages/commands/src/ownership.ts`:
```ts
// Exclusive unit→agent ownership.
//
// One owner per unit, enforced by the data structure rather than by discipline: a Map
// has exactly one value per key, so divided ownership is not representable. Two agents
// commanding one aircraft is the failure this prevents, and it is not a failure that
// announces itself — the aircraft simply obeys whichever order arrived last.
//
// Every operation returns a new map. The registry swaps the reference; nothing mutates
// shared state, so a claim that turns out to conflict leaves no partial effect behind.

import type { AgentId, UnitId } from "./types.js";

export type Ownership = ReadonlyMap<UnitId, AgentId>;

export type ClaimResult =
  | { ok: true; ownership: Ownership }
  | { ok: false; conflicts: Array<{ unitId: UnitId; ownedBy: AgentId }> };

export function emptyOwnership(): Ownership {
  return new Map();
}

/**
 * Claim units for an agent. All or nothing: if any unit belongs to a different agent
 * the whole claim is refused, because an agent that half-owns its fleet cannot reason
 * about its own objective.
 *
 * Re-claiming units the agent already owns succeeds — that is what rehydration after a
 * restart does.
 */
export function claim(
  ownership: Ownership,
  agentId: AgentId,
  units: readonly UnitId[],
): ClaimResult {
  const conflicts: Array<{ unitId: UnitId; ownedBy: AgentId }> = [];
  for (const unitId of units) {
    const owner = ownership.get(unitId);
    if (owner != null && owner !== agentId) conflicts.push({ unitId, ownedBy: owner });
  }
  if (conflicts.length > 0) return { ok: false, conflicts };

  const next = new Map(ownership);
  for (const unitId of units) next.set(unitId, agentId);
  return { ok: true, ownership: next };
}

/** Release specific units, whoever owns them. This is what pilot preemption calls. */
export function release(ownership: Ownership, units: readonly UnitId[]): Ownership {
  const next = new Map(ownership);
  for (const unitId of units) next.delete(unitId);
  return next;
}

/** Release everything one agent holds. */
export function releaseAgent(ownership: Ownership, agentId: AgentId): Ownership {
  const next = new Map(ownership);
  for (const [unitId, owner] of ownership) if (owner === agentId) next.delete(unitId);
  return next;
}

export function ownerOf(ownership: Ownership, unitId: UnitId): AgentId | null {
  return ownership.get(unitId) ?? null;
}

export function unitsOwnedBy(ownership: Ownership, agentId: AgentId): UnitId[] {
  const out: UnitId[] = [];
  for (const [unitId, owner] of ownership) if (owner === agentId) out.push(unitId);
  return out;
}
```

- [ ] **Step 4: Run to verify it passes**

```bash
cd ~/Projects/scdrone/packages/commands && npx vitest run src/ownership.test.ts
```
Expected: 11 passed.

- [ ] **Step 5: Export**

Add to `packages/commands/src/index.ts`, after the `deconflict` export:
```ts
export {
  claim, emptyOwnership, ownerOf, release, releaseAgent, unitsOwnedBy,
  type ClaimResult, type Ownership,
} from "./ownership.js";
```

- [ ] **Step 6: Verify and commit**

```bash
npm test && npm run typecheck
node -e "const d=require('./packages/commands/package.json').dependencies||{};console.log(Object.keys(d).length?'FAIL':'PASS zero runtime dependencies')"
git add packages/commands
git commit -m "feat(commands): exclusive unit ownership as pure map operations"
```

---

## Task 4: The wake guard

**Files:**
- Create: `packages/commands/src/wake.ts`
- Test: `packages/commands/src/wake.test.ts`
- Modify: `packages/commands/src/index.ts`

The function that makes "agents cost nothing between events" true rather than aspirational. Measured against a warm 7B, a suppressed event costs ~0 ms where a turn costs several seconds.

**It must never exercise judgment.** It drops only what is definitionally immaterial — events about units the agent does not own, and repeats that are not state transitions. Anything ambiguous wakes the agent. A guard that started deciding *whether the objective needs attention* would be quietly doing the model's job in code that cannot explain itself.

- [ ] **Step 1: Write the failing test**

`packages/commands/src/wake.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { eventKey, shouldWake, type AgentEvent, type AgentSnapshot } from "./wake.js";

const agent = (over: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
  id: "a-1",
  units: ["u-1", "u-2"],
  state: "active",
  handled: new Set<string>(),
  ...over,
});

describe("ownership filtering", () => {
  test("wakes for an event about an owned unit", () => {
    expect(shouldWake(agent(), { kind: "arrived", units: ["u-1"] })).toBe(true);
  });

  test("ignores an event about a unit it does not own", () => {
    expect(shouldWake(agent(), { kind: "arrived", units: ["u-9"] })).toBe(false);
  });

  test("wakes when only some of the event's units are owned", () => {
    expect(shouldWake(agent(), { kind: "unit_lost", units: ["u-9", "u-2"] })).toBe(true);
  });

  test("ignores an event naming no units", () => {
    expect(shouldWake(agent(), { kind: "arrived", units: [] })).toBe(false);
  });
});

describe("repeat suppression", () => {
  test("suppresses an event already handled at this state", () => {
    const handled = new Set([eventKey({ kind: "arrived", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "arrived", units: ["u-1"] })).toBe(false);
  });

  test("a different event kind on the same unit still wakes", () => {
    const handled = new Set([eventKey({ kind: "arrived", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "battery_below_reserve", units: ["u-1"] })).toBe(true);
  });

  test("the same kind on a different unit still wakes", () => {
    const handled = new Set([eventKey({ kind: "arrived", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "arrived", units: ["u-2"] })).toBe(true);
  });

  test("event keys ignore unit order", () => {
    expect(eventKey({ kind: "arrived", units: ["u-2", "u-1"] }))
      .toBe(eventKey({ kind: "arrived", units: ["u-1", "u-2"] }));
  });
});

describe("agent state", () => {
  test("delegation always wakes, even with nothing handled", () => {
    expect(shouldWake(agent(), { kind: "delegated" })).toBe(true);
  });

  test("an ended agent never wakes", () => {
    expect(shouldWake(agent({ state: "ended" }), { kind: "arrived", units: ["u-1"] })).toBe(false);
    expect(shouldWake(agent({ state: "ended" }), { kind: "delegated" })).toBe(false);
  });

  test("an errored agent never wakes — it needs an operator, not another turn", () => {
    expect(shouldWake(agent({ state: "error" }), { kind: "arrived", units: ["u-1"] })).toBe(false);
  });

  test("a satisfied agent wakes when the world contradicts its conclusion", () => {
    // It decided the objective was met. Losing a unit or dropping below reserve means
    // that conclusion may no longer hold, so it gets to reconsider.
    const s = agent({ state: "satisfied" });
    expect(shouldWake(s, { kind: "unit_lost", units: ["u-1"] })).toBe(true);
    expect(shouldWake(s, { kind: "battery_below_reserve", units: ["u-1"] })).toBe(true);
    expect(shouldWake(s, { kind: "revoked", units: ["u-1"] })).toBe(true);
  });

  test("a satisfied agent does not re-wake on arrival", () => {
    // Arriving is the expected consequence of what it already did.
    expect(shouldWake(agent({ state: "satisfied" }), { kind: "arrived", units: ["u-1"] })).toBe(false);
  });
});

describe("revocation", () => {
  test("wakes on revocation of an owned unit", () => {
    expect(shouldWake(agent(), { kind: "revoked", units: ["u-1"] })).toBe(true);
  });

  test("revocation is never suppressed as a repeat", () => {
    // Losing a second unit matters even if losing the first already woke it.
    const handled = new Set([eventKey({ kind: "revoked", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "revoked", units: ["u-1"] })).toBe(true);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd ~/Projects/scdrone/packages/commands && npx vitest run src/wake.test.ts
```
Expected: FAIL — cannot resolve `./wake.js`.

- [ ] **Step 3: Implement**

`packages/commands/src/wake.ts`:
```ts
// The cheap path. Every event passes through here before any token is spent.
//
// The guard drops only what is definitionally immaterial: events about units the agent
// does not own, and repeats that are not state transitions. Anything ambiguous wakes
// the agent — this function must never decide *whether the objective needs attention*,
// because that is the model's job and code cannot explain the reasoning afterwards.
//
// Pure, so the whole wake policy is testable as input→output with no process, no clock,
// and no broker.

import type { AgentId, UnitId } from "./types.js";

export type AgentEvent =
  /** A newly delegated agent, so it can plan its first move. */
  | { kind: "delegated" }
  /** Units reached the target of their last dispatched order. */
  | { kind: "arrived"; units: readonly UnitId[] }
  /** Units crossed below the envelope's battery reserve. */
  | { kind: "battery_below_reserve"; units: readonly UnitId[] }
  /** Telemetry aged past the staleness threshold. */
  | { kind: "telemetry_stale"; units: readonly UnitId[] }
  /** Link gone long enough to treat the unit as lost. */
  | { kind: "unit_lost"; units: readonly UnitId[] }
  /** The pilot took units back. */
  | { kind: "revoked"; units: readonly UnitId[] };

export type AgentState = "active" | "satisfied" | "error" | "ended";

export type AgentSnapshot = {
  id: AgentId;
  units: readonly UnitId[];
  state: AgentState;
  /** Event keys already acted on. Cleared whenever the agent issues a new order, because
   *  a new order makes every prior conclusion provisional again. */
  handled: ReadonlySet<string>;
};

/** Events that reach a satisfied agent, because they can contradict its conclusion. */
const CONTRADICTS_SATISFIED = new Set<AgentEvent["kind"]>([
  "battery_below_reserve",
  "telemetry_stale",
  "unit_lost",
  "revoked",
]);

/** Events never suppressed as repeats — each occurrence is new information. */
const NEVER_REPEATED = new Set<AgentEvent["kind"]>(["revoked", "unit_lost", "delegated"]);

const unitsOf = (event: AgentEvent): readonly UnitId[] =>
  event.kind === "delegated" ? [] : event.units;

/** Stable identity for an event, order-independent so `[u-2,u-1]` matches `[u-1,u-2]`. */
export function eventKey(event: AgentEvent): string {
  return `${event.kind}:${[...unitsOf(event)].sort().join(",")}`;
}

export function shouldWake(agent: AgentSnapshot, event: AgentEvent): boolean {
  // An ended agent owns nothing. An errored one needs an operator, and waking it again
  // would just reproduce the error at the cost of another turn.
  if (agent.state === "ended" || agent.state === "error") return false;

  if (event.kind === "delegated") return true;

  const owned = new Set(agent.units);
  const touchesOwned = unitsOf(event).some((u) => owned.has(u));
  if (!touchesOwned) return false;

  if (agent.state === "satisfied" && !CONTRADICTS_SATISFIED.has(event.kind)) return false;

  if (NEVER_REPEATED.has(event.kind)) return true;
  return !agent.handled.has(eventKey(event));
}
```

- [ ] **Step 4: Run to verify it passes**

```bash
cd ~/Projects/scdrone/packages/commands && npx vitest run src/wake.test.ts
```
Expected: 15 passed.

- [ ] **Step 5: Export**

Add to `packages/commands/src/index.ts`, after the ownership export:
```ts
export {
  eventKey, shouldWake,
  type AgentEvent, type AgentSnapshot, type AgentState,
} from "./wake.js";
```

- [ ] **Step 6: Verify and commit**

```bash
cd ~/Projects/scdrone && npm test && npm run typecheck
git add packages/commands
git commit -m "feat(commands): pure wake guard — events reach the model only when material"
```

---

## Task 5: Schema — agents, and the queue that is the audit log

**Files:**
- Modify: `db/init.sql`

`db/init.sql` is rebased rather than migrated (the project is pre-release), so this edits the file and recreates the database.

The approval queue gets **no table of its own**. `orders` already records the command, the issuer and the verdict; an entry awaiting approval is an order row whose verdict is `exceeds-authority` and whose `approval` is `pending`. The audit log is the queue — which also means approving something cannot fail to be audited.

- [ ] **Step 1: Add the agents table and the approval column**

In `db/init.sql`, add after the `orders` table:

```sql
-- Delegations. `unit_ids` is the fleet the agent owns; ownership is exclusive and is
-- re-claimed from these rows when the commander restarts.
CREATE TABLE agents (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  unit_ids   UUID[] NOT NULL,
  objective  TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('active','satisfied','error','ended')),
  -- Why it ended or errored, shown to the operator. Null while active.
  detail     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only active agents hold units, so only they are rehydrated on restart.
CREATE INDEX agents_active_idx ON agents (state) WHERE state = 'active';
```

Then add the approval column to the existing `orders` table definition, after `dispatched`:

```sql
  -- The approval queue. Null for orders that never needed approval; 'pending' the moment
  -- an order comes back exceeds-authority. The audit log IS the queue, so an approval
  -- cannot happen without being recorded.
  approval     TEXT CHECK (approval IN ('pending','approved','refused')),
```

And an index for the queue read, after the table:
```sql
CREATE INDEX orders_pending_approval_idx ON orders (issued_at DESC) WHERE approval = 'pending';
```

- [ ] **Step 2: Recreate the database**

```bash
cd ~/Projects/scdrone
docker compose down -v          # -v drops the volume; init.sql only runs on a fresh one
docker compose up -d
until docker compose exec -T postgres pg_isready -U scdrone >/dev/null 2>&1; do sleep 1; done
```

- [ ] **Step 3: Verify the schema**

```bash
cd ~/Projects/scdrone
docker compose exec -T postgres psql -U scdrone -d scdrone -c "\d agents"
docker compose exec -T postgres psql -U scdrone -d scdrone -c "\d orders" | grep approval
docker compose exec -T postgres psql -U scdrone -d scdrone -c "SELECT name, sysid FROM units;"
```
Expected: the `agents` table with its check constraint, an `approval` column on `orders`, and the seeded `SITL-1` / `SITL-2` rows still present. **Report the unit UUIDs** — later tasks need them.

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add db/init.sql
git commit -m "feat(db): agents table, and orders.approval so the audit log is the queue"
```

---

## Task 6: The commander process

**Files:**
- Create: `packages/commander/package.json`, `packages/commander/tsconfig.json`, `packages/commander/vitest.config.ts`
- Create: `packages/commander/src/config.ts`, `packages/commander/src/server.ts`, `packages/commander/src/index.ts`
- Test: `packages/commander/src/config.test.ts`, `packages/commander/src/server.test.ts`

A skeleton that starts, subscribes to telemetry, and answers `/health` — no agents yet. Getting the process and its control port right on their own means the agent tasks that follow are debugging agents rather than plumbing.

- [ ] **Step 1: Package scaffolding**

`packages/commander/package.json`:
```json
{
  "name": "@scdrone/commander",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "scripts": {
    "start": "tsx src/index.ts",
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "build": "tsc"
  },
  "dependencies": {
    "@scdrone/commands": "*",
    "@scdrone/runtime": "*",
    "pg": "^8.13.1"
  },
  "devDependencies": {
    "@types/pg": "^8.11.10",
    "tsx": "^4.19.2",
    "vitest": "^2.1.8"
  }
}
```

`packages/commander/tsconfig.json` — copy `packages/runtime/tsconfig.json` verbatim so module resolution matches the other workspace packages:
```bash
cd ~/Projects/scdrone
cp packages/runtime/tsconfig.json packages/commander/tsconfig.json
cp packages/runtime/vitest.config.ts packages/commander/vitest.config.ts
```

Then `npm install` from the repo root to link the workspace.

- [ ] **Step 2: Write the failing config test**

`packages/commander/src/config.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { readCommanderConfig } from "./config.js";

const base = {
  DATABASE_URL: "postgres://scdrone:scdrone@127.0.0.1:5433/scdrone",
  MQTT_URL: "mqtt://127.0.0.1:1884",
  SCDRONE_HOME_LAT: "-35.363262",
  SCDRONE_HOME_LNG: "149.165237",
  SCDRONE_COMMANDER_TOKEN: "secret",
  SCDRONE_LLM_BASE_URL: "http://127.0.0.1:8009/v1",
  SCDRONE_LLM_MODEL: "Qwen/Qwen2.5-7B-Instruct-AWQ",
};

describe("readCommanderConfig", () => {
  test("reads the control port and token", () => {
    const c = readCommanderConfig({ ...base, SCDRONE_COMMANDER_PORT: "8710" });
    expect(c.port).toBe(8710);
    expect(c.token).toBe("secret");
  });

  test("defaults the port", () => {
    expect(readCommanderConfig(base).port).toBe(8710);
  });

  test("refuses to start without a token", () => {
    // An unguarded control port on localhost is still an unguarded control port: any
    // page in any browser on this machine could delegate a fleet.
    const { SCDRONE_COMMANDER_TOKEN: _drop, ...noToken } = base;
    expect(() => readCommanderConfig(noToken)).toThrowError(/SCDRONE_COMMANDER_TOKEN/);
  });

  test("carries the llm settings", () => {
    const c = readCommanderConfig(base);
    expect(c.llm.baseUrl).toBe("http://127.0.0.1:8009/v1");
    expect(c.llm.model).toBe("Qwen/Qwen2.5-7B-Instruct-AWQ");
    expect(c.llm.timeoutMs).toBe(60_000);
  });

  test("carries the runtime config through, so there is one envelope", () => {
    // The commander must not have its own idea of the safety envelope.
    const c = readCommanderConfig(base);
    expect(c.runtime.envelope.altCeilingM).toBe(120);
    expect(c.runtime.envelope.home).toEqual({ lat: -35.363262, lng: 149.165237 });
  });

  test("refuses a non-numeric port rather than defaulting", () => {
    expect(() => readCommanderConfig({ ...base, SCDRONE_COMMANDER_PORT: "eight" }))
      .toThrowError(/SCDRONE_COMMANDER_PORT/);
  });
});
```

- [ ] **Step 3: Run to verify it fails**, then implement.

`packages/commander/src/config.ts`:
```ts
// The one place the commander reads environment variables.
//
// It delegates to the runtime's readConfig for everything shared — database, broker,
// topic prefixes, and above all the safety envelope. The commander deliberately does not
// get its own envelope: two sources of truth for the altitude ceiling is exactly the
// class of bug the single-executor rule exists to prevent.

import { readConfig, type Config } from "@scdrone/runtime";

export type LlmConfig = {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  /** Sent as a bearer token when present. vLLM does not require one; cloud gateways do. */
  apiKey: string | null;
};

export type CommanderConfig = {
  port: number;
  token: string;
  llm: LlmConfig;
  runtime: Config;
};

type Env = Record<string, string | undefined>;

function required(env: Env, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`config: ${key} is required`);
  return v;
}

function port(env: Env): number {
  const raw = env.SCDRONE_COMMANDER_PORT?.trim();
  if (!raw) return 8710;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`config: SCDRONE_COMMANDER_PORT must be a port number, got "${raw}"`);
  }
  return n;
}

export function readCommanderConfig(env: Env = process.env): CommanderConfig {
  const timeoutRaw = env.SCDRONE_LLM_TIMEOUT_MS?.trim();
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`config: SCDRONE_LLM_TIMEOUT_MS must be a positive number, got "${timeoutRaw}"`);
  }

  return {
    port: port(env),
    // No default. An unguarded control port on localhost is still unguarded: any page in
    // any browser on this machine could otherwise delegate a fleet.
    token: required(env, "SCDRONE_COMMANDER_TOKEN"),
    llm: {
      baseUrl: required(env, "SCDRONE_LLM_BASE_URL").replace(/\/+$/, ""),
      model: required(env, "SCDRONE_LLM_MODEL"),
      timeoutMs,
      apiKey: env.SCDRONE_LLM_API_KEY?.trim() || null,
    },
    runtime: readConfig(env),
  };
}
```

Run: `cd packages/commander && npx vitest run src/config.test.ts` → 6 passed.

- [ ] **Step 4: Write the failing server test**

`packages/commander/src/server.test.ts`:
```ts
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createServer, type Routes } from "./server.js";

const TOKEN = "test-token";
let base = "";
let close: () => Promise<void>;

const routes: Routes = {
  "GET /health": async () => ({ status: 200, body: { ok: true } }),
  "POST /echo": async (body) => ({ status: 200, body: { got: body } }),
  "GET /boom": async () => { throw new Error("kaboom"); },
};

beforeAll(async () => {
  const s = await createServer({ port: 0, token: TOKEN, routes });
  base = `http://127.0.0.1:${s.port}`;
  close = s.close;
});
afterAll(async () => { await close(); });

const call = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...init.headers },
  });

describe("control port", () => {
  test("serves a routed GET", async () => {
    const r = await call("/health");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });

  test("parses a JSON body", async () => {
    const r = await call("/echo", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(await r.json()).toEqual({ got: { a: 1 } });
  });

  test("rejects a missing token", async () => {
    const r = await fetch(`${base}/health`);
    expect(r.status).toBe(401);
  });

  test("rejects a wrong token", async () => {
    const r = await fetch(`${base}/health`, { headers: { Authorization: "Bearer nope" } });
    expect(r.status).toBe(401);
  });

  test("404s an unknown route", async () => {
    expect((await call("/nope")).status).toBe(404);
  });

  test("405s a known path with the wrong method", async () => {
    expect((await call("/health", { method: "POST", body: "{}" })).status).toBe(405);
  });

  test("400s malformed JSON rather than crashing the process", async () => {
    const r = await fetch(`${base}/echo`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(r.status).toBe(400);
  });

  test("a throwing handler becomes a 500, not a dead process", async () => {
    // The commander is long-lived and holds flying aircraft. One bad request must never
    // take it down.
    const r = await call("/boom");
    expect(r.status).toBe(500);
    expect(await r.json()).toMatchObject({ error: "internal" });
  });
});
```

- [ ] **Step 5: Run to verify it fails**, then implement.

`packages/commander/src/server.ts`:
```ts
// The localhost control port.
//
// node:http rather than a framework: this serves a handful of routes to one caller on
// loopback, and the commander's dependency list is a thing worth keeping short.
//
// Every route is bearer-guarded. "It is only on localhost" is not access control — any
// page in any browser on this machine can reach loopback.

import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";

export type RouteResult = { status: number; body: unknown };
export type RouteHandler = (body: unknown, params: Record<string, string>) => Promise<RouteResult>;
/** Keyed `"<METHOD> /path"`. A trailing `/:id` segment binds into `params.id`. */
export type Routes = Record<string, RouteHandler>;

export type ServerOptions = { port: number; token: string; routes: Routes };
export type RunningServer = { port: number; close: () => Promise<void> };

const json = (res: ServerResponse, status: number, body: unknown) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
};

/** Match `"POST /agents/:id"` against `"POST /agents/abc"`, binding `{id: "abc"}`. */
function match(routes: Routes, method: string, path: string) {
  const want = path.split("/").filter(Boolean);
  let pathExists = false;

  for (const key of Object.keys(routes)) {
    const [routeMethod, routePath] = key.split(" ", 2) as [string, string];
    const parts = routePath.split("/").filter(Boolean);
    if (parts.length !== want.length) continue;

    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (p.startsWith(":")) params[p.slice(1)] = want[i]!;
      else if (p !== want[i]) { ok = false; break; }
    }
    if (!ok) continue;

    pathExists = true;
    // Distinguishing 405 from 404 tells a caller "right door, wrong knock", which is
    // the difference between a typo and a bug.
    if (routeMethod === method) return { handler: routes[key]!, params, pathExists };
  }
  return { handler: null, params: {}, pathExists };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createServer(opts: ServerOptions): Promise<RunningServer> {
  const server = createHttpServer((req, res) => {
    void (async () => {
      try {
        if (req.headers.authorization !== `Bearer ${opts.token}`) {
          json(res, 401, { error: "unauthorized" });
          return;
        }

        const path = new URL(req.url ?? "/", "http://localhost").pathname;
        const { handler, params, pathExists } = match(opts.routes, req.method ?? "GET", path);
        if (!handler) {
          json(res, pathExists ? 405 : 404, { error: pathExists ? "method_not_allowed" : "not_found" });
          return;
        }

        const raw = await readBody(req);
        let body: unknown = null;
        if (raw.length > 0) {
          try {
            body = JSON.parse(raw);
          } catch {
            json(res, 400, { error: "invalid_json" });
            return;
          }
        }

        const result = await handler(body, params);
        json(res, result.status, result.body);
      } catch (err) {
        // A long-lived process holding flying aircraft does not get to die of one bad
        // request. Log it and answer 500.
        console.error("[commander] request failed:", err);
        json(res, 500, { error: "internal", detail: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  return new Promise((resolve) => {
    server.listen(opts.port, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      resolve({
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
```

Run: `cd packages/commander && npx vitest run src/server.test.ts` → 8 passed.

- [ ] **Step 6: Write the process entry**

`packages/commander/src/index.ts`:
```ts
// The commander process.
//
// It exists as a separate process because agent lifetime must not depend on a browser
// session — closing a tab cannot be allowed to strand delegated units mid-flight.
//
// This file is wiring only: config, MQTT, telemetry cache, world snapshot, control port.
// Agents arrive in Task 7 onward.

import { TelemetryCache, buildWorldState, connect, createPublisher, getPool, loadUnits, parseTelemetry } from "@scdrone/runtime";
import { readCommanderConfig } from "./config.js";
import { createServer, type Routes } from "./server.js";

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
  const units = () => loadUnits(pool);
  const world = async () => buildWorldState(await units(), cache, Date.now());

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
        },
      };
    },
  };

  const server = await createServer({ port: config.port, token: config.token, routes });
  console.log(`[commander] control port http://127.0.0.1:${server.port}`);
  console.log(`[commander] mqtt ${config.runtime.mqttUrl} · llm ${config.llm.baseUrl} (${config.llm.model})`);

  const shutdown = async () => {
    console.log("[commander] shutting down");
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
```

- [ ] **Step 7: Run it against the live stack**

With docker and the bridge up plus SITL and the MAVProxy relay:
```bash
cd ~/Projects/scdrone
set -a; . ./apps/web/.env.local; set +a
./node_modules/.bin/tsx packages/commander/src/index.ts &
sleep 4
curl -s -H "Authorization: Bearer $SCDRONE_COMMANDER_TOKEN" http://127.0.0.1:8710/health
curl -s -o /dev/null -w "unauthorized → %{http_code}\n" http://127.0.0.1:8710/health
```
Expected: `{"ok":true,"mqtt":true,"units":2,"reporting":1}` and `unauthorized → 401`. **Report the output.**

- [ ] **Step 8: Add it to dev-up**

In `scripts/dev-up.sh`, after the bridge block and before the web block:
```bash
echo "▶ commander"
if pgrep -f "packages/commander/src/index.ts" >/dev/null; then
  echo "  already running"
else
  set -a; . ./apps/web/.env.local; set +a
  nohup ./node_modules/.bin/tsx packages/commander/src/index.ts \
    > /tmp/scdrone-commander.log 2>&1 &
  sleep 3
  echo "  started (log: /tmp/scdrone-commander.log)"
fi
```

- [ ] **Step 9: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commander scripts/dev-up.sh package-lock.json
git commit -m "feat(commander): process skeleton with a token-guarded control port

Separate process because agent lifetime must not depend on a browser session:
closing a tab cannot strand delegated units mid-flight."
```

---

## Task 7: The LLM client

**Files:**
- Create: `packages/commander/src/llm.ts`
- Test: `packages/commander/src/llm.test.ts`

Two implementations of one interface: the OpenAI-compatible client that talks to vLLM, and a scripted client that replays fixed turns so the agent loop is testable without a GPU.

- [ ] **Step 1: Write the failing test**

`packages/commander/src/llm.test.ts`:
```ts
import { describe, expect, test, vi } from "vitest";
import { openAiCompatible, scripted, type Turn } from "./llm.js";

const cfg = { baseUrl: "http://llm.test/v1", model: "test-model", timeoutMs: 5_000, apiKey: null };

/** A fetch stub returning one canned chat-completions response. */
const fetchReturning = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

describe("scripted", () => {
  test("replays turns in order", async () => {
    const turns: Turn[] = [
      { toolCalls: [{ id: "1", name: "goto", args: { units: ["u-1"] } }], content: null },
      { toolCalls: [], content: "done" },
    ];
    const c = scripted(turns);
    expect((await c.complete([], [])).toolCalls[0]!.name).toBe("goto");
    expect((await c.complete([], [])).content).toBe("done");
  });

  test("throws when the script runs out, rather than looping forever", async () => {
    const c = scripted([{ toolCalls: [], content: "only" }]);
    await c.complete([], []);
    await expect(c.complete([], [])).rejects.toThrow(/script_exhausted/);
  });

  test("records the messages it was given, so a test can assert on context", async () => {
    const c = scripted([{ toolCalls: [], content: "ok" }]);
    await c.complete([{ role: "user", content: "objective: hold" }], []);
    expect(c.calls[0]![0]!.content).toContain("hold");
  });
});

describe("openAiCompatible", () => {
  test("parses tool calls", async () => {
    const fetchFn = fetchReturning({
      choices: [{ message: { content: null, tool_calls: [
        { id: "call_1", type: "function", function: { name: "goto", arguments: '{"units":["u-1"],"lat":1,"lng":2}' } },
      ] } }],
    });
    const c = openAiCompatible(cfg, fetchFn as never);
    const turn = await c.complete([{ role: "user", content: "go" }], []);
    expect(turn.toolCalls).toEqual([{ id: "call_1", name: "goto", args: { units: ["u-1"], lat: 1, lng: 2 } }]);
  });

  test("parses a content-only turn", async () => {
    const c = openAiCompatible(cfg, fetchReturning({ choices: [{ message: { content: "nothing to do" } }] }) as never);
    const turn = await c.complete([], []);
    expect(turn.toolCalls).toEqual([]);
    expect(turn.content).toBe("nothing to do");
  });

  test("posts the model and tools it was configured with", async () => {
    const fetchFn = fetchReturning({ choices: [{ message: { content: "ok" } }] });
    const c = openAiCompatible(cfg, fetchFn as never);
    await c.complete([{ role: "user", content: "x" }], [{ type: "function", function: { name: "goto" } }] as never);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("http://llm.test/v1/chat/completions");
    const sent = JSON.parse((init as RequestInit).body as string);
    expect(sent.model).toBe("test-model");
    expect(sent.tools).toHaveLength(1);
    // Determinism matters more than variety when the output flies aircraft.
    expect(sent.temperature).toBe(0);
  });

  test("drops a tool call whose arguments are not valid JSON", async () => {
    // A malformed call is not an order. Better to see zero calls and let the loop tell
    // the model it produced nothing than to guess at what it meant.
    const c = openAiCompatible(cfg, fetchReturning({
      choices: [{ message: { tool_calls: [{ id: "1", function: { name: "goto", arguments: "{oops" } }] } }],
    }) as never);
    expect((await c.complete([], [])).toolCalls).toEqual([]);
  });

  test("throws a readable error on a non-200", async () => {
    const c = openAiCompatible(cfg, fetchReturning({ error: "bad" }, 500) as never);
    await expect(c.complete([], [])).rejects.toThrow(/llm_http_500/);
  });

  test("sends a bearer token when one is configured", async () => {
    const fetchFn = fetchReturning({ choices: [{ message: { content: "ok" } }] });
    await openAiCompatible({ ...cfg, apiKey: "sk-test" }, fetchFn as never).complete([], []);
    const init = fetchFn.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
  });
});
```

- [ ] **Step 2: Run to verify it fails**, then implement.

`packages/commander/src/llm.ts`:
```ts
// The model interface, and its two implementations.
//
// The surface is deliberately the smallest thing that works: messages and tools in, one
// turn out. vLLM, llama.cpp, ollama and the cloud gateways all speak this, which is why
// §4.6 could promise that swapping engines is a config change.
//
// `scripted` is not a mock — it is a second real implementation. The agent loop's tests
// exercise the same code path production uses, with the model's output as fixed data.

import type { ToolSchema } from "@scdrone/commands";

export type Message =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

export type Turn = {
  toolCalls: ToolCall[];
  /** Prose the model returned. Null when it only called tools. */
  content: string | null;
};

export type LlmClient = {
  complete(messages: readonly Message[], tools: readonly ToolSchema[]): Promise<Turn>;
};

type Fetch = typeof globalThis.fetch;

export function openAiCompatible(
  cfg: { baseUrl: string; model: string; timeoutMs: number; apiKey: string | null },
  fetchFn: Fetch = globalThis.fetch,
): LlmClient {
  return {
    async complete(messages, tools) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
      try {
        const res = await fetchFn(`${cfg.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: cfg.model,
            messages,
            ...(tools.length > 0 ? { tools } : {}),
            // Determinism beats variety when the output flies aircraft.
            temperature: 0,
            stream: false,
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          throw new Error(`llm_http_${res.status}: ${(await res.text()).slice(0, 300)}`);
        }

        const body = (await res.json()) as {
          choices?: Array<{ message?: {
            content?: string | null;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          } }>;
        };
        const message = body.choices?.[0]?.message;

        const toolCalls: ToolCall[] = [];
        for (const raw of message?.tool_calls ?? []) {
          const name = raw.function?.name;
          if (!name) continue;
          let args: unknown;
          try {
            args = JSON.parse(raw.function?.arguments ?? "{}");
          } catch {
            // A malformed call is not an order. Dropping it makes the loop report "no
            // action taken", which the model can correct, rather than guessing.
            continue;
          }
          if (typeof args !== "object" || args === null || Array.isArray(args)) continue;
          toolCalls.push({ id: raw.id ?? `call_${toolCalls.length}`, name, args: args as Record<string, unknown> });
        }

        return { toolCalls, content: message?.content ?? null };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type ScriptedClient = LlmClient & {
  /** Every message array the loop passed in, so tests can assert on context building. */
  calls: Array<readonly Message[]>;
};

export function scripted(turns: readonly Turn[]): ScriptedClient {
  let i = 0;
  const calls: Array<readonly Message[]> = [];
  return {
    calls,
    async complete(messages) {
      calls.push(messages);
      const turn = turns[i++];
      // Running out means the loop took more turns than the test expected. Failing loudly
      // beats returning an empty turn and quietly passing a test of the wrong behaviour.
      if (!turn) throw new Error(`script_exhausted: no turn ${i} of ${turns.length}`);
      return turn;
    },
  };
}
```

Run: `cd packages/commander && npx vitest run src/llm.test.ts` → 9 passed.

- [ ] **Step 3: Verify against the real engine**

With vLLM serving from Task 1:
```bash
cd ~/Projects/scdrone
set -a; . ./apps/web/.env.local; set +a
node --experimental-strip-types -e '
import { openAiCompatible } from "./packages/commander/src/llm.ts";
import { commandTools } from "./packages/commands/src/index.ts";
const c = openAiCompatible({
  baseUrl: process.env.SCDRONE_LLM_BASE_URL, model: process.env.SCDRONE_LLM_MODEL,
  timeoutMs: 60000, apiKey: null,
});
const t = await c.complete([
  { role: "system", content: "You command drones. You own [\"u-1\"], at lat -35.36326 lng 149.16524, 30 m. Use tools only." },
  { role: "user", content: "Objective: hold station 100 m north." },
], commandTools());
console.log("toolCalls:", JSON.stringify(t.toolCalls));
console.log("content:", t.content);
'
```
Expected: one `goto` call with `lat` near `-35.3623`. **Report what came back** — if `toolCalls` is empty and `content` describes the action, revisit the Task 1 tool-call parser.

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commander
git commit -m "feat(commander): OpenAI-compatible LLM client plus a scripted twin

scripted() is a second real implementation rather than a mock, so agent-loop
tests exercise the production code path with the model's output as fixed data."
```

---

## Task 8: One agent turn

**Files:**
- Create: `packages/commander/src/agentLoop.ts`
- Test: `packages/commander/src/agentLoop.test.ts`

Build context → ask the model → run its tool calls through `executeOrder` → feed the verdicts back. This is the recorded-transcript test surface §9 calls for.

**Bounded on purpose:** at most `MAX_TOOL_CALLS_PER_TURN` calls, and exactly one model round-trip per event. An agent cannot spend a fleet's worth of GPU on one battery threshold.

- [ ] **Step 1: Write the failing test**

`packages/commander/src/agentLoop.test.ts`:
```ts
import { describe, expect, test, vi } from "vitest";
import type { Unit, WorldState } from "@scdrone/commands";
import { MAX_TOOL_CALLS_PER_TURN, runTurn, type TurnDeps } from "./agentLoop.js";
import { scripted, type Turn } from "./llm.js";

const unit = (id: string): Unit => ({
  id, name: id, vehicleClass: "multicopter", tier: { tier: "waypoint" },
  position: { lat: -35.363262, lng: 149.165237 }, altRelM: 30,
  velocity: { e: 0, n: 0, u: 0 }, batteryPct: 88, armed: true, lastTelemetryAt: 1_000,
});

const world: WorldState = { nowMs: 1_000, units: [unit("u-1"), unit("u-2")] };

const agent = { id: "a-1", units: ["u-1", "u-2"], objective: "hold station 100 m north" };

/** An executor that records orders and always passes. */
function fakeExec() {
  const orders: unknown[] = [];
  const execute = vi.fn(async (order: never) => {
    orders.push(order);
    return { orderId: `o-${orders.length}`, verdict: { kind: "pass", targets: [] }, dispatched: true, published: [], failed: [] };
  });
  return { orders, execute };
}

const deps = (turns: Turn[], exec = fakeExec()): { deps: TurnDeps; exec: ReturnType<typeof fakeExec> } => ({
  deps: { llm: scripted(turns), execute: exec.execute as never, world: async () => world },
  exec,
});

describe("issuing orders", () => {
  test("runs a tool call through the executor", async () => {
    const { deps: d, exec } = deps([
      { toolCalls: [{ id: "1", name: "goto", args: { units: ["u-1", "u-2"], lat: -35.3623, lng: 149.16524 } }], content: null },
    ]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).toHaveBeenCalledTimes(1);
    expect(r.ordersIssued).toBe(1);
    expect(r.state).toBe("active");
  });

  test("stamps the order with agent provenance", async () => {
    // This is what drives the ownership halo on the map.
    const { deps: d, exec } = deps([
      { toolCalls: [{ id: "1", name: "halt", args: { units: ["u-1"] } }], content: null },
    ]);
    await runTurn(agent, { kind: "delegated" }, d);
    expect((exec.orders[0] as { issuedBy: unknown }).issuedBy).toEqual({ kind: "agent", agentId: "a-1" });
  });

  test("refuses a tool call naming a unit the agent does not own", async () => {
    // Ownership is the whole safety story. A model that names someone else's aircraft
    // gets told so, and nothing is dispatched.
    const { deps: d, exec } = deps([
      { toolCalls: [{ id: "1", name: "goto", args: { units: ["u-9"], lat: 1, lng: 2 } }], content: null },
    ]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).not.toHaveBeenCalled();
    expect(r.ordersIssued).toBe(0);
    expect(r.notes.join(" ")).toMatch(/not_owned/);
  });

  test("caps tool calls per turn", async () => {
    const many = Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 3 }, (_, i) => ({
      id: String(i), name: "halt", args: { units: ["u-1"] },
    }));
    const { deps: d, exec } = deps([{ toolCalls: many, content: null }]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).toHaveBeenCalledTimes(MAX_TOOL_CALLS_PER_TURN);
    expect(r.notes.join(" ")).toMatch(/tool_call_cap/);
  });

  test("skips an unparseable tool call but still runs the others", async () => {
    const { deps: d, exec } = deps([{
      toolCalls: [
        { id: "1", name: "goto", args: { units: ["u-1"] } },        // missing lat/lng
        { id: "2", name: "halt", args: { units: ["u-1"] } },
      ],
      content: null,
    }]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).toHaveBeenCalledTimes(1);
    expect(r.ordersIssued).toBe(1);
  });
});

describe("concluding", () => {
  test("a turn with no tool calls leaves the agent satisfied", async () => {
    const { deps: d } = deps([{ toolCalls: [], content: "Already holding station. No action needed." }]);
    const r = await runTurn(agent, { kind: "arrived", units: ["u-1"] }, d);
    expect(r.state).toBe("satisfied");
    expect(r.ordersIssued).toBe(0);
  });

  test("issuing an order keeps it active", async () => {
    const { deps: d } = deps([{ toolCalls: [{ id: "1", name: "halt", args: { units: ["u-1"] } }], content: null }]);
    expect((await runTurn(agent, { kind: "delegated" }, d)).state).toBe("active");
  });

  test("a model failure parks the agent in error rather than retrying forever", async () => {
    const d: TurnDeps = {
      llm: { complete: async () => { throw new Error("llm_http_500: boom"); } },
      execute: fakeExec().execute as never,
      world: async () => world,
    };
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(r.state).toBe("error");
    expect(r.notes.join(" ")).toMatch(/llm_http_500/);
  });
});

describe("context", () => {
  test("tells the model only about units the agent owns", async () => {
    const w: WorldState = { nowMs: 1_000, units: [unit("u-1"), unit("u-2"), unit("u-3")] };
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(agent, { kind: "delegated" }, { llm, execute: fakeExec().execute as never, world: async () => w });
    const system = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    expect(system).toContain("u-1");
    expect(system).toContain("u-2");
    expect(system).not.toContain("u-3");
  });

  test("includes the objective and the waking event", async () => {
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(agent, { kind: "battery_below_reserve", units: ["u-1"] },
      { llm, execute: fakeExec().execute as never, world: async () => world });
    const text = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    expect(text).toContain("hold station 100 m north");
    expect(text).toContain("battery_below_reserve");
  });
});
```

- [ ] **Step 2: Run to verify it fails**, then implement.

`packages/commander/src/agentLoop.ts`:
```ts
// One agent turn: context in, orders out.
//
// The loop deliberately does not verify geometry, altitude, spacing or battery — that is
// `check()`'s job inside `executeOrder`, and duplicating it here would create a second
// opinion about what is safe. What this file does own is the one thing the envelope
// cannot know: whether the agent is allowed to name these units at all.

import {
  commandTools, parseToolCall,
  type AgentEvent, type AgentState, type Command, type Order, type UnitId, type WorldState,
} from "@scdrone/commands";
import type { ExecuteResult } from "@scdrone/runtime";
import type { LlmClient, Message } from "./llm.js";

/** A model that wants twenty orders for one battery warning is confused, not thorough. */
export const MAX_TOOL_CALLS_PER_TURN = 4;

export type AgentRecord = {
  id: string;
  units: readonly UnitId[];
  objective: string;
};

export type TurnDeps = {
  llm: LlmClient;
  /** Bound `executeOrder`, so the loop cannot reach MQTT any other way. */
  execute: (order: Order) => Promise<ExecuteResult>;
  world: () => Promise<WorldState>;
};

export type TurnResult = {
  state: AgentState;
  ordersIssued: number;
  /** Human-readable trail for the order log and the operator. */
  notes: string[];
};

function describeUnits(world: WorldState, owned: readonly UnitId[]): string {
  const set = new Set(owned);
  const lines = world.units
    .filter((u) => set.has(u.id))
    .map((u) => {
      const pos = u.position ? `${u.position.lat.toFixed(6)}, ${u.position.lng.toFixed(6)}` : "position unknown";
      return `  ${u.id}  ${pos}  alt ${u.altRelM.toFixed(0)} m  battery ${u.batteryPct}%  ${u.armed ? "armed" : "disarmed"}`;
    });
  return lines.length > 0 ? lines.join("\n") : "  (no telemetry for any owned unit)";
}

function buildMessages(agent: AgentRecord, event: AgentEvent, world: WorldState): Message[] {
  const system = [
    "You are a commander agent for a fleet of drones.",
    "",
    `You own exactly these units: ${JSON.stringify(agent.units)}.`,
    "You may not command any other unit. Naming one is refused.",
    "",
    "Current state of your units:",
    describeUnits(world, agent.units),
    "",
    `Your objective: ${agent.objective}`,
    "",
    "Issue orders only through the provided tools. Every call must name units explicitly.",
    "If the objective is already met, call no tool and say briefly why.",
    "Safety limits — altitude, geofence, spacing, battery — are enforced for you; do not",
    "try to work around a refusal, correct the order instead.",
  ].join("\n");

  const woken =
    event.kind === "delegated"
      ? "You have just been delegated these units. Decide your first action."
      : `Woken by: ${event.kind} affecting ${JSON.stringify(event.units)}. Decide what to do.`;

  return [
    { role: "system", content: system },
    { role: "user", content: woken },
  ];
}

export async function runTurn(
  agent: AgentRecord,
  event: AgentEvent,
  deps: TurnDeps,
): Promise<TurnResult> {
  const notes: string[] = [];
  const world = await deps.world();

  let turn;
  try {
    turn = await deps.llm.complete(buildMessages(agent, event, world), commandTools());
  } catch (err) {
    // Parking beats retrying: a model that is down stays down, and a loop that keeps
    // trying burns a GPU while an operator sees nothing wrong.
    notes.push(`llm_failed: ${err instanceof Error ? err.message : String(err)}`);
    return { state: "error", ordersIssued: 0, notes };
  }

  const calls = turn.toolCalls.slice(0, MAX_TOOL_CALLS_PER_TURN);
  if (turn.toolCalls.length > calls.length) {
    notes.push(`tool_call_cap: ${turn.toolCalls.length} calls requested, ran ${calls.length}`);
  }

  const owned = new Set(agent.units);
  let ordersIssued = 0;

  for (const call of calls) {
    let command: Command;
    try {
      command = parseToolCall(call.name, call.args);
    } catch (err) {
      notes.push(`bad_tool_call ${call.name}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    // The one check that belongs here rather than in the envelope: the envelope knows
    // what is safe, not who is allowed to ask.
    const trespass = command.units.filter((u) => !owned.has(u));
    if (trespass.length > 0) {
      notes.push(`not_owned: ${JSON.stringify(trespass)} — refused, agent owns ${JSON.stringify(agent.units)}`);
      continue;
    }

    const order: Order = {
      id: crypto.randomUUID(),
      command,
      issuedBy: { kind: "agent", agentId: agent.id },
      issuedAt: Date.now(),
    };
    const result = await deps.execute(order);
    ordersIssued++;
    notes.push(`${command.verb} → ${result.verdict.kind}${result.dispatched ? " (dispatched)" : ""}`);
  }

  // No orders and no refusals means the model looked and chose to act on nothing, which
  // is the definition of satisfied. Refusals leave it active so it can correct itself
  // on the next event.
  const state: AgentState = ordersIssued === 0 && notes.length === 0 ? "satisfied" : "active";
  if (turn.content) notes.push(`said: ${turn.content.slice(0, 200)}`);
  return { state, ordersIssued, notes };
}
```

- [ ] **Step 3: Run to verify it passes**

```bash
cd ~/Projects/scdrone/packages/commander && npx vitest run src/agentLoop.test.ts
```
Expected: 10 passed.

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commander
git commit -m "feat(commander): one bounded agent turn through the shared executor

The loop verifies ownership and nothing else — the envelope knows what is
safe, this knows who is allowed to ask. Duplicating check() here would create
a second opinion about safety."
```

---

## Task 9: Event detectors

**Files:**
- Create: `packages/commander/src/detectors.ts`
- Test: `packages/commander/src/detectors.test.ts`

A pure diff of two world snapshots into `AgentEvent[]`. Pure because "did this unit just cross the battery reserve" is exactly the kind of edge condition that is miserable to debug live and trivial to pin as a table of cases.

Ported in spirit from FLAI's `arrivalDetector.ts` (90 lines) and `deviceStaleness.ts` (39 lines).

- [ ] **Step 1: Write the failing test**

`packages/commander/src/detectors.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import type { Unit, WorldState } from "@scdrone/commands";
import { ARRIVAL_RADIUS_M, detectEvents, LOST_MS, STALE_MS } from "./detectors.js";

const HOME = { lat: -35.363262, lng: 149.165237 };

const unit = (id: string, over: Partial<Unit> = {}): Unit => ({
  id, name: id, vehicleClass: "multicopter", tier: { tier: "waypoint" },
  position: HOME, altRelM: 30, velocity: { e: 0, n: 0, u: 0 },
  batteryPct: 80, armed: true, lastTelemetryAt: 100_000,
  ...over,
});

const world = (units: Unit[], nowMs = 100_000): WorldState => ({ nowMs, units });

const NO_TARGETS = new Map<string, { lat: number; lng: number }>();

describe("battery", () => {
  test("fires when a unit crosses below the reserve", () => {
    const before = world([unit("u-1", { batteryPct: 25 })]);
    const after = world([unit("u-1", { batteryPct: 18 })]);
    const events = detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS);
    expect(events).toContainEqual({ kind: "battery_below_reserve", units: ["u-1"] });
  });

  test("does not fire while it stays below — crossing is the event, not the state", () => {
    const before = world([unit("u-1", { batteryPct: 18 })]);
    const after = world([unit("u-1", { batteryPct: 17 })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });

  test("does not fire on a tick above the reserve", () => {
    const before = world([unit("u-1", { batteryPct: 61 })]);
    const after = world([unit("u-1", { batteryPct: 60 })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });

  test("groups every unit that crossed into one event", () => {
    const before = world([unit("u-1", { batteryPct: 25 }), unit("u-2", { batteryPct: 25 })]);
    const after = world([unit("u-1", { batteryPct: 10 }), unit("u-2", { batteryPct: 11 })]);
    const e = detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS);
    expect(e).toContainEqual({ kind: "battery_below_reserve", units: ["u-1", "u-2"] });
  });
});

describe("arrival", () => {
  test("fires when a unit reaches its target", () => {
    const targets = new Map([["u-1", HOME]]);
    const before = world([unit("u-1", { position: { lat: -35.3640, lng: 149.1652 } })]);
    const after = world([unit("u-1", { position: HOME })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, targets))
      .toContainEqual({ kind: "arrived", units: ["u-1"] });
  });

  test("does not fire while still en route", () => {
    // ~90 m away, outside the arrival radius.
    const targets = new Map([["u-1", HOME]]);
    const before = world([unit("u-1", { position: { lat: -35.3650, lng: 149.1652 } })]);
    const after = world([unit("u-1", { position: { lat: -35.3641, lng: 149.1652 } })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, targets)).toEqual([]);
  });

  test("does not re-fire once already inside the radius", () => {
    const targets = new Map([["u-1", HOME]]);
    const before = world([unit("u-1", { position: HOME })]);
    const after = world([unit("u-1", { position: HOME })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, targets)).toEqual([]);
  });

  test("a unit with no outstanding target never arrives", () => {
    const before = world([unit("u-1", { position: { lat: -35.3640, lng: 149.1652 } })]);
    const after = world([unit("u-1", { position: HOME })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });
});

describe("staleness and loss", () => {
  test("fires stale when telemetry ages past the threshold", () => {
    const before = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000);
    const after = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 1);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS))
      .toContainEqual({ kind: "telemetry_stale", units: ["u-1"] });
  });

  test("fires lost, not stale, once past the loss threshold", () => {
    // Escalation must not double-report: an operator seeing both would reasonably ask
    // which one is true.
    const before = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 1);
    const after = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + LOST_MS + 1);
    const e = detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS);
    expect(e).toContainEqual({ kind: "unit_lost", units: ["u-1"] });
    expect(e.some((x) => x.kind === "telemetry_stale")).toBe(false);
  });

  test("does not re-fire stale every tick", () => {
    const before = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 1);
    const after = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 2);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });
});

describe("first snapshot", () => {
  test("a null previous world produces no events", () => {
    // Everything looks like a transition on the first tick. Reporting them all would
    // wake every agent at startup for conditions that may be hours old.
    const after = world([unit("u-1", { batteryPct: 5 })]);
    expect(detectEvents(null, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });

  test("a unit that appears mid-run produces no event on its first sighting", () => {
    const before = world([unit("u-1")]);
    const after = world([unit("u-1"), unit("u-2", { batteryPct: 5 })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });
});

describe("ARRIVAL_RADIUS_M", () => {
  test("is large enough for GPS scatter and small enough to mean arrived", () => {
    expect(ARRIVAL_RADIUS_M).toBeGreaterThanOrEqual(5);
    expect(ARRIVAL_RADIUS_M).toBeLessThanOrEqual(25);
  });
});
```

- [ ] **Step 2: Run to verify it fails**, then implement.

`packages/commander/src/detectors.ts`:
```ts
// World-diff → events. Pure, so every edge condition is a table row rather than a
// twenty-minute SITL session.
//
// Everything here reports **transitions**, never states. "Battery is below reserve" is
// true on every tick for the rest of the flight; "battery just crossed below reserve" is
// true once. Waking an agent on the former would be a loop with a five-second GPU turn
// in it.

import { distanceMeters, type AgentEvent, type LatLng, type UnitId, type WorldState } from "@scdrone/commands";

/** Inside this distance of its target, a unit has arrived. Wide enough for GPS scatter,
 *  narrow enough that "arrived" means it. */
export const ARRIVAL_RADIUS_M = 12;

/** Telemetry older than this is stale — visible to the operator, still recoverable. */
export const STALE_MS = 10_000;

/** Older than this and the unit is treated as lost. */
export const LOST_MS = 30_000;

export type DetectorEnvelope = { batteryReservePct: number };

/** Where each unit was last ordered to go, so arrival is measurable. */
export type OutstandingTargets = ReadonlyMap<UnitId, LatLng>;

const ageOf = (world: WorldState, lastTelemetryAt: number) => world.nowMs - lastTelemetryAt;

export function detectEvents(
  before: WorldState | null,
  after: WorldState,
  envelope: DetectorEnvelope,
  targets: OutstandingTargets,
): AgentEvent[] {
  // On the first snapshot every condition looks like a transition. Reporting them would
  // wake every agent at startup over conditions that may be hours old.
  if (!before) return [];

  const prev = new Map(before.units.map((u) => [u.id, u]));

  const crossedBattery: UnitId[] = [];
  const arrived: UnitId[] = [];
  const stale: UnitId[] = [];
  const lost: UnitId[] = [];

  for (const unit of after.units) {
    const was = prev.get(unit.id);
    // A unit seen for the first time has no "before", so nothing about it is a transition.
    if (!was) continue;

    if (was.batteryPct >= envelope.batteryReservePct && unit.batteryPct < envelope.batteryReservePct) {
      crossedBattery.push(unit.id);
    }

    const target = targets.get(unit.id);
    if (target && unit.position && was.position) {
      const nowIn = distanceMeters(unit.position, target) <= ARRIVAL_RADIUS_M;
      const wasIn = distanceMeters(was.position, target) <= ARRIVAL_RADIUS_M;
      if (nowIn && !wasIn) arrived.push(unit.id);
    }

    const ageNow = ageOf(after, unit.lastTelemetryAt);
    const ageWas = ageOf(before, was.lastTelemetryAt);
    // Escalation, not accumulation: past the loss threshold it is lost, not also stale.
    if (ageNow > LOST_MS && ageWas <= LOST_MS) lost.push(unit.id);
    else if (ageNow > STALE_MS && ageWas <= STALE_MS) stale.push(unit.id);
  }

  const events: AgentEvent[] = [];
  if (arrived.length > 0) events.push({ kind: "arrived", units: arrived });
  if (crossedBattery.length > 0) events.push({ kind: "battery_below_reserve", units: crossedBattery });
  if (stale.length > 0) events.push({ kind: "telemetry_stale", units: stale });
  if (lost.length > 0) events.push({ kind: "unit_lost", units: lost });
  return events;
}
```

- [ ] **Step 3: Run to verify it passes**

```bash
cd ~/Projects/scdrone/packages/commander && npx vitest run src/detectors.test.ts
```
Expected: 14 passed.

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commander
git commit -m "feat(commander): pure event detectors over a world diff

Everything reports transitions, never states: 'battery is below reserve' is
true every tick for the rest of the flight and would put a five-second GPU
turn inside a ten-hertz loop."
```

---

## Task 10: The registry — agents that persist and rehydrate

**Files:**
- Create: `packages/commander/src/store.ts`, `packages/commander/src/agents.ts`
- Test: `packages/commander/src/agents.test.ts`

The registry holds live agents, enforces ownership, routes events through `shouldWake`, and runs turns. The store puts it in Postgres so a restart does not strand flying aircraft.

- [ ] **Step 1: Write the store**

`packages/commander/src/store.ts`:
```ts
// Durability. Delegations outlive the process, because a commander restart with three
// aircraft in the air must not turn them into unowned units mid-flight.

import type { Pool } from "pg";
import type { AgentState } from "@scdrone/commands";

export type AgentRow = {
  id: string;
  unitIds: string[];
  objective: string;
  state: AgentState;
  detail: string | null;
};

type DbRow = { id: string; unit_ids: string[]; objective: string; state: AgentState; detail: string | null };

const toAgentRow = (r: DbRow): AgentRow => ({
  id: r.id, unitIds: r.unit_ids, objective: r.objective, state: r.state, detail: r.detail,
});

export async function insertAgent(
  pool: Pool,
  agent: { id: string; unitIds: string[]; objective: string },
): Promise<AgentRow> {
  // The caller supplies the id rather than letting the database generate it, so that
  // ownership can be claimed before this await. See AgentRegistry.delegate.
  const { rows } = await pool.query<DbRow>(
    `INSERT INTO agents (id, unit_ids, objective, state) VALUES ($1, $2, $3, 'active')
     RETURNING id, unit_ids, objective, state, detail`,
    [agent.id, agent.unitIds, agent.objective],
  );
  return toAgentRow(rows[0]!);
}

export async function updateAgent(
  pool: Pool,
  id: string,
  patch: { state?: AgentState; unitIds?: string[]; detail?: string | null },
): Promise<void> {
  await pool.query(
    `UPDATE agents SET
       state      = COALESCE($2, state),
       unit_ids   = COALESCE($3, unit_ids),
       detail     = COALESCE($4, detail),
       updated_at = now()
     WHERE id = $1`,
    [id, patch.state ?? null, patch.unitIds ?? null, patch.detail ?? null],
  );
}

export async function loadActiveAgents(pool: Pool): Promise<AgentRow[]> {
  const { rows } = await pool.query<DbRow>(
    `SELECT id, unit_ids, objective, state, detail FROM agents WHERE state = 'active'
     ORDER BY created_at`,
  );
  return rows.map(toAgentRow);
}
```

- [ ] **Step 2: Write the failing registry test**

`packages/commander/src/agents.test.ts`:
```ts
import { describe, expect, test, vi } from "vitest";
import type { WorldState } from "@scdrone/commands";
import { AgentRegistry, type RegistryDeps } from "./agents.js";

const world: WorldState = { nowMs: 1_000, units: [] };

/** An in-memory stand-in for the store, so the registry is testable without Postgres. */
function fakeStore() {
  const rows = new Map<string, { id: string; unitIds: string[]; objective: string; state: string; detail: string | null }>();
  return {
    rows,
    insertAgent: vi.fn(async (_pool: never, a: { id: string; unitIds: string[]; objective: string }) => {
      const row = { id: a.id, unitIds: a.unitIds, objective: a.objective, state: "active" as const, detail: null };
      rows.set(row.id, row);
      return row;
    }),
    updateAgent: vi.fn(async (_pool: never, id: string, patch: Record<string, unknown>) => {
      const row = rows.get(id);
      if (row) Object.assign(row, patch);
    }),
    loadActiveAgents: vi.fn(async () => [...rows.values()].filter((r) => r.state === "active")),
  };
}

const deps = (over: Partial<RegistryDeps> = {}): RegistryDeps => ({
  pool: {} as never,
  store: fakeStore() as never,
  world: async () => world,
  runTurn: vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [] })),
  ...over,
});

describe("delegate", () => {
  test("creates an agent that owns its units", async () => {
    const r = new AgentRegistry(deps());
    const res = await r.delegate(["u-1", "u-2"], "hold station");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(r.ownerOfUnit("u-1")).toBe(res.agentId);
  });

  test("refuses units already owned by another agent", async () => {
    const r = new AgentRegistry(deps());
    await r.delegate(["u-1"], "first");
    const second = await r.delegate(["u-1", "u-2"], "second");
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.conflicts[0]!.unitId).toBe("u-1");
  });

  test("a refused delegation leaves no agent behind", async () => {
    const r = new AgentRegistry(deps());
    await r.delegate(["u-1"], "first");
    await r.delegate(["u-1"], "second");
    expect(r.list()).toHaveLength(1);
  });

  test("concurrent delegations of the same unit — exactly one wins", async () => {
    // The claim must commit before the INSERT await, or both calls pass the check and
    // the loser leaves an orphaned active row owning units it does not hold.
    const r = new AgentRegistry(deps());
    const [a, b] = await Promise.all([r.delegate(["u-1"], "first"), r.delegate(["u-1"], "second")]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(r.list()).toHaveLength(1);
  });

  test("delegating wakes the agent immediately", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "hold");
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn.mock.calls[0]![1]).toEqual({ kind: "delegated" });
  });
});

describe("event routing", () => {
  test("routes an event only to the owning agent", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: ["x"] }));
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1"], "one");
    await r.delegate(["u-2"], "two");
    await r.drain();
    runTurn.mockClear();

    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(1);
    if (!a.ok) return;
    expect((runTurn.mock.calls[0]![0] as { id: string }).id).toBe(a.agentId);
  });

  test("suppresses an event for units nobody owns", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.handleEvents([{ kind: "arrived", units: ["u-9"] }]);
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });

  test("does not wake twice for the same event", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(1);
  });

  test("issuing an order clears handled events, so arrival can fire again", async () => {
    // A new order makes every prior conclusion provisional: arriving at the new target
    // is genuinely new information.
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(2);
  });
});

describe("preemption", () => {
  test("releases the named units and wakes the agent", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1", "u-2", "u-3"], "three");
    await r.drain();
    runTurn.mockClear();

    await r.preempt(["u-2"]);
    await r.drain();

    expect(r.ownerOfUnit("u-2")).toBeNull();
    if (!a.ok) return;
    expect(r.ownerOfUnit("u-1")).toBe(a.agentId);
    expect(runTurn.mock.calls[0]![1]).toEqual({ kind: "revoked", units: ["u-2"] });
  });

  test("an agent that loses its last unit ends", async () => {
    const r = new AgentRegistry(deps());
    const a = await r.delegate(["u-1"], "one");
    await r.drain();
    await r.preempt(["u-1"]);
    await r.drain();
    if (!a.ok) return;
    expect(r.list().find((x) => x.id === a.agentId)!.state).toBe("ended");
  });

  test("preempting units nobody owns is a no-op", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.preempt(["u-9"]);
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });
});

describe("rehydrate", () => {
  test("re-claims units for agents that were active", async () => {
    const store = fakeStore();
    await store.insertAgent({} as never, { id: "a-1", unitIds: ["u-1", "u-2"], objective: "survived a restart" });
    const r = new AgentRegistry(deps({ store: store as never }));
    await r.rehydrate();
    expect(r.ownerOfUnit("u-1")).toBe("a-1");
    expect(r.list()).toHaveLength(1);
  });

  test("rehydration does not immediately burn a turn", async () => {
    // Resuming from live telemetry means waiting for the next real event, not
    // re-deciding on startup with a world that has not changed.
    const store = fakeStore();
    await store.insertAgent({} as never, { id: "a-1", unitIds: ["u-1"], objective: "x" });
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ store: store as never, runTurn }));
    await r.rehydrate();
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 3: Run to verify it fails**, then implement.

`packages/commander/src/agents.ts`:
```ts
// The registry: live agents, who owns what, and which events are worth a turn.
//
// Turns run one at a time per agent through a promise chain rather than concurrently.
// Two turns for the same agent in flight together would race on `handled` and could
// issue contradictory orders to the same aircraft seconds apart.

import {
  claim, emptyOwnership, eventKey, ownerOf, release, releaseAgent, shouldWake,
  type AgentEvent, type AgentState, type Ownership, type UnitId, type WorldState,
} from "@scdrone/commands";
import type { Pool } from "pg";
import type { AgentRecord, TurnResult } from "./agentLoop.js";
import * as defaultStore from "./store.js";

export type LiveAgent = {
  id: string;
  units: UnitId[];
  objective: string;
  state: AgentState;
  handled: Set<string>;
  /** Most recent turn notes, surfaced to the operator. */
  notes: string[];
};

export type RegistryDeps = {
  pool: Pool;
  store: typeof defaultStore;
  world: () => Promise<WorldState>;
  runTurn: (agent: AgentRecord, event: AgentEvent) => Promise<TurnResult>;
};

export type DelegateResult =
  | { ok: true; agentId: string }
  | { ok: false; conflicts: Array<{ unitId: UnitId; ownedBy: string }> };

export class AgentRegistry {
  #ownership: Ownership = emptyOwnership();
  readonly #agents = new Map<string, LiveAgent>();
  /** Serialises turns per agent. */
  readonly #queues = new Map<string, Promise<void>>();
  readonly #deps: RegistryDeps;

  constructor(deps: RegistryDeps) {
    this.#deps = deps;
  }

  list(): LiveAgent[] {
    return [...this.#agents.values()];
  }

  ownerOfUnit(unitId: UnitId): string | null {
    return ownerOf(this.#ownership, unitId);
  }

  /** Unit → agent, for the map's ownership halos. */
  ownershipMap(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const agent of this.#agents.values()) {
      if (agent.state === "ended") continue;
      for (const unitId of agent.units) out[unitId] = agent.id;
    }
    return out;
  }

  async delegate(units: UnitId[], objective: string): Promise<DelegateResult> {
    // The id is generated here rather than by the database so the claim commits BEFORE
    // the first await. Checking availability, awaiting an INSERT, and then claiming
    // would let two concurrent delegations of the same unit both pass the check — and
    // the loser would leave an orphaned active row owning units it does not hold.
    const agentId = crypto.randomUUID();
    const claimed = claim(this.#ownership, agentId, units);
    if (!claimed.ok) return { ok: false, conflicts: claimed.conflicts };
    this.#ownership = claimed.ownership;

    try {
      await this.#deps.store.insertAgent(this.#deps.pool, { id: agentId, unitIds: units, objective });
    } catch (err) {
      // Hand the units back. A claim with no row behind it would strand them until restart.
      this.#ownership = releaseAgent(this.#ownership, agentId);
      throw err;
    }

    this.#agents.set(agentId, {
      id: agentId, units: [...units], objective, state: "active", handled: new Set(), notes: [],
    });
    this.#enqueue(agentId, { kind: "delegated" });
    return { ok: true, agentId };
  }

  /** Route detector output to whichever agents care. */
  async handleEvents(events: readonly AgentEvent[]): Promise<void> {
    for (const event of events) {
      for (const agent of this.#agents.values()) {
        if (shouldWake(agent, event)) this.#enqueue(agent.id, event);
      }
    }
  }

  /**
   * The pilot takes units back. Per §4.1 this is per-unit and immediate: ownership is
   * gone before the agent is told, so there is no window in which both believe they
   * command the aircraft.
   */
  async preempt(units: readonly UnitId[]): Promise<void> {
    const affected = new Map<string, UnitId[]>();
    for (const unitId of units) {
      const owner = ownerOf(this.#ownership, unitId);
      if (!owner) continue;
      const list = affected.get(owner) ?? [];
      list.push(unitId);
      affected.set(owner, list);
    }
    if (affected.size === 0) return;

    this.#ownership = release(this.#ownership, units);

    for (const [agentId, taken] of affected) {
      const agent = this.#agents.get(agentId);
      if (!agent) continue;
      const takenSet = new Set(taken);
      agent.units = agent.units.filter((u) => !takenSet.has(u));

      if (agent.units.length === 0) {
        // Nothing left to command. Ending is honest; a zero-unit agent would wake
        // forever and never be able to act.
        agent.state = "ended";
        agent.notes = ["all units revoked by pilot"];
        await this.#deps.store.updateAgent(this.#deps.pool, agentId, {
          state: "ended", unitIds: [], detail: "all units revoked by pilot",
        });
        continue;
      }

      await this.#deps.store.updateAgent(this.#deps.pool, agentId, { unitIds: agent.units });
      this.#enqueue(agentId, { kind: "revoked", units: taken });
    }
  }

  /** Re-claim units for agents that were active when the process stopped. */
  async rehydrate(): Promise<void> {
    const rows = await this.#deps.store.loadActiveAgents(this.#deps.pool);
    for (const row of rows) {
      const claimed = claim(this.#ownership, row.id, row.unitIds);
      if (!claimed.ok) {
        console.error(`[commander] rehydrate: ${row.id} conflicts, skipping`, claimed.conflicts);
        continue;
      }
      this.#ownership = claimed.ownership;
      this.#agents.set(row.id, {
        id: row.id, units: [...row.unitIds], objective: row.objective,
        state: row.state, handled: new Set(), notes: [],
      });
    }
    // Deliberately no wake. §4.5 says agents resume from live telemetry, which means
    // waiting for the next real event rather than re-deciding against an unchanged world.
    if (rows.length > 0) console.log(`[commander] rehydrated ${rows.length} agent(s)`);
  }

  async release(agentId: string): Promise<void> {
    const agent = this.#agents.get(agentId);
    if (!agent) return;
    this.#ownership = releaseAgent(this.#ownership, agentId);
    agent.state = "ended";
    agent.units = [];
    await this.#deps.store.updateAgent(this.#deps.pool, agentId, {
      state: "ended", unitIds: [], detail: "released by operator",
    });
  }

  /** Resolve once every queued turn has finished. Tests and shutdown use this. */
  async drain(): Promise<void> {
    await Promise.all([...this.#queues.values()]);
  }

  #enqueue(agentId: string, event: AgentEvent): void {
    const prior = this.#queues.get(agentId) ?? Promise.resolve();
    const next = prior.then(() => this.#runOne(agentId, event)).catch((err) => {
      console.error(`[commander] turn failed for ${agentId}:`, err);
    });
    this.#queues.set(agentId, next);
  }

  async #runOne(agentId: string, event: AgentEvent): Promise<void> {
    const agent = this.#agents.get(agentId);
    if (!agent || agent.state === "ended" || agent.state === "error") return;
    // Re-check at run time: the queue may have been built before an earlier turn changed
    // the agent's state or fleet.
    if (!shouldWake(agent, event)) return;

    const result = await this.#deps.runTurn(
      { id: agent.id, units: [...agent.units], objective: agent.objective },
      event,
    );

    agent.state = result.state;
    agent.notes = result.notes;
    if (result.ordersIssued > 0) {
      // A new order makes every prior conclusion provisional, so previously handled
      // events become relevant again — arriving at the *new* target is real news.
      agent.handled.clear();
    } else {
      agent.handled.add(eventKey(event));
    }

    await this.#deps.store.updateAgent(this.#deps.pool, agentId, {
      state: result.state,
      detail: result.notes.join(" · ").slice(0, 500) || null,
    });
  }
}
```

- [ ] **Step 4: Run to verify it passes**

```bash
cd ~/Projects/scdrone/packages/commander && npx vitest run src/agents.test.ts
```
Expected: 14 passed.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commander
git commit -m "feat(commander): agent registry with ownership, wake routing, and rehydrate

Turns are serialised per agent: two concurrent turns would race on the handled
set and could issue contradictory orders to one aircraft seconds apart."
```

---

## Task 11: Wire the commander together

**Files:**
- Modify: `packages/commander/src/index.ts`

Everything built so far becomes one running process: telemetry → detectors → registry → turns → `executeOrder`.

- [ ] **Step 1: Replace `packages/commander/src/index.ts` entirely**

```ts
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
  loadUnits, parseTelemetry, type UnitRecord,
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

  // Unit records change rarely; re-reading them every tick would be a query per second
  // for data that is effectively static.
  let units: UnitRecord[] = await loadUnits(pool);
  const world = async (): Promise<WorldState> => buildWorldState(units, cache, Date.now());

  // Where each unit was last successfully sent, so the arrival detector has a target.
  const targets = new Map<UnitId, LatLng>();

  const execute = async (order: Order) => {
    const result = await executeOrder(order, config.runtime.envelope, await world(), {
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
    runTurn: (agent, event) => runTurn(agent, event, { llm, execute, world }),
  });

  await registry.rehydrate();

  let previous: WorldState | null = null;
  const tick = setInterval(() => {
    void (async () => {
      const next = await world();
      const events = detectEvents(previous, next, config.runtime.envelope, targets);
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
        },
      };
    },

    "GET /agents": async () => ({
      status: 200,
      body: {
        agents: registry.list().map((a) => ({
          id: a.id, units: a.units, objective: a.objective, state: a.state, notes: a.notes,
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
      if (wanted.length > config.runtime.envelope.maxUnitsPerAgent) {
        return { status: 422, body: {
          error: "too_many_units",
          detail: `cap is ${config.runtime.envelope.maxUnitsPerAgent}, asked for ${wanted.length}`,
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
```

- [ ] **Step 2: Verify it starts and answers**

With docker, bridge, SITL, MAVProxy and vLLM up:
```bash
cd ~/Projects/scdrone
set -a; . ./apps/web/.env.local; set +a
./node_modules/.bin/tsx packages/commander/src/index.ts > /tmp/scdrone-commander.log 2>&1 &
sleep 5
H="Authorization: Bearer $SCDRONE_COMMANDER_TOKEN"
curl -s -H "$H" http://127.0.0.1:8710/health
curl -s -H "$H" http://127.0.0.1:8710/agents
```
Expected: health showing `"agents":0`, and an empty agent list. **Report both.**

- [ ] **Step 3: Delegate an objective and watch it fly**

Take off first so the aircraft is airborne, then delegate. Substitute the SITL-1 UUID from Task 5:
```bash
cd ~/Projects/scdrone
U1=$(docker compose exec -T postgres psql -U scdrone -d scdrone -t -A -c "SELECT id FROM units WHERE name='SITL-1'")
curl -s -X POST http://127.0.0.1:3210/api/command -H 'Content-Type: application/json' \
  -d "{\"tool\":{\"name\":\"takeoff\",\"args\":{\"units\":[\"$U1\"],\"alt\":30}}}" | head -5
sleep 25

H="Authorization: Bearer $SCDRONE_COMMANDER_TOKEN"
curl -s -X POST -H "$H" -H 'Content-Type: application/json' \
  -d "{\"units\":[\"$U1\"],\"objective\":\"Hold station 80 metres north of your current position.\"}" \
  http://127.0.0.1:8710/agents
sleep 30
curl -s -H "$H" http://127.0.0.1:8710/agents
curl -s http://127.0.0.1:3210/api/command | head -14
tail -30 /tmp/scdrone-commander.log
```

Expected: a `201` with an `agent_id`; the commander log showing a turn and a `goto`; and the unit's position moved roughly 80 m north. **Report the agent's `notes`, the order log, and how far the aircraft actually moved.**

Confirm the order carries agent provenance:
```bash
docker compose exec -T postgres psql -U scdrone -d scdrone -c \
  "SELECT verdict, issued_by, dispatched FROM orders ORDER BY issued_at DESC LIMIT 3;"
```
Expected: the most recent row has `issued_by` of `{"kind": "agent", "agentId": "..."}`.

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commander
git commit -m "feat(commander): wire telemetry, detectors, registry and turns into one process"
```

---

## Task 12: Pilot preemption

**Files:**
- Modify: `apps/web/src/runtime.ts`, `apps/web/app/api/command/route.ts`
- Create: `apps/web/src/commander.ts`

The rule that eliminates operator-versus-agent contention: a pilot order on an owned unit takes it back, immediately, with no negotiation.

- [ ] **Step 1: Write the commander client**

`apps/web/src/commander.ts`:
```ts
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
  agents: Array<{ id: string; units: string[]; objective: string; state: string; notes: string[] }>;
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
```

- [ ] **Step 2: Preempt on every pilot order**

In `apps/web/app/api/command/route.ts`, add the import:
```ts
import { preempt } from "@/src/commander";
```

Then in `POST`, immediately **before** the `executeOrder` call:
```ts
  // §4.1 — the pilot always preempts. Ownership is released before the order goes out, so
  // there is no window in which an agent and the pilot both believe they command the unit.
  await preempt(command.units);
```

- [ ] **Step 3: Verify against a live agent**

With the full stack and vLLM up, and an agent delegated as in Task 11:
```bash
cd ~/Projects/scdrone
H="Authorization: Bearer $SCDRONE_COMMANDER_TOKEN"
U1=$(docker compose exec -T postgres psql -U scdrone -d scdrone -t -A -c "SELECT id FROM units WHERE name='SITL-1'")

curl -s -H "$H" http://127.0.0.1:8710/agents | head -20      # owns SITL-1
curl -s -X POST http://127.0.0.1:3210/api/command -H 'Content-Type: application/json' \
  -d "{\"command\":{\"verb\":\"halt\",\"units\":[\"$U1\"]}}" | head -5
sleep 3
curl -s -H "$H" http://127.0.0.1:8710/agents | head -20      # ownership gone
```
Expected: after the pilot order, `ownership` no longer maps the unit, and the agent is `ended` (it held only that one unit). **Report the before and after.**

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web
git commit -m "feat(web): pilot orders preempt agent ownership immediately

Preemption runs before dispatch, so there is never a window in which an agent
and the pilot both believe they command the same aircraft. Best-effort by
design: a commander that is down must not stop a pilot from flying."
```

---

## Task 13: The approval queue

**Files:**
- Create: `apps/web/app/api/approvals/route.ts`, `apps/web/app/api/approvals/[id]/route.ts`
- Modify: `packages/runtime/src/orders.ts`, `packages/runtime/src/index.ts`, `packages/runtime/src/execute.ts`
- Test: `packages/runtime/src/orders.test.ts`

An order that comes back `exceeds-authority` becomes a `pending` row. Approving it **re-plans and re-checks against the world as it is now** — §4.3's amendment — because the alternative is flying to coordinates computed against a world that has since moved.

- [ ] **Step 1: Extend the order store**

Add to `packages/runtime/src/orders.ts`:
```ts
export type PendingOrder = {
  id: string;
  command: Order["command"];
  issuedBy: Issuer;
  violations: Violation[];
  issuedAt: string;
};

/** Mark a queued order. Only an exceeds-authority order is ever pending. */
export async function setApproval(
  pool: Pool,
  orderId: string,
  approval: "approved" | "refused",
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE orders SET approval = $2 WHERE id = $1 AND approval = 'pending'`,
    [orderId, approval],
  );
  // Zero rows means it was already decided or never pending — the caller reports a
  // conflict rather than silently double-approving.
  return (rowCount ?? 0) > 0;
}

export async function loadPendingOrders(pool: Pool, limit = 20): Promise<PendingOrder[]> {
  const { rows } = await pool.query<{
    id: string; command: Order["command"]; issued_by: Issuer;
    violations: Violation[]; issued_at: Date;
  }>(
    `SELECT id, command, issued_by, violations, issued_at FROM orders
     WHERE approval = 'pending' ORDER BY issued_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: r.id, command: r.command, issuedBy: r.issued_by,
    violations: r.violations, issuedAt: r.issued_at.toISOString(),
  }));
}

export async function loadPendingOrder(pool: Pool, orderId: string): Promise<PendingOrder | null> {
  const { rows } = await pool.query<{
    id: string; command: Order["command"]; issued_by: Issuer;
    violations: Violation[]; issued_at: Date;
  }>(
    `SELECT id, command, issued_by, violations, issued_at FROM orders
     WHERE id = $1 AND approval = 'pending'`,
    [orderId],
  );
  const r = rows[0];
  return r
    ? { id: r.id, command: r.command, issuedBy: r.issued_by, violations: r.violations, issuedAt: r.issued_at.toISOString() }
    : null;
}
```

Update `orderLogRow` so an `exceeds-authority` verdict enters the queue. Change the `OrderRow` type and the return of `orderLogRow`:
```ts
export type OrderRow = {
  command: Order["command"];
  issuedBy: Issuer;
  verdict: Verdict["kind"];
  violations: Violation[];
  targets: UnitTarget[];
  dispatched: boolean;
  /** Null unless the order needs an operator. The audit log is the approval queue. */
  approval: "pending" | null;
};
```
and in the returned object add:
```ts
    approval: verdict.kind === "exceeds-authority" ? "pending" : null,
```

Update `writeOrder`'s INSERT to carry it:
```ts
    `INSERT INTO orders (command, issued_by, verdict, violations, targets, dispatched, approval)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
```
and append `row.approval` to the parameter array.

- [ ] **Step 2: Add tests for the queue behaviour**

`packages/runtime/src/orders.test.ts` already imports `describe`, `expect`, `test` and
`orderLogRow`. **Do not re-import them** — add `Verdict` to the existing
`@scdrone/commands` type import if it is not already there, then append only the block
below to the end of the file:

```ts
const queued: Order = {
  id: "o-1",
  command: { verb: "halt", units: ["u-1"] },
  issuedBy: { kind: "agent", agentId: "a-1" },
  issuedAt: 1_000,
};

describe("approval queueing", () => {
  test("an exceeds-authority order enters the queue as pending", () => {
    const v: Verdict = { kind: "exceeds-authority", reasons: [{ rule: "battery_reserve", message: "low" }], targets: [] };
    expect(orderLogRow(queued, v, false).approval).toBe("pending");
  });

  test("a passing order is not queued", () => {
    expect(orderLogRow(queued, { kind: "pass", targets: [] }, true).approval).toBeNull();
  });

  test("a violating order is not queued — it is refused, not deferred", () => {
    // A hard-limit breach is not something an operator may wave through.
    const v: Verdict = { kind: "violate", violations: [{ rule: "alt_ceiling", message: "too high" }] };
    expect(orderLogRow(queued, v, false).approval).toBeNull();
  });
});
```

Run: `cd packages/runtime && npx vitest run src/orders.test.ts` → previous tests plus 3.

- [ ] **Step 3: Export the new functions**

In `packages/runtime/src/index.ts`, replace the orders export line with:
```ts
export {
  loadPendingOrder, loadPendingOrders, orderLogRow, setApproval, writeOrder,
  type OrderRow, type PendingOrder,
} from "./orders.js";
```

- [ ] **Step 4: Write the list endpoint**

`apps/web/app/api/approvals/route.ts`:
```ts
// The approval queue. Reads straight from the audit log — an order awaiting an operator
// is an `orders` row with verdict `exceeds-authority` and approval `pending`, which is
// why approving something can never fail to be recorded.

import { getPool, loadPendingOrders } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const rt = await getRuntime();
  const pending = await loadPendingOrders(getPool(rt.config.databaseUrl));
  return Response.json({
    pending: pending.map((p) => ({
      id: p.id,
      command: p.command,
      issued_by: p.issuedBy,
      reasons: p.violations,
      issued_at: p.issuedAt,
    })),
  });
}
```

- [ ] **Step 5: Write the decide endpoint**

`apps/web/app/api/approvals/[id]/route.ts`:
```ts
// Approve or refuse one queued order.
//
// Approval re-plans and re-checks against the world as it is NOW (spec §4.3 amendment).
// The queue stores the Command — symbols — precisely so this is possible: approving means
// "yes, do this thing", not "yes, fly to these ninety-second-old coordinates".

import type { Order } from "@scdrone/commands";
import { executeOrder, getPool, loadPendingOrder, setApproval } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json" } });

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { decision?: string };
  const decision = body.decision;
  if (decision !== "approve" && decision !== "refuse") {
    return json({ error: "bad_decision", detail: "decision must be 'approve' or 'refuse'" }, 400);
  }

  const rt = await getRuntime();
  const pool = getPool(rt.config.databaseUrl);

  const pending = await loadPendingOrder(pool, id);
  if (!pending) return json({ error: "not_pending", detail: "already decided, or never queued" }, 404);

  if (decision === "refuse") {
    await setApproval(pool, id, "refused");
    return json({ id, decision: "refused" });
  }

  // Claim the entry before acting. Two operators clicking approve at once must produce
  // one dispatch, not two.
  const claimed = await setApproval(pool, id, "approved");
  if (!claimed) return json({ error: "already_decided" }, 409);

  const order: Order = {
    id: crypto.randomUUID(),
    command: pending.command,
    // The pilot is the issuer now: they took responsibility by approving it.
    issuedBy: { kind: "pilot" },
    issuedAt: Date.now(),
  };

  const result = await executeOrder(order, rt.config.envelope, await rt.world(), {
    pool,
    publisher: rt.publisher,
    units: await rt.units(),
    commandPrefix: rt.config.commandPrefix,
  });

  return json({
    id,
    decision: "approved",
    // The re-check may refuse it: the world moved while it waited.
    verdict: result.verdict.kind,
    dispatched: result.dispatched,
    ...(result.verdict.kind === "violate" ? { violations: result.verdict.violations } : {}),
    order_id: result.orderId,
  }, result.verdict.kind === "violate" ? 422 : 200);
}
```

- [ ] **Step 6: Verify end to end**

Produce a queued order by delegating to a unit under the battery reserve — or force one directly:
```bash
cd ~/Projects/scdrone
U1=$(docker compose exec -T postgres psql -U scdrone -d scdrone -t -A -c "SELECT id FROM units WHERE name='SITL-1'")
# With SITL battery drained below 20%, a goto returns exceeds-authority.
curl -s -X POST http://127.0.0.1:3210/api/command -H 'Content-Type: application/json' \
  -d "{\"command\":{\"verb\":\"goto\",\"units\":[\"$U1\"],\"at\":{\"lat\":-35.3625,\"lng\":149.1660}}}" | head -8
curl -s http://127.0.0.1:3210/api/approvals
```
Expected: a `pending` entry naming the battery reason.

Then approve it and watch the re-check run:
```bash
PID=$(curl -s http://127.0.0.1:3210/api/approvals | python3 -c "import json,sys; print(json.load(sys.stdin)['pending'][0]['id'])")
curl -s -X POST http://127.0.0.1:3210/api/approvals/$PID -H 'Content-Type: application/json' -d '{"decision":"approve"}'
curl -s -X POST http://127.0.0.1:3210/api/approvals/$PID -H 'Content-Type: application/json' -d '{"decision":"approve"}'
```
Expected: the first returns a verdict and dispatch result; the second returns `404 not_pending` — an entry is decided exactly once. **Report both.**

- [ ] **Step 7: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime apps/web
git commit -m "feat: approval queue — the audit log is the queue, and approval re-plans

Approving re-runs plan() and check() against current world, because an entry
that waited ninety seconds was computed against a world that has since moved."
```

---

## Task 14: Supervision UI

**Files:**
- Create: `apps/web/app/api/agents/route.ts`, `apps/web/src/ui/ApprovalPanel.tsx`, `apps/web/src/world/useAgents.ts`
- Modify: `apps/web/src/map/draw.ts`, `apps/web/src/map/UnitLayer.tsx`, `apps/web/app/page.tsx`
- Test: `apps/web/src/map/draw.test.ts`

Approve-by-exception only works if the operator can supervise by watching the map (§5.4). Two additions: a halo showing who owns each unit, and a panel showing what needs a decision.

- [ ] **Step 1: Write the failing colour test**

Append to `apps/web/src/map/draw.test.ts`:
```ts
import { agentColor, AGENT_COLORS } from "./draw";

describe("agentColor", () => {
  test("is stable for the same agent id", () => {
    expect(agentColor("agent-abc")).toBe(agentColor("agent-abc"));
  });

  test("different agents usually get different colours", () => {
    const seen = new Set(["a", "b", "c", "d", "e"].map((id) => agentColor(`agent-${id}`)));
    expect(seen.size).toBeGreaterThan(1);
  });

  test("always returns a defined palette colour", () => {
    for (let i = 0; i < 50; i++) {
      expect(AGENT_COLORS).toContain(agentColor(`agent-${i}`));
    }
  });

  test("does not collide with the unit-state ramp", () => {
    // Ownership and health must stay separable at a glance.
    const stateColors = ["#4E9B6E", "#8A8F94", "#C4442A", "#5C6066"];
    for (const c of AGENT_COLORS) expect(stateColors).not.toContain(c);
  });
});
```

- [ ] **Step 2: Run to verify it fails**, then add to `apps/web/src/map/draw.ts`:

```ts
/** Ownership halos. Deliberately disjoint from the unit-state ramp above: a unit's health
 *  and its owner are different questions and must stay separable at a glance. Ported in
 *  spirit from FLAI's swarmColors.ts. */
export const AGENT_COLORS = [
  "#5B8DEF", "#B06FD8", "#3FA9A0", "#D98032", "#C05A7A", "#7A9A3C",
] as const;

/** Stable id → colour. A hash rather than an allocation counter, so an agent keeps its
 *  colour across a commander restart. */
export function agentColor(agentId: string): string {
  let h = 0;
  for (let i = 0; i < agentId.length; i++) h = (h * 31 + agentId.charCodeAt(i)) >>> 0;
  return AGENT_COLORS[h % AGENT_COLORS.length]!;
}

/** The ownership halo: a ring outside the selection ring, in the owning agent's colour. */
export function drawOwnerHalo(ctx: CanvasRenderingContext2D, x: number, y: number, color: string): void {
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x, y, 18, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
}
```

Run: `cd apps/web && npx vitest run src/map/draw.test.ts` → previous tests plus 4.

- [ ] **Step 3: Draw the halo**

In `apps/web/src/map/UnitLayer.tsx`, add to `UnitLayerProps`:
```ts
  /** unit id → owning agent id, for ownership halos. */
  ownership: Readonly<Record<string, string>>;
  /** sysid → unit id, so the canvas can look ownership up. */
  idBySysid: Readonly<Record<number, string>>;
```

Add both to the destructured parameters and to the `propsRef` object and its assignment, exactly as `selected` is handled.

Update the import:
```ts
import { agentColor, drawGhost, drawMarquee, drawOrderLine, drawOwnerHalo, drawUnit, unitColor } from "./draw";
```

Read them in the frame:
```ts
      const { selected: sel, marquee: mq, ghosts: gh, onProject: emit,
              ownership: own, idBySysid: ids } = propsRef.current;
```

Then inside the unit loop, immediately before the `drawUnit` call:
```ts
        const ownerId = own[ids[sysid] ?? ""] ?? null;
        if (ownerId) drawOwnerHalo(ctx, p.x, p.y, agentColor(ownerId));
```

- [ ] **Step 4: Poll agents and approvals**

`apps/web/app/api/agents/route.ts`:
```ts
// Proxy to the commander, so the browser never needs its token.

import { fetchAgents } from "@/src/commander";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(await fetchAgents());
}
```

`apps/web/src/world/useAgents.ts`:
```ts
"use client";

// Agents and the approval queue, polled at 1 Hz.
//
// Chrome, not canvas: neither of these changes at telemetry rate, and both are read by
// React components rather than the render loop.

import { useEffect, useState } from "react";

export type AgentSummary = {
  id: string; units: string[]; objective: string; state: string; notes: string[];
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
        setPending(p.pending ?? []);
      } catch {
        // A commander that is down leaves the panels empty rather than throwing into
        // the render tree. The map keeps flying either way.
      }
    };
    void poll();
    const t = setInterval(() => void poll(), POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, []);

  return { agents, ownership, pending };
}

export async function decide(orderId: string, decision: "approve" | "refuse"): Promise<void> {
  await fetch(`/api/approvals/${orderId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision }),
  });
}
```

- [ ] **Step 5: Write the approval panel**

`apps/web/src/ui/ApprovalPanel.tsx`:
```tsx
"use client";

// Supervise by exception: the only chrome that demands attention, and only when something
// is actually waiting. It renders nothing at all when the queue is empty — a panel that is
// always present stops being read.

import { agentColor } from "../map/draw";
import type { PendingApproval } from "../world/useAgents";

export type ApprovalPanelProps = {
  pending: readonly PendingApproval[];
  onDecide: (orderId: string, decision: "approve" | "refuse") => void;
};

export function ApprovalPanel({ pending, onDecide }: ApprovalPanelProps) {
  if (pending.length === 0) return null;

  return (
    <div className="panel" style={{ top: 12, right: 12, width: 320 }}>
      <div
        className="label"
        style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", color: "var(--signal)" }}
      >
        Awaiting approval · {pending.length}
      </div>
      {pending.map((p) => (
        <div key={p.id} style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)" }}>
          <div style={{ fontFamily: "var(--mono)", fontSize: 12, display: "flex", alignItems: "center", gap: 6 }}>
            {p.issued_by.agentId ? (
              <span className="dot" style={{ background: agentColor(p.issued_by.agentId) }} />
            ) : null}
            <span>{p.command.verb}</span>
            <span style={{ color: "var(--dim)" }}>{p.command.units.length} unit(s)</span>
          </div>
          {p.reasons.map((r, i) => (
            <div key={i} style={{ fontFamily: "var(--mono)", fontSize: 10.5, color: "var(--muted)", marginTop: 4 }}>
              {r.message}
            </div>
          ))}
          <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
            <button className="btn" onClick={() => onDecide(p.id, "approve")}>Approve</button>
            <button className="btn" onClick={() => onDecide(p.id, "refuse")}>Refuse</button>
          </div>
        </div>
      ))}
    </div>
  );
}
```

- [ ] **Step 6: Assemble**

In `apps/web/app/page.tsx`:

Add the imports:
```tsx
import { ApprovalPanel } from "@/src/ui/ApprovalPanel";
import { decide, useAgents } from "@/src/world/useAgents";
```

Add inside the component, after the `useSelection` line:
```tsx
  const { ownership, pending } = useAgents();
```

Pass the two new props to `UnitLayer`, alongside `ghosts`:
```tsx
            ownership={ownership}
            idBySysid={idBySysid}
```

And render the panel, after `<Readout .../>`:
```tsx
      <ApprovalPanel pending={pending} onDecide={(id, d) => void decide(id, d)} />
```

- [ ] **Step 7: Verify**

```bash
npm test && npm run typecheck && npm run build
```
Expected: all pass, all exit 0. Report counts.

Then with the full stack up — docker, bridge, SITL, MAVProxy, vLLM, commander, web — take off, delegate an objective, and **take a screenshot showing the coloured ownership halo on the unit**. If a queued order can be produced (drain the battery below 20% and issue a `goto`), screenshot the approval panel too.

- [ ] **Step 8: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web
git commit -m "feat(web): ownership halos and the approval queue panel

Approve-by-exception only works if the operator can supervise by watching the
map rather than reading a log. The panel renders nothing when the queue is
empty — chrome that is always present stops being read."
```

---

## Task 15: SITL acceptance

**Files:**
- Create: `scripts/commander-smoke.mjs`
- Modify: `CLAUDE.md`

The five-stage smoke test proved Plan 2's chain. This proves Plan 5's: delegate an objective, and a real aircraft flies it without a human touching the controls.

- [ ] **Step 1: Write the acceptance script**

`scripts/commander-smoke.mjs`:
```js
// End-to-end acceptance for Plan 5.
//
// Requires the full stack: docker, bridge, web, commander, vLLM, and ArduPilot SITL
// reaching the bridge through a MAVProxy relay.
//
// Proves: delegate → wake → model turn → executeOrder → MQTT → MAVLink → the aircraft
// moves, plus preemption taking a unit back from a live agent.

const API = process.env.SCDRONE_API || "http://127.0.0.1:3210/api/command";
const COMMANDER = process.env.SCDRONE_COMMANDER_URL || "http://127.0.0.1:8710";
const TOKEN = process.env.SCDRONE_COMMANDER_TOKEN;

if (!TOKEN) {
  console.error("SCDRONE_COMMANDER_TOKEN is not set — source apps/web/.env.local first");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

const metres = (a, b) => {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng) * Math.cos(rad((a.lat + b.lat) / 2));
  return Math.hypot(dLat, dLng) * R;
};

const world = async () => (await fetch(API)).json();
const unitNamed = async (name) => (await world()).units.find((u) => u.name === name);

async function send(tool, args) {
  const r = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: { name: tool, args } }),
  });
  return { status: r.status, body: await r.json() };
}

/** Poll until `check` passes or the budget runs out. */
async function until(label, ms, check) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(2000);
  }
  throw new Error(`timeout waiting for ${label} after ${ms} ms`);
}

console.log("scdrone commander smoke test\n");

// 1 — the commander is up and sees the fleet
const health = await (await fetch(`${COMMANDER}/health`, { headers: auth })).json();
if (!health.ok || health.reporting < 1) {
  console.error("1. commander health\n  ✗ no unit reporting telemetry:", health);
  process.exit(1);
}
console.log(`1. commander health\n  ✓ ${health.reporting}/${health.units} units reporting\n`);

// 2 — an airborne unit to delegate
const u = await unitNamed("SITL-1");
if (!u) { console.error("SITL-1 not found"); process.exit(1); }
await send("takeoff", { units: [u.id], alt: 30 });
await until("takeoff", 90_000, async () => ((await unitNamed("SITL-1")).alt_rel_m ?? 0) > 25);
const start = (await unitNamed("SITL-1")).position;
console.log(`2. takeoff\n  ✓ airborne at ${start.lat.toFixed(6)}, ${start.lng.toFixed(6)}\n`);

// 3 — delegate, and let the agent decide
const created = await fetch(`${COMMANDER}/agents`, {
  method: "POST", headers: auth,
  body: JSON.stringify({ units: [u.id], objective: "Move to a position 80 metres north of where you are now and hold there." }),
});
const agent = await created.json();
if (created.status !== 201) { console.error("3. delegate\n  ✗", agent); process.exit(1); }
console.log(`3. delegate\n  ✓ agent ${agent.agent_id}\n`);

// 4 — the aircraft moves because the agent ordered it to
await until("the agent to move the aircraft", 120_000, async () => {
  const now = (await unitNamed("SITL-1")).position;
  return now && metres(start, now) > 40;
});
const moved = metres(start, (await unitNamed("SITL-1")).position);
console.log(`4. agent flies the objective\n  ✓ moved ${moved.toFixed(1)} m under agent control\n`);

// The order log must show it was the agent, not a human.
const agentOrders = await fetch(`${COMMANDER}/agents`, { headers: auth }).then((r) => r.json());
const mine = agentOrders.agents.find((a) => a.id === agent.agent_id);
console.log(`   agent state: ${mine?.state} · notes: ${(mine?.notes ?? []).join(" · ")}\n`);

// 5 — the pilot takes the unit back
await send("halt", { units: [u.id] });
await sleep(3000);
const after = await fetch(`${COMMANDER}/agents`, { headers: auth }).then((r) => r.json());
if (after.ownership[u.id]) {
  console.error("5. pilot preemption\n  ✗ agent still owns the unit:", after.ownership);
  process.exit(1);
}
console.log("5. pilot preemption\n  ✓ ownership released on the pilot's order\n");

// Land it before leaving.
await send("land", { units: [u.id] });
await until("landing", 120_000, async () => ((await unitNamed("SITL-1")).alt_rel_m ?? 99) < 1);
console.log("✓ PASS — delegate → wake → model → executeOrder → MAVLink → aircraft, and the pilot can take it back");
```

**Measured before writing this test — read it before setting the pass criteria.**

Given a position-relative objective, Qwen2.5-7B-AWQ re-issues the same order on every
arrival and never concludes it is finished. It does this **even when shown its own prior
identical order in the prompt**, and **even when told "issue exactly one move order in
total; after that you must issue no further orders."** Measured three times. The repeat
breaker in Task 10 is what stops it, at three orders rather than an unbounded run.

So this test must **not** assert that the agent reaches `satisfied`. That would be testing
the model's judgment, which is not what this plan builds. Assert instead what the
architecture actually guarantees:

- the agent issues a *correct* order — right verb, right bearing, right distance,
- the aircraft *moves* under agent control with no human input,
- the order log records it as agent-issued,
- the system *stops* it rather than letting it run to the geofence,
- and the pilot can take the unit back at any moment.

An agent that reaches `satisfied` is a nice outcome, not a pass criterion. Revisit if a
larger model changes the picture — the engine is a config change by design, and the swap
was verified live against ollama with zero code changes.

- [ ] **Step 2: Run it**

```bash
cd ~/Projects/scdrone
set -a; . ./apps/web/.env.local; set +a
node scripts/commander-smoke.mjs
```
Expected: five stages passing. **Report the full output**, especially how far the aircraft moved and the agent's notes.

If stage 4 times out, check `/tmp/scdrone-commander.log` first: a turn that produced `not_owned` or `bad_tool_call` is a prompt or schema problem, while no turn at all is a wake-guard or detector problem.

- [ ] **Step 3: Confirm Plan 2's smoke test still passes**

```bash
node scripts/sitl-smoke.mjs
```
Expected: all five stages. The executor refactor in Task 2 must not have changed pilot behaviour.

- [ ] **Step 4: Update CLAUDE.md**

Set the Plan 5 row in the status table to:
```
| 5 — commander runtime | ✅ delegation, event-driven wake, approval queue, ownership halos |
```
Update the test count, and add to the Architecture section after the `packages/` block:
```
  commander/  agent runtime — the only new process; owns no execution path of its own
```

Add a section after "Pure / impure split":
```markdown
### One executor, two callers

`executeOrder()` in `packages/runtime` is the only path from a command to an aircraft.
The web API route calls it for pilot gestures; the commander calls it for agent tool
calls. It is a function rather than a convention because a second caller would otherwise
re-implement `check → dispatch → log` in good faith, and the divergence would be
invisible — both paths would work, and they would slowly stop agreeing about what is safe.

**Agents may not bypass it, and neither may anything added later.**
```

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add scripts/commander-smoke.mjs CLAUDE.md
git commit -m "test(sitl): commander acceptance — an agent flies a real aircraft

Delegate an objective, the agent wakes, decides, and orders; the aircraft
moves; the pilot takes it back with a single order."
```

---

## Spec coverage

| Spec section | Covered by |
|---|---|
| §2.1 commander as a separate process | Tasks 6, 11 |
| §3.4 one executor, two callers (Plan 5 amendment) | Task 2 |
| §4.1 delegation, exclusive ownership | Tasks 3, 10 |
| §4.1 pilot preemption, per-unit (amendment) | Tasks 10, 12 |
| §4.2 event-driven wake | Tasks 9, 10, 11 |
| §4.2 cheap path in code (amendment) | Task 4 |
| §4.3 policy envelope | Plan 1 — reused unchanged via `executeOrder` |
| §4.3 approval queue, re-plan on approval (amendment) | Task 13 |
| §4.4 deconfliction | Plan 1 — pure, already landed |
| §4.5 durability and rehydration | Tasks 5, 10 |
| §4.6 model provider abstraction | Task 7 |
| §4.6 vLLM (amendment) | Tasks 1, 7 |
| §5.4 agent ownership is visible | Task 14 |
| §8 data model — `agents`, `orders` | Task 5 |
| §9 recorded-transcript agent tests | Tasks 7, 8 |
| §9 one scripted SITL end-to-end test | Task 15 |

---

## Done criteria

- [ ] `npm test` passes across all workspaces; report the count
- [ ] `npm run typecheck` and `npm run build` exit 0
- [ ] `packages/commands` still has zero runtime dependencies
- [ ] vLLM serves tool calls against the real `commandTools()` schema
- [ ] `executeOrder` is the only path to MQTT — `grep -rn "dispatch(" packages apps --include=*.ts | grep -v test` shows calls only from `execute.ts`
- [ ] Delegating an objective moves a real SITL aircraft with no human input
- [ ] A pilot order on an owned unit releases it and wakes the agent
- [ ] An agent that loses its last unit ends rather than lingering
- [ ] An `exceeds-authority` order appears in the queue; approving re-plans and re-checks
- [ ] An order decided twice returns a conflict, not a second dispatch
- [ ] Restarting the commander rehydrates active agents and their ownership
- [ ] Owned units render a coloured halo keyed to their agent
- [ ] `scripts/sitl-smoke.mjs` still passes all five stages
- [ ] `scripts/commander-smoke.mjs` passes all five stages

**Next:** zones and POIs (v2), which is what makes agent objectives semantically rich — §10's known tension. Until then objectives stay geometric.
