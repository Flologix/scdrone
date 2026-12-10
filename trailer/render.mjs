#!/usr/bin/env node
// Renders a trailer page (an HTML file exposing window.render(t) and
// window.DUR) to video, one frame at a time, so the result is exact and
// identical on every run regardless of how fast the machine is.
//
//   node render.mjs <page.html> <width> <height> <out.mp4> [fps]
//   node render.mjs <page.html> <width> <height> --stills <t1,t2,...> <dir>
//
// The page is opened as file://<page>?w=<width>&h=<height>&render=1.
// Needs Chrome or Chromium (set CHROME_PATH if it isn't found) and ffmpeg.
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const [pagePath, w, h, mode, a5, a6] = process.argv.slice(2);
if (!pagePath || !w || !h || !mode) {
  console.error('usage: render.mjs <page.html> <w> <h> <out.mp4> [fps]\n       render.mjs <page.html> <w> <h> --stills <t1,t2,...> <dir>');
  process.exit(2);
}
const W = +w, H = +h;
if (W % 2 || H % 2) {
  // libx264 with yuv420p refuses odd dimensions.
  console.error('width and height must be even');
  process.exit(2);
}

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const executablePath = CANDIDATES.find((p) => existsSync(p));
if (!executablePath) {
  console.error('No Chrome/Chromium found. Set CHROME_PATH to its executable.');
  process.exit(1);
}

const browser = await puppeteer.launch({
  executablePath,
  args: ['--no-sandbox', '--hide-scrollbars', '--font-render-hinting=none', '--allow-file-access-from-files'],
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
const url = pathToFileURL(path.resolve(pagePath)).href + `?w=${W}&h=${H}&render=1`;
await page.goto(url, { waitUntil: 'load' });
// Fonts load asynchronously; a frame captured before they arrive is drawn in
// the fallback font and every later frame shifts.
await page.evaluate(() => document.fonts.ready);
if (errors.length) {
  console.error('The page threw while loading:\n' + errors.join('\n'));
  await browser.close();
  process.exit(1);
}
const hasRender = await page.evaluate(() => typeof window.render === 'function' && typeof window.DUR === 'number');
if (!hasRender) {
  console.error('The page must define window.render(t) and window.DUR (seconds).');
  await browser.close();
  process.exit(1);
}

if (mode === '--stills') {
  const dir = a6 || '.';
  mkdirSync(dir, { recursive: true });
  for (const t of a5.split(',').map(Number)) {
    await page.evaluate((t) => window.render(t), t);
    const file = `${dir}/still-${W}x${H}-${t}.png`;
    await page.screenshot({ path: file });
    console.log(file);
  }
} else {
  const fps = +(a5 || 30);
  const dur = await page.evaluate(() => window.DUR);
  mkdirSync(path.dirname(path.resolve(mode)), { recursive: true });
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mode],
    { stdio: ['pipe', 'inherit', 'inherit'] });
  ff.on('error', (e) => { console.error('ffmpeg failed to start (is it installed?):', e.message); process.exit(1); });
  const n = Math.round(dur * fps);
  for (let i = 0; i < n; i++) {
    await page.evaluate((t) => window.render(t), i / fps);
    const buf = await page.screenshot({ type: 'jpeg', quality: 95 });
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    if (i % (fps * 3) === 0) process.stderr.write(`frame ${i}/${n}\n`);
  }
  ff.stdin.end();
  const code = await new Promise((r) => ff.on('close', r));
  if (code !== 0) { console.error(`ffmpeg exited with ${code}`); process.exit(1); }
  if (errors.length) console.error('Warnings from the page during render:\n' + errors.join('\n'));
  console.log(`${mode}  ${W}x${H}  ${dur}s @ ${fps} fps`);
}
await browser.close();
