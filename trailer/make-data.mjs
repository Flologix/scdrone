// Bundles a recording for trailer.html: frame times, scene marks and the agent's MCP replies,
// as footage/data.js (a script, because the page is opened over file://).
//
//   node make-data.mjs [footage]
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const dir = process.argv[2] ?? "footage";
const FRAMES = readdirSync(`${dir}/frames`).filter((f) => f.endsWith(".jpg")).map((f) => Number(f.slice(0, -4))).sort((a, b) => a - b);
const MARKS = JSON.parse(readFileSync(`${dir}/marks.json`, "utf8"));
const MCP = JSON.parse(readFileSync(`${dir}/mcp.json`, "utf8"));
writeFileSync(`${dir}/data.js`, `window.FOOTAGE=${JSON.stringify({ FRAMES, MARKS, MCP })};\n`);
const gaps = FRAMES.slice(1).map((t, i) => t - FRAMES[i]);
console.log(`${FRAMES.length} frames over ${((FRAMES.at(-1) - FRAMES[0]) / 1000).toFixed(0)} s, longest gap ${Math.max(...gaps)} ms; marks: ${Object.keys(MARKS).join(" ")}`);
