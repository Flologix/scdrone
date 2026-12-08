"use client";

// Spoken orders: hold V, speak, let go.
//
//   microphone → Whisper (sttWorker, in this browser) → parseUtterance (a grammar) →
//   halt / land: sent at once · anything else: read back, sent on "confirm" or Enter
//
// Whatever is sent goes through the page's own send() — the same path, safety envelope
// and audit row as a mouse order, issued as the pilot. Typing an order into the voice bar
// takes the same route, which is also how it works with no microphone at all.

import { useCallback, useEffect, useRef, useState } from "react";
import { parseUtterance, voiceReply, type Command, type VoiceContext } from "@scdrone/commands";
import type { SttRequest, SttResponse } from "./sttWorker";

export type VoiceStatus = "idle" | "loading" | "listening" | "transcribing" | "error";
export type VoicePending = { command: Command; readback: string };
export type VoiceState = {
  status: VoiceStatus;
  /** The last thing heard (or typed), as text. */
  heard: string | null;
  /** An order read back and waiting for "confirm". */
  pending: VoicePending | null;
  /** What happened, or why not: sent, refused by the grammar, a microphone problem. */
  message: { text: string; tone: "ok" | "warn" | "crit" } | null;
};

/** The push-to-talk key. Held, not toggled: letting go is the end of the order. */
export const PTT_KEY = "v";

export function useVoice(opts: {
  context: () => VoiceContext;
  send: (command: Command) => Promise<{ verdict: string; detail?: string } | void>;
}) {
  const [state, setState] = useState<VoiceState>({ status: "idle", heard: null, pending: null, message: null });
  const pendingRef = useRef<VoicePending | null>(null);
  const worker = useRef<Worker | null>(null);
  const waiting = useRef(new Map<number, (r: SttResponse) => void>());
  const seq = useRef(0);
  const rec = useRef<{ recorder: MediaRecorder; chunks: Blob[]; stream: MediaStream } | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const set = (patch: Partial<VoiceState>) => setState((s) => ({ ...s, ...patch }));
  const setPending = (p: VoicePending | null) => { pendingRef.current = p; set({ pending: p }); };

  const stt = useCallback((audio?: Float32Array) => new Promise<SttResponse>((resolve) => {
    if (!worker.current) {
      worker.current = new Worker(new URL("./sttWorker.ts", import.meta.url), { type: "module" });
      worker.current.onmessage = (e: MessageEvent<SttResponse>) => {
        waiting.current.get(e.data.id)?.(e.data);
        waiting.current.delete(e.data.id);
      };
    }
    const id = ++seq.current;
    waiting.current.set(id, resolve);
    worker.current.postMessage({ id, audio } satisfies SttRequest, audio ? [audio.buffer] : []);
  }), []);

  // Load the model a moment after the map, so the first order is not kept waiting.
  useEffect(() => {
    const t = setTimeout(() => {
      set({ status: "loading" });
      void stt().then((r) => set({ status: r.error ? "error" : "idle", ...(r.error ? { message: { text: `speech recognition failed to load: ${r.error}`, tone: "crit" } } : {}) }));
    }, 2_000);
    return () => { clearTimeout(t); worker.current?.terminate(); worker.current = null; };
  }, [stt]);

  const dispatch = useCallback(async (command: Command, readback: string) => {
    setPending(null);
    const r = await optsRef.current.send(command);
    const refused = r && r.verdict !== "pass";
    set({ message: { text: refused ? `${readback} — ${r.verdict}${r.detail ? `: ${r.detail}` : ""}` : `sent · ${readback}`, tone: refused ? "crit" : "ok" } });
  }, []);

  const confirm = useCallback(() => { const p = pendingRef.current; if (p) void dispatch(p.command, p.readback); }, [dispatch]);
  const cancel = useCallback(() => {
    if (!pendingRef.current) return false;
    setPending(null);
    set({ message: { text: "cancelled", tone: "warn" } });
    return true;
  }, []);

  /** An utterance, spoken or typed. */
  const handle = useCallback((text: string) => {
    const heard = text.trim();
    set({ heard: heard || null });
    if (!heard) { set({ message: { text: "nothing heard", tone: "warn" } }); return; }
    if (pendingRef.current) {
      const reply = voiceReply(heard);
      if (reply === "confirm") return confirm();
      if (reply === "cancel") { cancel(); return; }
    }
    const r = parseUtterance(heard, optsRef.current.context());
    if (!r.ok) { set({ message: { text: r.reason, tone: "warn" } }); return; }
    if (r.immediate) { void dispatch(r.command, r.readback); return; }
    setPending({ command: r.command, readback: r.readback });
    set({ message: { text: "say \"confirm\" or press Enter — \"cancel\" or Esc to drop it", tone: "warn" } });
  }, [confirm, cancel, dispatch]);

  const start = useCallback(async () => {
    if (rec.current) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.current = { recorder, chunks, stream };
      recorder.start();
      set({ status: "listening", message: null });
    } catch (err) {
      set({ status: "error", message: { text: `no microphone: ${err instanceof Error ? err.message : String(err)}`, tone: "crit" } });
    }
  }, []);

  const stop = useCallback(async () => {
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    const done = new Promise<void>((resolve) => { r.recorder.onstop = () => resolve(); });
    r.recorder.stop();
    await done;
    r.stream.getTracks().forEach((t) => t.stop());
    set({ status: "transcribing" });
    try {
      const audio = await to16kMono(new Blob(r.chunks, { type: r.recorder.mimeType }));
      if (audio.length < 16000 * 0.25) { set({ status: "idle", message: { text: "too short — hold V while you speak", tone: "warn" } }); return; }
      const res = await stt(audio);
      set({ status: res.error ? "error" : "idle" });
      if (res.error) set({ message: { text: `speech recognition: ${res.error}`, tone: "crit" } });
      else handle(res.text ?? "");
    } catch (err) {
      set({ status: "idle", message: { text: `could not read the recording: ${err instanceof Error ? err.message : String(err)}`, tone: "crit" } });
    }
  }, [stt, handle]);

  // Push-to-talk, and Enter to confirm, from anywhere but a text field.
  useEffect(() => {
    const typing = (e: KeyboardEvent) => /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement)?.tagName ?? "");
    const down = (e: KeyboardEvent) => {
      if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() === PTT_KEY && !e.repeat) { e.preventDefault(); void start(); }
      if (e.key === "Enter" && pendingRef.current) { e.preventDefault(); confirm(); }
    };
    const up = (e: KeyboardEvent) => { if (e.key.toLowerCase() === PTT_KEY) void stop(); };
    // Letting go of the key while the window is in the background must still end it.
    const blur = () => void stop();
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", blur); };
  }, [start, stop, confirm]);

  return { ...state, handle, confirm, cancel, start, stop };
}

/** Any recording → 16 kHz mono Float32, what Whisper takes. */
async function to16kMono(blob: Blob): Promise<Float32Array> {
  const ctx = new AudioContext();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const frames = Math.ceil(decoded.duration * 16000);
    const off = new OfflineAudioContext(1, Math.max(frames, 1), 16000);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start();
    return (await off.startRendering()).getChannelData(0);
  } finally {
    void ctx.close();
  }
}
