// Speech-to-text, off the main thread: Whisper (tiny.en, 8-bit) on the ONNX WASM runtime.
// Runs where the map runs — the desktop window or a browser — with no server and no
// network: model and runtime are served by the app itself (scripts/voice-assets.mjs).
// If they are missing (a dev build that skipped the script), transformers.js falls back
// to downloading them once.

import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";

env.allowLocalModels = true;
env.localModelPath = "/voice/models/";
env.allowRemoteModels = true;
const wasm = env.backends.onnx.wasm!;
wasm.wasmPaths = "/voice/ort/";
// Threads need cross-origin isolation the app does not set; one thread is fast enough for
// a few seconds of speech.
wasm.numThreads = 1;

export type SttRequest = { id: number; audio?: Float32Array };
export type SttResponse = { id: number; text?: string; error?: string; ms?: number };

// pipeline()'s overloads are a union too large for tsc (TS2590); this is the one used.
const asrPipeline = pipeline as unknown as (task: "automatic-speech-recognition", model: string, opts: { dtype: string; device: string }) => Promise<AutomaticSpeechRecognitionPipeline>;
let asr: Promise<AutomaticSpeechRecognitionPipeline> | null = null;
const load = () => (asr ??= asrPipeline("automatic-speech-recognition", "onnx-community/whisper-tiny.en", { dtype: "q8", device: "wasm" }));

self.onmessage = async (e: MessageEvent<SttRequest>) => {
  const { id, audio } = e.data;
  const t0 = performance.now();
  try {
    const run = await load();
    // No audio: a warm-up, so the first real order is not kept waiting on the model.
    if (!audio) return postMessage({ id, text: "", ms: performance.now() - t0 } satisfies SttResponse);
    const out = await run(audio);
    const text = (Array.isArray(out) ? out[0]?.text : out.text) ?? "";
    postMessage({ id, text: text.trim(), ms: performance.now() - t0 } satisfies SttResponse);
  } catch (err) {
    asr = null;
    postMessage({ id, error: err instanceof Error ? err.message : String(err) } satisfies SttResponse);
  }
};
