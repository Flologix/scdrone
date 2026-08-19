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
