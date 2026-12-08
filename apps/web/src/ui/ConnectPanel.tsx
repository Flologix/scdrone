"use client";

// Connections to aircraft, for the desktop app's link service: pick a serial port, or
// listen for a networked aircraft, and see straight away whether anything is talking.
//
// Shows each link's own state and the systems heard on it, because "connected" has three
// distinct failures an operator needs told apart: the port did not open (wrong path,
// permissions), it opened but nothing is arriving (wrong baud, radio unpaired), or bytes
// arrive but no autopilot heartbeat (another protocol on the wire).

import { useCallback, useEffect, useState } from "react";

type LinkStatus = {
  state: "opening" | "open" | "error" | "closed";
  error: string | null;
  rxBytes: number;
  txBytes: number;
  lastRxMs: number | null;
  systems: Array<{ sysid: number; lastHeartbeatMs: number }>;
};
type LinkRow = { id: string; uri: string; enabled: boolean; status: LinkStatus | null };
type Port = { path: string; manufacturer: string | null; product: string | null };
type Kind = "serial" | "udpin" | "udpout" | "tcp";

const BAUDS = [57600, 115200, 921600, 500000, 230400, 38400, 19200, 9600];
const POLL_MS = 1_500;
/** Bytes this recent mean the link is alive even before a heartbeat is decoded. */
const QUIET_MS = 3_000;

const PRESETS: Array<{ label: string; uri: string; note: string }> = [
  { label: "Network / MANET radio", uri: "udpin:0.0.0.0:14550", note: "Aircraft send MAVLink to this machine on UDP 14550" },
  { label: "SITL", uri: "tcp:127.0.0.1:5760", note: "A simulator started with its default TCP port" },
];

export function useLinks() {
  const [data, setData] = useState<{ service: boolean; links: LinkRow[]; ports: Port[] } | null>(null);
  const refresh = useCallback(async () => {
    try { setData(await fetch("/api/links").then((r) => r.json())); } catch { /* keep the last view */ }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);
  return { data, refresh };
}

export function ConnectPanel({ data, refresh }: ReturnType<typeof useLinks>) {
  const [kind, setKind] = useState<Kind>("serial");
  const [path, setPath] = useState("");
  const [baud, setBaud] = useState(57600);
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [error, setError] = useState<string | null>(null);

  const ports = data?.ports ?? [];
  // The most likely port pre-selected: a USB serial device, not a motherboard ttyS.
  useEffect(() => {
    if (path || ports.length === 0) return;
    const usb = ports.find((p) => /USB|ACM|usbserial|usbmodem|COM\d/.test(p.path)) ?? ports[0]!;
    setPath(usb.path);
  }, [ports, path]);

  const uri =
    kind === "serial" ? (path ? `${path}:${baud}` : "")
    : kind === "udpin" ? `udpin:${host || "0.0.0.0"}:${port || "14550"}`
    : host && port ? `${kind === "tcp" ? "tcp" : "udp"}:${host}:${port}` : "";

  const add = async (u: string) => {
    setError(null);
    const r = await fetch("/api/links", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uri: u }) });
    if (!r.ok) setError((await r.json().catch(() => ({}))).detail ?? "could not add the connection");
    await refresh();
  };
  const toggle = async (l: LinkRow) => {
    await fetch(`/api/links/${l.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: !l.enabled }) });
    await refresh();
  };
  const remove = async (l: LinkRow) => {
    await fetch(`/api/links/${l.id}`, { method: "DELETE" });
    await refresh();
  };

  return (
    <section style={{ marginBottom: 30 }}>
      <div className="label" style={{ marginBottom: 10 }}>Connections</div>
      <div style={{ border: "1px solid var(--line)", padding: 16 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "stretch" }}>
          <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Connection type" style={field(170)}>
            <option value="serial">Serial / USB radio</option>
            <option value="udpin">Listen on UDP</option>
            <option value="udpout">Send to UDP</option>
            <option value="tcp">TCP</option>
          </select>
          {kind === "serial" ? (
            <>
              <input list="scdrone-ports" value={path} onChange={(e) => setPath(e.target.value)}
                placeholder="/dev/ttyUSB0 or COM3" aria-label="Serial port" style={field(220)} />
              <datalist id="scdrone-ports">
                {ports.map((p) => <option key={p.path} value={p.path}>{[p.manufacturer, p.product].filter(Boolean).join(" · ")}</option>)}
              </datalist>
              <select value={baud} onChange={(e) => setBaud(Number(e.target.value))} aria-label="Baud rate" style={field(110)}>
                {BAUDS.map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
            </>
          ) : (
            <>
              <input value={host} onChange={(e) => setHost(e.target.value)} aria-label="Host"
                placeholder={kind === "udpin" ? "0.0.0.0 (all interfaces)" : "192.168.4.1"} style={field(200)} />
              <input value={port} onChange={(e) => setPort(e.target.value)} aria-label="Port" inputMode="numeric"
                placeholder={kind === "udpin" ? "14550" : kind === "tcp" ? "5760" : "14550"} style={field(90)} />
            </>
          )}
          <button className="btn" disabled={!uri} onClick={() => void add(uri)}>Connect</button>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
          {PRESETS.map((p) => (
            <button key={p.uri} className="btn" title={p.note} onClick={() => void add(p.uri)}>
              {p.label} <span style={{ color: "var(--dim)" }}>{p.uri}</span>
            </button>
          ))}
        </div>
        {error ? <div style={{ color: "var(--crit)", fontFamily: "var(--mono)", fontSize: 11.5, marginTop: 10 }}>{error}</div> : null}
        {kind === "serial" && ports.length === 0 ? (
          <p style={note}>No serial ports found. Plug the radio or flight controller in; on Linux your user may need to be in the <code>dialout</code> group.</p>
        ) : null}

        <div style={{ marginTop: 14, border: "1px solid var(--line)" }}>
          {(data?.links ?? []).length === 0 ? (
            <div style={{ padding: 12, color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 12 }}>
              No connections yet. Aircraft that start talking register themselves.
            </div>
          ) : (
            data!.links.map((l) => <LinkLine key={l.id} link={l} onToggle={() => void toggle(l)} onRemove={() => void remove(l)} />)
          )}
        </div>
      </div>
    </section>
  );
}

function LinkLine({ link, onToggle, onRemove }: { link: LinkRow; onToggle: () => void; onRemove: () => void }) {
  const s = link.status;
  const live = s?.systems.filter((x) => x.lastHeartbeatMs < QUIET_MS) ?? [];
  const [color, text] =
    !link.enabled ? ["var(--dim)", "paused"]
    : !s ? ["var(--dim)", "waiting for the link service"]
    : s.state === "error" ? ["var(--crit)", s.error ?? "error"]
    : s.state !== "open" ? ["var(--warn)", s.state]
    : live.length > 0 ? ["var(--ok)", live.map((x) => `sysid ${x.sysid}`).join(", ")]
    : s.lastRxMs != null && s.lastRxMs < QUIET_MS ? ["var(--warn)", "bytes arriving, no autopilot heartbeat — wrong baud?"]
    : ["var(--warn)", "open, nothing heard"];
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", borderBottom: "1px solid var(--line)", fontFamily: "var(--mono)", fontSize: 12 }}>
      <span className="dot" style={{ background: color }} />
      <span style={{ minWidth: 200, color: "var(--paper)" }}>{link.uri}</span>
      <span style={{ color, flex: 1 }}>{text}</span>
      {s ? <span style={{ color: "var(--dim)", fontSize: 10.5 }}>↓{kb(s.rxBytes)} ↑{kb(s.txBytes)}</span> : null}
      <button className="btn" onClick={onToggle}>{link.enabled ? "Pause" : "Resume"}</button>
      <button className="btn" onClick={onRemove}>Remove</button>
    </div>
  );
}

const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const field = (width: number): React.CSSProperties => ({
  width, background: "var(--ink-1)", border: "1px solid var(--line-strong)", color: "var(--paper)",
  fontFamily: "var(--mono)", fontSize: 12.5, padding: "7px 9px",
});
const note: React.CSSProperties = { color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 10.5, marginTop: 10, lineHeight: 1.6 };
