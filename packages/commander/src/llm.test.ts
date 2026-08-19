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
