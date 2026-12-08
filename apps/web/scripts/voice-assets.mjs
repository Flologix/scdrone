#!/usr/bin/env node
// Put speech-to-text's files where the app serves them, so voice works offline.
//
//   public/voice/ort/      the ONNX runtime's WASM, from @huggingface/transformers
//   public/voice/models/   whisper-tiny.en, 8-bit (~40 MB), downloaded once
//
// Left alone, transformers.js fetches both from the internet (jsDelivr, Hugging Face) on
// first use — which is no use in a field with no signal. Run before `next build`; the
// model download is skipped when it is already here.
//
// tiny.en over base.en: measured on synthesised orders, the same transcripts at ~0.7 s
// against ~1.3 s, and half the download. "Halt" should not wait for a bigger model.

import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const OUT = path.join(WEB, "public/voice");
const MODEL = "onnx-community/whisper-tiny.en";
const FILES = [
  "config.json", "generation_config.json", "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json",
  "onnx/encoder_model_quantized.onnx", "onnx/decoder_model_merged_quantized.onnx",
];

const dist = path.join(path.dirname(createRequire(import.meta.url).resolve("@huggingface/transformers")), "..", "dist");
mkdirSync(path.join(OUT, "ort"), { recursive: true });
for (const f of ["ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"]) {
  copyFileSync(path.join(dist, f), path.join(OUT, "ort", f));
}

for (const f of FILES) {
  const dest = path.join(OUT, "models", MODEL, f);
  if (existsSync(dest) && statSync(dest).size > 0) continue;
  mkdirSync(path.dirname(dest), { recursive: true });
  const url = `https://huggingface.co/${MODEL}/resolve/main/${f}`;
  const r = await fetch(url);
  if (!r.ok) {
    // No network at build time: voice falls back to downloading on first use.
    console.warn(`[voice-assets] could not fetch ${f} (${r.status}) — voice will download it on first use`);
    break;
  }
  writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
  console.log(`[voice-assets] ${f}`);
}
console.log("[voice-assets] ready");
