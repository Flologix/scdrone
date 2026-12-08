"use client";

// The voice bar: what was heard, what it will do, and whether it went. Sits above the
// flight bar, where the operator's eyes already go after giving an order. Doubles as a
// command line — type an order and press Enter.

import { useState } from "react";
import type { useVoice } from "@/src/voice/useVoice";

type Voice = ReturnType<typeof useVoice>;

const STATUS: Record<Voice["status"], { text: string; color: string }> = {
  idle: { text: "HOLD V TO TALK", color: "var(--dim)" },
  loading: { text: "LOADING SPEECH…", color: "var(--dim)" },
  listening: { text: "LISTENING", color: "var(--crit)" },
  transcribing: { text: "HEARING…", color: "var(--warn)" },
  error: { text: "VOICE UNAVAILABLE", color: "var(--crit)" },
};

export function VoiceBar({ voice }: { voice: Voice }) {
  const [typed, setTyped] = useState("");
  // Waiting for "confirm" is a state of its own — the chip says so, not just a line below.
  const st = voice.pending && voice.status === "idle" ? { text: "SAY CONFIRM", color: "var(--signal)" } : STATUS[voice.status];
  const tone = voice.message?.tone === "ok" ? "var(--ok)" : voice.message?.tone === "crit" ? "var(--crit)" : "var(--warn)";
  return (
    <div className="panel" style={{
      bottom: 64, left: "50%", transform: "translateX(-50%)", width: "min(620px, calc(100vw - 520px))",
      minWidth: 360, padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6,
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button className="btn" title="Hold to talk (or hold V)" aria-label="Hold to talk"
          onPointerDown={() => void voice.start()} onPointerUp={() => void voice.stop()} onPointerLeave={() => void voice.stop()}
          style={{ padding: "4px 9px", borderColor: voice.status === "listening" ? "var(--crit)" : undefined }}>
          <span className="dot" style={{ display: "inline-block", background: st.color, marginRight: 6, verticalAlign: "middle" }} />
          <span style={{ fontSize: 10, letterSpacing: ".1em", color: st.color }}>{st.text}</span>
        </button>
        <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Type an order"
          placeholder={voice.heard ? `“${voice.heard}”` : "or type an order — “group one move north 200”"}
          onKeyDown={(e) => {
            if (e.key === "Enter" && typed.trim()) { voice.handle(typed); setTyped(""); }
            if (e.key === "Escape") (e.target as HTMLInputElement).blur();
          }}
          style={{
            flex: 1, background: "transparent", border: 0, borderBottom: "1px solid var(--line)", color: "var(--paper)",
            fontFamily: "var(--mono)", fontSize: 12, padding: "4px 2px", outline: "none",
          }} />
      </div>
      {voice.pending ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: "var(--mono)", fontSize: 12 }}>
          <span style={{ color: "var(--signal)", flex: 1 }}>{voice.pending.readback}</span>
          <button className="btn" onClick={voice.confirm} style={{ borderColor: "var(--signal)", color: "var(--signal)" }}>Confirm ⏎</button>
          <button className="btn" onClick={() => voice.cancel()}>Cancel Esc</button>
        </div>
      ) : null}
      {voice.message ? (
        <div style={{ fontFamily: "var(--mono)", fontSize: 11, color: tone }}>{voice.message.text}</div>
      ) : null}
    </div>
  );
}
