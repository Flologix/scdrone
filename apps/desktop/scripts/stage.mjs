#!/usr/bin/env node
// Assemble the desktop app's files in apps/desktop/build/app, for electron-builder.
//
//   node apps/desktop/scripts/stage.mjs [--skip-build]
//
// What ships, and nothing else:
//
//   web/       Next's standalone server (SCDRONE_STANDALONE=1 build) + its static files
//   bridge/    packages/bridge, unchanged
//   link/      packages/link, without its tests
//   desktop/   local.js and main.js
//   db/        init.sql — a new install's schema
//   node_modules/  production dependencies of the above, installed fresh here
//
// The workspace's node_modules (TypeScript, vitest, Next's build toolchain) stays behind.

import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const OUT = path.join(ROOT, "apps/desktop/build/app");
const sh = (cmd, cwd = ROOT, env = {}) => execSync(cmd, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
const copy = (from, to, filter) => cpSync(path.join(ROOT, from), path.join(OUT, to), { recursive: true, filter, dereference: true });

// The build must not see this machine's env files: Next inlines every NEXT_PUBLIC_* value
// into the browser bundle, so a developer's MQTT URL would ship in every installer. They
// are set aside for the build and always put back — including after a crashed run.
const WEB = path.join(ROOT, "apps/web");
const ASIDE = ".staging-aside";
const envFiles = () => readdirSync(WEB).filter((f) => /^\.env/.test(f) && !f.endsWith(ASIDE) && f !== ".env.example");
const restore = () => {
  for (const f of readdirSync(WEB).filter((x) => x.endsWith(ASIDE))) renameSync(path.join(WEB, f), path.join(WEB, f.slice(0, -ASIDE.length)));
};
restore();
if (!process.argv.includes("--skip-build")) {
  const moved = envFiles();
  for (const f of moved) renameSync(path.join(WEB, f), path.join(WEB, f + ASIDE));
  try {
    sh("npm run build -w @scdrone/web", ROOT, { SCDRONE_STANDALONE: "1" });
  } finally {
    restore();
  }
}
const standalone = path.join(ROOT, "apps/web/.next/standalone");
if (!existsSync(path.join(standalone, "apps/web/server.js"))) {
  throw new Error("no standalone server — build with SCDRONE_STANDALONE=1 (drop --skip-build)");
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

copy("apps/web/.next/standalone", "web");
// The standalone server does not include the browser bundle; Next expects it copied in.
copy("apps/web/.next/static", "web/apps/web/.next/static");
if (existsSync(path.join(ROOT, "apps/web/public"))) copy("apps/web/public", "web/apps/web/public");

copy("packages/bridge/package.json", "bridge/package.json");
copy("packages/bridge/src", "bridge/src");
copy("packages/link", "link", (src) => !/node_modules|\.test\.js$|vitest\.config/.test(src));
for (const f of ["local.js", "main.js", "preload.cjs"]) copy(`apps/desktop/src/${f}`, `desktop/${f}`);
copy("db/init.sql", "db/init.sql");
// The window icon: Linux takes it from BrowserWindow, not from the packaged app.
copy("apps/desktop/assets/icon.png", "desktop/icon.png");
for (const f of ["banner-compact.txt", "banner-compact.ans"]) copy(`docs/art/${f}`, `desktop/${f}`);

const desktop = JSON.parse(readFileSync(path.join(ROOT, "apps/desktop/package.json"), "utf8"));
const link = JSON.parse(readFileSync(path.join(ROOT, "packages/link/package.json"), "utf8"));
const bridge = JSON.parse(readFileSync(path.join(ROOT, "packages/bridge/package.json"), "utf8"));
writeFileSync(path.join(OUT, "package.json"), JSON.stringify({
  name: "scdrone",
  productName: "scdrone",
  version: desktop.version,
  description: "RTS-style ground control for fleets of ArduPilot aircraft",
  license: "Apache-2.0",
  author: "Flologix",
  homepage: "https://github.com/Flologix/scdrone",
  type: "module",
  main: "desktop/main.js",
  desktopName: "scdrone.desktop",
  dependencies: {
    "@scdrone/link": "file:./link",
    aedes: desktop.dependencies.aedes,
    ws: desktop.dependencies.ws,
    ...link.dependencies,
    ...bridge.dependencies,
  },
}, null, 2));

// --install-links copies the file: dependency instead of symlinking it; a symlink would
// point back into this build directory from inside the installed app.
sh("npm install --omit=dev --install-links --no-audit --no-fund --no-package-lock", OUT);
console.log(`\nstaged → ${path.relative(ROOT, OUT)}`);
