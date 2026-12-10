// /api/mcp — the Model Context Protocol endpoint (Streamable HTTP).
//
//   claude mcp add --transport http scdrone http://127.0.0.1:3210/api/mcp
//
// Sessions live on globalThis for the same reason the runtime does: a dev HMR reload
// hands this route a fresh module, and a module-level map would forget every session.
//
// `?agent=<name>` overrides the name orders are attributed to; otherwise it is the
// client's own name from the MCP handshake. If SCDRONE_MCP_TOKEN is set, every request
// must carry it as a bearer token — set it whenever this port is reachable from anywhere
// but localhost, because this endpoint flies aircraft.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "@/src/mcp";
import { sessionClosed } from "@/src/agents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KEY = Symbol.for("scdrone.mcp.sessions");
type Sessions = Map<string, WebStandardStreamableHTTPServerTransport>;
const holder = globalThis as unknown as { [KEY]?: Sessions };
const sessions: Sessions = (holder[KEY] ??= new Map());

function unauthorized(req: Request): Response | null {
  const token = process.env.SCDRONE_MCP_TOKEN;
  if (!token) return null;
  return req.headers.get("authorization") === `Bearer ${token}`
    ? null
    : Response.json({ error: "unauthorized" }, { status: 401 });
}

async function handle(req: Request): Promise<Response> {
  const denied = unauthorized(req);
  if (denied) return denied;

  const sessionId = req.headers.get("mcp-session-id");
  const existing = sessionId ? sessions.get(sessionId) : undefined;
  if (existing) return existing.handleRequest(req);
  if (sessionId) {
    // A session from before a server restart. The client re-initialises on a 404.
    return Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "session not found" }, id: null }, { status: 404 });
  }

  const agent = new URL(req.url).searchParams.get("agent");
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    // Tool calls can wait up to two minutes for an order; a JSON reply is simpler for
    // every client than an SSE stream that carries one message.
    enableJsonResponse: true,
    onsessioninitialized: (id) => { sessions.set(id, transport); },
  });
  transport.onclose = () => {
    if (transport.sessionId) { sessions.delete(transport.sessionId); sessionClosed(transport.sessionId); }
  };
  await createMcpServer(agent, () => transport.sessionId).connect(transport);
  return transport.handleRequest(req);
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
