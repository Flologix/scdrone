"use client";

// The pause menu: Esc (or F10, StarCraft's key) over the map, like a game's.
//
// Everything that is setup rather than flying lives here, so the HUD stays a HUD. The map
// keeps running underneath — aircraft do not pause, and neither does anything flying
// them — which is why the overlay is translucent: the operator can still see the fleet.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ConnectPanel, useLinks } from "@/src/ui/ConnectPanel";
import { setVoiceConfirms, voiceConfirms } from "@/src/voice/useVoice";

type Section = "connections" | "agents" | "controls" | "about" | "exit";
type AppInfo = { version: string | null; mcp: { path: string; token_required: boolean } };

const SECTIONS: Array<{ id: Section; label: string; hint: string }> = [
  { id: "connections", label: "Connections", hint: "Radios, serial ports, simulators" },
  { id: "agents", label: "Agents", hint: "Let an AI agent fly through MCP" },
  { id: "controls", label: "Controls", hint: "Mouse and keyboard" },
  { id: "about", label: "About", hint: "Version and licence" },
];

const CONTROLS: Array<[string, string]> = [
  ["Left-drag", "Select units in a box"],
  ["Left-click", "Select one unit"],
  ["Shift + left", "Add to the selection"],
  ["Right-click", "Move the selection there"],
  ["Middle-drag", "Pan the map"],
  ["Wheel", "Zoom"],
  ["Ctrl + 1–9", "Save the selection as a group"],
  ["1–9", "Recall a group"],
  ["Hold V", "Speak an order, let go to send — “group one move north two hundred”"],
  ["Esc / F10", "This menu"],
];

/** The desktop app's preload bridge (apps/desktop/src/preload.cjs). Absent in a browser tab. */
type DesktopBridge = { quit: () => Promise<void> };
const desktop = (): DesktopBridge | null =>
  typeof window === "undefined" ? null : ((window as unknown as { scdroneDesktop?: DesktopBridge }).scdroneDesktop ?? null);

/** `escapeFirst`: something on the HUD that Esc dismisses before it opens the menu. */
export function useGameMenu(escapeFirst?: () => boolean) {
  const [open, setOpen] = useState(false);
  const first = useRef(escapeFirst);
  first.current = escapeFirst;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && e.key !== "F10") return;
      if (!open && e.key === "Escape" && first.current?.()) { e.preventDefault(); return; }
      // Esc in a field leaves the field first; a second Esc opens the menu.
      const t = e.target as HTMLElement | null;
      if (!open && t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) { t.blur(); return; }
      e.preventDefault();
      setOpen((o) => !o);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);
  return { open, setOpen };
}

export function MenuButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button className="btn" onClick={onOpen} title="Menu (Esc)"
      // Top centre: the corners belong to the rails, and the map's attribution sits top-right.
      style={{ position: "absolute", top: 12, left: "50%", transform: "translateX(-50%)", zIndex: 5, background: "var(--ink-1)" }}>
      Menu <span style={{ color: "var(--dim)" }}>Esc</span>
    </button>
  );
}

export function GameMenu({ onClose }: { onClose: () => void }) {
  const [section, setSection] = useState<Section>("connections");
  const [info, setInfo] = useState<AppInfo | null>(null);
  const links = useLinks();

  useEffect(() => { void fetch("/api/app").then((r) => r.json()).then(setInfo).catch(() => {}); }, []);

  // Up and down move through the sections, as in a game menu.
  const step = useCallback((d: number) => {
    setSection((s) => SECTIONS[(SECTIONS.findIndex((x) => x.id === s) + d + SECTIONS.length) % SECTIONS.length]!.id);
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement)?.tagName ?? "")) return;
      if (e.key === "ArrowDown") { e.preventDefault(); step(1); }
      if (e.key === "ArrowUp") { e.preventDefault(); step(-1); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [step]);

  return (
    <div role="dialog" aria-modal="true" aria-label="Menu"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: "fixed", inset: 0, zIndex: 50, display: "grid", placeItems: "center",
        background: "rgba(5, 7, 8, 0.72)", backdropFilter: "blur(3px)",
      }}>
      <div style={{
        width: "min(980px, calc(100vw - 32px))", height: "min(640px, calc(100vh - 32px))",
        display: "grid", gridTemplateColumns: "240px 1fr", background: "var(--ink-0)",
        border: "1px solid var(--line-strong)", boxShadow: "0 30px 80px rgba(0,0,0,.6)",
      }}>
        {/* ── menu ── */}
        <nav style={{ borderRight: "1px solid var(--line)", display: "flex", flexDirection: "column", padding: "22px 0" }}>
          <div style={{ padding: "0 22px 18px", fontFamily: "var(--mono)", letterSpacing: ".28em", fontSize: 15, color: "var(--paper)" }}>
            SCDRONE<span style={{ color: "var(--signal)" }}>.</span>
          </div>
          <MenuItem label="Resume" hint="Back to the map" onClick={onClose} />
          {SECTIONS.map((s) => (
            <MenuItem key={s.id} label={s.label} hint={s.hint} active={section === s.id} onClick={() => setSection(s.id)} />
          ))}
          <Link href="/fleet" style={{ textDecoration: "none" }}>
            <MenuItem label="Fleet & safety limits" hint="Aircraft, geofence, battery rules" arrow />
          </Link>
          <div style={{ flex: 1 }} />
          {desktop() ? (
            <MenuItem label="Exit app" hint="Close scdrone" danger active={section === "exit"} onClick={() => setSection("exit")} />
          ) : null}
          <div style={{ padding: "12px 22px 0", fontFamily: "var(--mono)", fontSize: 9.5, color: "var(--dim)", letterSpacing: ".08em" }}>
            ↑ ↓ MOVE · ESC CLOSE
          </div>
        </nav>

        {/* ── content ── */}
        <section style={{ overflowY: "auto", padding: "22px 26px" }}>
          {section === "connections" ? (
            links.data && !links.data.service ? (
              <Note title="Connections">
                This setup relays aircraft through MAVProxy (the Docker stack), so connections are managed outside
                the app — see <Link href="/fleet">Fleet</Link>. The desktop app manages them here.
              </Note>
            ) : <ConnectPanel {...links} />
          ) : null}

          {section === "agents" ? <Agents info={info} /> : null}

          {section === "exit" ? <Exit onCancel={onClose} /> : null}

          {section === "controls" ? (
            <>
              <div className="label" style={{ marginBottom: 10 }}>Controls</div>
              <div style={{ border: "1px solid var(--line)" }}>
                {CONTROLS.map(([k, v]) => (
                  <div key={k} style={{ display: "flex", padding: "9px 12px", borderBottom: "1px solid var(--line)", fontFamily: "var(--mono)", fontSize: 12 }}>
                    <span style={{ width: 150, color: "var(--paper)" }}>{k}</span>
                    <span style={{ color: "var(--muted)" }}>{v}</span>
                  </div>
                ))}
              </div>
              <p style={muted}>A mouse is needed to fly; on a touch screen the map is view-only.</p>
              <VoiceConfirmToggle />
            </>
          ) : null}

          {section === "about" ? (
            <Note title="About">
              <div style={{ fontFamily: "var(--mono)", fontSize: 13, color: "var(--paper)", marginBottom: 10 }}>
                scdrone {info?.version ? `v${info.version}` : ""}
              </div>
              Fleet command for drones: an RTS map for people, an MCP server for agents, one safety envelope for both.
              Open source under Apache-2.0 — <a href="https://github.com/Flologix/scdrone" target="_blank" rel="noreferrer">github.com/Flologix/scdrone</a>.
              <p style={{ ...muted, color: "var(--warn)" }}>
                Experimental. Tested against ArduPilot SITL, not yet flown on real aircraft. Set your autopilot&apos;s own
                failsafes (FS_GCS_ENABLE, BATT_FS_LOW_ACT) before any real flight.
              </p>
            </Note>
          ) : null}
        </section>
      </div>
    </div>
  );
}

function Agents({ info }: { info: AppInfo | null }) {
  const url = typeof location === "undefined" ? "" : `${location.origin}${info?.mcp.path ?? "/api/mcp"}`;
  const [copied, setCopied] = useState(false);
  const copy = (text: string) => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  const claude = `claude mcp add --transport http scdrone ${url}`;
  return (
    <>
      <div className="label" style={{ marginBottom: 10 }}>Agents</div>
      <p style={{ ...muted, marginTop: 0 }}>
        Any MCP client can fly the fleet with the same nine commands the mouse has. Every order goes through the same
        safety checks and is logged; you can take any aircraft back from the map.
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "14px 0" }}>
        <code style={code}>{url}</code>
        <button className="btn" onClick={() => copy(url)}>{copied ? "Copied" : "Copy"}</button>
      </div>
      <div style={{ fontFamily: "var(--mono)", fontSize: 11, color: info?.mcp.token_required ? "var(--ok)" : "var(--warn)" }}>
        {info?.mcp.token_required
          ? "Token required — send Authorization: Bearer <token>."
          : "No token set: anything that can reach this address can fly. Fine while it is only reachable from this computer."}
      </div>
      <div className="label" style={{ margin: "22px 0 8px" }}>Claude Code</div>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <code style={code}>{claude}</code>
        <button className="btn" onClick={() => copy(claude)}>Copy</button>
      </div>
      <div className="label" style={{ margin: "22px 0 8px" }}>Marv, or any client with an mcpServers file</div>
      <pre style={{ ...code, display: "block", whiteSpace: "pre" }}>{JSON.stringify({ mcpServers: { scdrone: { type: "http", url } } }, null, 2)}</pre>
    </>
  );
}

/**
 * Exit, confirmed. Quitting ends the GCS heartbeat to every aircraft, so the operator is
 * told how many are in the air and what that means before it happens, not after.
 */
function Exit({ onCancel }: { onCancel: () => void }) {
  const [airborne, setAirborne] = useState<string[] | null>(null);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    void fetch("/api/command").then((r) => r.json())
      .then((b: { units: Array<{ name: string; armed: boolean; alt_rel_m: number | null }> }) =>
        setAirborne(b.units.filter((u) => u.armed && (u.alt_rel_m ?? 0) > 1).map((u) => u.name)))
      .catch(() => setAirborne([]));
  }, []);
  const exit = () => { setLeaving(true); void desktop()?.quit(); };
  return (
    <Note title="Exit app">
      {airborne == null ? "Checking the fleet…" : airborne.length === 0 ? (
        <>No aircraft are in the air. Exiting stops scdrone and its link to the fleet; your connections and settings are kept for next time.</>
      ) : (
        <span style={{ color: "var(--warn)" }}>
          {airborne.length} aircraft {airborne.length === 1 ? "is" : "are"} in the air ({airborne.join(", ")}). Exiting cuts
          scdrone&apos;s link to {airborne.length === 1 ? "it" : "them"}: each does whatever its autopilot failsafe says
          (FS_GCS_ENABLE — usually return home or land; with it off, it holds its last order). Land first if you can.
        </span>
      )}
      <div style={{ display: "flex", gap: 10, marginTop: 20 }}>
        <button className="btn" onClick={exit} disabled={leaving || airborne == null}
          style={{ borderColor: "var(--crit)", color: "var(--crit)" }}>
          {leaving ? "Closing…" : airborne && airborne.length > 0 ? "Exit anyway" : "Exit"}
        </button>
        <button className="btn" onClick={onCancel} disabled={leaving}>Cancel</button>
      </div>
    </Note>
  );
}

function VoiceConfirmToggle() {
  const [on, setOn] = useState(false);
  useEffect(() => setOn(voiceConfirms()), []);
  return (
    <label style={{ display: "flex", gap: 10, alignItems: "flex-start", marginTop: 18, cursor: "pointer", maxWidth: 620 }}>
      <input type="checkbox" checked={on} onChange={(e) => { setVoiceConfirms(e.target.checked); setOn(e.target.checked); }} style={{ marginTop: 3 }} />
      <span>
        <span style={{ color: "var(--paper)", fontSize: 13.5 }}>Confirm spoken orders before sending</span>
        <span style={{ display: "block", color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 10.5, marginTop: 4, lineHeight: 1.55 }}>
          Off: an order is sent when you let go of V. On: it is read back and waits for “confirm” or Enter
          (“cancel” or Esc drops it). Halt and land never wait.
        </span>
      </span>
    </label>
  );
}

function MenuItem({ label, hint, active, danger, arrow, onClick }: {
  label: string; hint: string; active?: boolean; danger?: boolean; arrow?: boolean; onClick?: () => void;
}) {
  const [hover, setHover] = useState(false);
  const lit = active || hover;
  return (
    <button onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      style={{
        display: "block", width: "100%", textAlign: "left", cursor: "pointer", border: 0,
        padding: "10px 22px", background: lit ? "var(--ink-2)" : "transparent",
        boxShadow: active ? "inset 2px 0 0 var(--signal)" : "none",
      }}>
      <div style={{ fontFamily: "var(--sans)", fontSize: 14.5, color: danger ? "var(--crit)" : lit ? "var(--paper)" : "var(--muted)" }}>
        {label}{arrow ? <span style={{ color: "var(--dim)" }}> →</span> : null}
      </div>
      <div style={{ fontFamily: "var(--mono)", fontSize: 9.5, color: "var(--dim)", marginTop: 3 }}>{hint}</div>
    </button>
  );
}

function Note({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <div className="label" style={{ marginBottom: 10 }}>{title}</div>
      <div style={{ color: "var(--muted)", fontSize: 13.5, lineHeight: 1.7, maxWidth: 620 }}>{children}</div>
    </>
  );
}

const muted: React.CSSProperties = { color: "var(--muted)", fontSize: 13, lineHeight: 1.65, maxWidth: 620, marginTop: 14 };
const code: React.CSSProperties = {
  flex: 1, padding: "8px 10px", background: "var(--ink-1)", border: "1px solid var(--line)",
  fontFamily: "var(--mono)", fontSize: 11.5, color: "var(--paper)", overflowX: "auto", whiteSpace: "nowrap",
};
