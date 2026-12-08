"use client";

// Spoken orders: hold V, speak, let go — and it is sent.
//
//   microphone → Whisper (sttWorker, in this browser) → parseUtterance (a grammar) → sent
//
// Release-to-send is the default: hold to talk, let go to transmit, as on a radio. The
// first version held every order but halt and land for a "confirm", and in use that read
// as the app hanging. Confirmation is now an operator setting (Esc → Controls). Either
// way the safety envelope checks every spoken order, and halt and land never wait.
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

/** Whether spoken orders wait for "confirm". A per-operator preference, so browser storage. */
const CONFIRM_KEY = "scdrone.voice.confirm";
export function voiceConfirms(): boolean {
  try { return localStorage.getItem(CONFIRM_KEY) === "1"; } catch { return false; }
}
export function setVoiceConfirms(on: boolean): void {
  try { localStorage.setItem(CONFIRM_KEY, on ? "1" : "0"); } catch { /* private window: stays off */ }
}

/** Longer than any phrase takes; past this the worker is gone, and silence would read as a hang. */
const STT_TIMEOUT_MS = 30_000;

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
      // A worker that dies (out of memory, a failed load) answers nobody. Fail everything
      // waiting on it, and start a fresh one next time.
      worker.current.onerror = (e) => {
        for (const [id, done] of waiting.current) done({ id, error: e.message || "speech recognition stopped" });
        waiting.current.clear();
        worker.current?.terminate();
        worker.current = null;
      };
    }
    const id = ++seq.current;
    const timer = setTimeout(() => {
      if (!waiting.current.delete(id)) return;
      resolve({ id, error: `no answer in ${STT_TIMEOUT_MS / 1000} s` });
    }, STT_TIMEOUT_MS);
    waiting.current.set(id, (r) => { clearTimeout(timer); resolve(r); });
    // Warm-up (no audio) may take as long as the model download; it gets no timeout.
    if (!audio) clearTimeout(timer);
    worker.current.postMessage({ id, audio } satisfies SttRequest, audio ? [audio.buffer] : []);
  }), []);

  // Load the model a moment after the map, so the first order is not kept waiting.
  useEffect(() => {
    const t = setTimeout(() => {
      set({ status: "loading" });
      void stt().then((r) => set({ status: r.error ? "error" : "idle", ...(r.error ? { message: { text: `speech recognition failed to load: ${r.error}`, tone: "crit" } } : {}) }));
    }, 2_000);
    return () => {
      clearTimeout(t); worker.current?.terminate(); worker.current = null;
      void mic.current?.then((m) => m.getTracks().forEach((tr) => tr.stop()), () => {});
    };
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
    if (r.immediate || !voiceConfirms()) { void dispatch(r.command, r.readback); return; }
    setPending({ command: r.command, readback: r.readback });
    set({ message: { text: "say \"confirm\" or press Enter — \"cancel\" or Esc to drop it", tone: "warn" } });
  }, [confirm, cancel, dispatch]);

  // The microphone stays open after the first press. Opening it per press clipped the
  // first word, and on a busy machine took seconds — long enough that the key came up
  // before recording began, and the recording then never stopped (measured: stuck on
  // LISTENING for 40 s). The cost: the system's microphone indicator stays on.
  const mic = useRef<Promise<MediaStream> | null>(null);
  /** Is V held right now? A release while the microphone is still opening must count. */
  const held = useRef(false);
  const opening = useRef<Promise<void> | null>(null);
  const stopRef = useRef<() => Promise<void>>(async () => {});

  const start = useCallback(async () => {
    held.current = true;
    if (rec.current || opening.current) return;
    opening.current = (async () => {
      try {
        mic.current ??= navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
        const stream = await mic.current;
        if (!held.current) return; // let go before the microphone was ready
        const recorder = new MediaRecorder(stream);
        const chunks: Blob[] = [];
        recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        rec.current = { recorder, chunks, stream };
        recorder.start();
        set({ status: "listening", message: null });
      } catch (err) {
        mic.current = null; // a refused or missing microphone is asked for again next time
        set({ status: "error", message: { text: `no microphone: ${err instanceof Error ? err.message : String(err)}`, tone: "crit" } });
      }
    })();
    await opening.current;
    opening.current = null;
    // The key came up while the microphone was opening: finish now.
    if (!held.current && rec.current) void stopRef.current();
    else if (!held.current) set({ status: "idle", message: { text: "too short — hold V until it says LISTENING, then speak", tone: "warn" } });
  }, []);

  const stop = useCallback(async () => {
    held.current = false;
    if (opening.current) return; // start() finishes the job once the microphone is open
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    const done = new Promise<void>((resolve) => { r.recorder.onstop = () => resolve(); });
    r.recorder.stop();
    await done;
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
  stopRef.current = stop;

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
