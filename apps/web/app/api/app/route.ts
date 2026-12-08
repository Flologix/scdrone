// What the in-app menu shows about this installation: its version, and how an agent
// connects. Never the token itself — only whether one is required.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({
    version: process.env.SCDRONE_APP_VERSION ?? null,
    mcp: { path: "/api/mcp", token_required: Boolean(process.env.SCDRONE_MCP_TOKEN?.trim()) },
  });
}
