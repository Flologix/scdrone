import { afterEach, expect, test } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { existsSync } from "node:fs";
import { defaultDataDir, start } from "./local.js";

let servers = [];
afterEach(() => { for (const s of servers) s.close(); servers = []; delete process.env.SCDRONE_DATA_DIR; });

test("refuses to start beside something already on its ports, and says what to do", async () => {
  const squatter = net.createServer();
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  servers.push(squatter);
  const taken = squatter.address().port;
  const dataDir = path.join(os.tmpdir(), `scdrone-refused-${process.pid}`);
  const ports = { web: await freePort(), mqtt: taken, mqttWs: await freePort() };
  await expect(start({ dataDir, ports, log: () => {} }))
    .rejects.toThrow(new RegExp(`port ${taken} \\(MQTT\\) is already in use — is the Docker stack running`));  expect(existsSync(dataDir)).toBe(false);
});

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test("data directory: the override wins, else the platform's convention", () => {
  process.env.SCDRONE_DATA_DIR = "/srv/scdrone";
  expect(defaultDataDir()).toBe("/srv/scdrone");
  delete process.env.SCDRONE_DATA_DIR;
  expect(defaultDataDir()).toMatch(/scdrone$/);
});
