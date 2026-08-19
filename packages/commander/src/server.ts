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
