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
