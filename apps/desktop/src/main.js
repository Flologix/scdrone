// The desktop app: local.js as a child process, and a window onto it.
//
// Electron adds three things and nothing else: a window onto the web app, a home for the
// data (the OS's per-user app data folder), and a Node to run the flight stack on — its
// own binary with ELECTRON_RUN_AS_NODE, so the installed app needs no Node.
//
// Runs from either layout: the packaged app (stage.mjs puts this file at desktop/main.js
// beside web/, bridge/ and db/), or this repository (`npm run electron -w @scdrone/desktop`).

import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const stagedRoot = path.resolve(here, "..");
// Installed, the web server sits in resources/web (electron-builder.yml says why); staged
// but unpacked, inside the app folder; neither, and this is the repository.
const webRoot = [path.join(process.resourcesPath ?? "", "web"), path.join(stagedRoot, "web")]
  .find((d) => existsSync(path.join(d, "apps/web/server.js")));
const URL_ = "http://127.0.0.1:3210";

// One instance: a second launch would find every port taken. It focuses the first and
// leaves without starting anything.
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();

/** @type {import("node:child_process").ChildProcess | null} */
let stack = null;
/** @type {BrowserWindow | null} */
let win = null;

const SPLASH = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0c0d;color:#9aa3a8;
font:13px ui-monospace,Menlo,monospace;letter-spacing:.12em">STARTING SCDRONE…</body></html>`)}`;

app.on("second-instance", () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

function fail(err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[desktop] ${msg}`);
  void app.whenReady().then(() => { dialog.showErrorBox("scdrone could not start", msg); app.exit(1); });
}

// The flight stack — broker, link service, bridge, web server — runs as its own process
// (local.js on Electron's Node), started at once rather than after the window. It must not
// share an event loop with the UI: a window that stalls would otherwise stall the GCS
// heartbeat, and a real aircraft with FS_GCS_ENABLE set fails safe when that stops.
// Measured: with the stack in this process, a hung window creation left 23 MQTT
// connections unaccepted and the web app returning 500.
const starting = primary ? new Promise((resolve, reject) => {
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    SCDRONE_CHILD_ELECTRON: "1",
    SCDRONE_DATA_DIR: process.env.SCDRONE_DATA_DIR ?? app.getPath("userData"),
    SCDRONE_WATCH_STDIN: "1",
    ...(webRoot ? { SCDRONE_APP_ROOT: stagedRoot, SCDRONE_WEB_ROOT: webRoot } : {}),
  };
  stack = spawn(process.execPath, [path.join(here, "local.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let tail = "";
  let up = false;
  const onOut = (buf) => {
    const text = buf.toString();
    process.stdout.write(text);
    tail = (tail + text).slice(-2000);
    if (!up && text.includes("scdrone is up")) { up = true; resolve(URL_); }
  };
  stack.stdout.on("data", onOut);
  stack.stderr.on("data", onOut);
  stack.on("exit", (code) => {
    stack = null;
    if (quitting) return;
    // Its last words say why: a port in use, a broken install.
    const why = (tail.match(/\[local\] (.+)/g) ?? []).pop()?.replace("[local] ", "") ?? `exited with code ${code}`;
    const err = new Error(up ? `the flight stack stopped: ${why}` : why);
    if (up) fail(err);
    else reject(err);
  });
}) : new Promise(() => {});
starting.catch(fail);

app.whenReady().then(async () => {
  if (!primary) return;
  // The microphone, for spoken orders (hold V) — and nothing else, for nothing but this
  // app's own page. Electron's default is to grant every permission request.
  const ours = (url) => typeof url === "string" && url.startsWith(URL_);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) =>
    cb(permission === "media" && ours(details.requestingUrl) && (details.mediaTypes ?? ["audio"]).every((t) => t === "audio")));
  session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => permission === "media" && ours(origin));
  // Beside this file when packaged (stage.mjs puts it there), else the repo's assets/.
  const icon = [path.join(here, "icon.png"), path.join(here, "../assets/icon.png")].find((f) => existsSync(f));
  win = new BrowserWindow({
    width: 1440, height: 900, backgroundColor: "#0b0c0d", title: "scdrone",
    ...(icon ? { icon } : {}),
    webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(here, "preload.cjs") },
  });
  win.removeMenu();
  // Links out of the app (docs, a vendor's radio page) open in the real browser.
  win.webContents.setWindowOpenHandler(({ url }) => { void shell.openExternal(url); return { action: "deny" }; });
  void win.loadURL(SPLASH);
  await win.loadURL(await starting);
}).catch(fail);

// The menu's Exit (preload.cjs). The page has already asked the operator to confirm; this
// runs the same shutdown as closing the window.
ipcMain.handle("scdrone:quit", () => { app.quit(); });

// Stop the flight stack with the window. Closing its stdin is the signal that works on
// every platform; it stops the bridge and web server and exits.
let quitting = false;
app.on("before-quit", (e) => {
  if (quitting || !stack) return;
  e.preventDefault();
  quitting = true;
  const s = stack;
  const done = () => app.quit();
  s.once("exit", done);
  s.stdin?.end();
  // A stack that will not stop does not get to keep the app open.
  setTimeout(() => { s.kill("SIGKILL"); done(); }, 5_000).unref();
});
app.on("window-all-closed", () => app.quit());
