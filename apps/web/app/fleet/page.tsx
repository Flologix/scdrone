"use client";

// Fleet setup: which aircraft exist, how to reach them, and whether they are talking.
//
// A separate page from the map on purpose. This is configuration you do once when a
// vehicle arrives; the map is where you fly. Mixing them would put a Remove button next
// to a flight control.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { LOADOUT_ITEMS, rolesOf } from "@scdrone/commands";
import { ConnectPanel, useLinks } from "@/src/ui/ConnectPanel";

type FleetUnit = {
  id: string;
  name: string;
  sysid: number;
  vehicle_class: string;
  tier: string;
  loadout: string[];
  connected: boolean;
  alt_rel_m: number | null;
  battery_pct: number | null;
  telemetry_age_ms: number | null;
};

type Link = { mavlink_udp_port: number; telemetry_topic: string; command_topic: string };

type Site = {
  home: { lat: number; lng: number };
  geofence_radius_m: number;
  alt_ceiling_m: number;
  alt_floor_m: number;
  min_spacing_m: number;
  battery_reserve_pct: number;
  battery_floor_pct: number;
  max_units_per_agent: number;
};

/** Every editable limit, with the copy that explains what it actually stops. */
const SITE_FIELDS: Array<{ key: keyof Site | "home_lat" | "home_lng"; label: string; note: string; step?: string }> = [
  { key: "home_lat", label: "Home latitude", note: "Centre of the geofence", step: "0.000001" },
  { key: "home_lng", label: "Home longitude", note: "Centre of the geofence", step: "0.000001" },
  { key: "geofence_radius_m", label: "Geofence radius", note: "Metres from home. Nothing may be sent beyond it." },
  { key: "alt_ceiling_m", label: "Altitude ceiling", note: "Metres above home" },
  { key: "min_spacing_m", label: "Minimum spacing", note: "Metres between any two aircraft, measured in 3D" },
  { key: "battery_reserve_pct", label: "Battery reserve", note: "Below this, a flight needs your approval" },
  { key: "battery_floor_pct", label: "Battery hard floor", note: "Below this, only land and halt. Cannot be approved." },
  { key: "max_units_per_agent", label: "Max units per agent", note: "Pilots are exempt" },
];

const CLASSES = ["multicopter", "rover", "fixed_wing"] as const;
const POLL_MS = 2_000;

export default function Fleet() {
  const [units, setUnits] = useState<FleetUnit[]>([]);
  const [link, setLink] = useState<Link | null>(null);
  const [name, setName] = useState("");
  const [sysid, setSysid] = useState("");
  const [vehicleClass, setVehicleClass] = useState<string>("multicopter");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [site, setSite] = useState<Site | null>(null);
  const [siteDraft, setSiteDraft] = useState<Record<string, string>>({});
  const [siteMsg, setSiteMsg] = useState<string | null>(null);
  const links = useLinks();
  // The desktop app runs a link service; the Docker stack relays through MAVProxy.
  const linkService = links.data?.service === true;

  const refresh = useCallback(async () => {
    try {
      const [r, s] = await Promise.all([
        fetch("/api/units").then((x) => x.json()),
        fetch("/api/site").then((x) => x.json()),
      ]);
      setUnits(r.units ?? []);
      setLink(r.link ?? null);
      setSite(s);
    } catch {
      // A failed poll should not wipe the list the operator is reading.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  /** The next free MAVLink id, so the common case needs no thought. */
  const suggestSysid = () => {
    const used = new Set(units.map((u) => u.sysid));
    for (let i = 1; i <= 255; i++) if (!used.has(i)) return String(i);
    return "";
  };

  const add = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await fetch("/api/units", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, sysid: Number(sysid), vehicle_class: vehicleClass }),
      });
      const body = await r.json();
      if (!r.ok) {
        setError(body.detail ?? body.error ?? "could not add the aircraft");
        return;
      }
      setName("");
      setSysid("");
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const saveSite = async () => {
    setSiteMsg(null);
    const body: Record<string, number> = {};
    for (const [k, v] of Object.entries(siteDraft)) {
      if (v.trim() === "") continue;
      body[k] = Number(v);
    }
    const r = await fetch("/api/site", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const res = await r.json().catch(() => ({}));
    if (!r.ok) {
      setSiteMsg(res.detail ?? res.error ?? "could not save");
      return;
    }
    setSiteDraft({});
    setSiteMsg("Saved — applies to the next order");
    await refresh();
  };

  // What an aircraft carries decides what it can be told to do: a camera makes it a
  // surveyor. One click per item, saved at once.
  const toggleLoadout = async (u: FleetUnit, item: string) => {
    setError(null);
    const loadout = u.loadout.includes(item) ? u.loadout.filter((x) => x !== item) : [...u.loadout, item];
    const r = await fetch(`/api/units/${u.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ loadout }),
    });
    if (!r.ok) setError((await r.json().catch(() => ({}))).error ?? "could not save the loadout");
    await refresh();
  };

  const remove = async (u: FleetUnit) => {
    setError(null);
    const r = await fetch(`/api/units/${u.id}`, { method: "DELETE" });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      setError(body.detail ?? "could not remove the aircraft");
      return;
    }
    await refresh();
  };

  const connected = units.filter((u) => u.connected).length;

  return (
    <main style={{ minHeight: "100vh", background: "var(--ink-0)", padding: "28px 24px 80px" }}>
      <div style={{ maxWidth: 880, margin: "0 auto" }}>
        <header
          style={{
            display: "flex", alignItems: "baseline", justifyContent: "space-between",
            gap: 16, borderBottom: "1px solid var(--line)", paddingBottom: 14, marginBottom: 26,
          }}
        >
          <div>
            <div className="label">Fleet</div>
            <h1 style={{ fontFamily: "var(--sans)", fontSize: 22, fontWeight: 600, margin: "6px 0 0" }}>
              Aircraft &amp; comms
            </h1>
          </div>
          <Link href="/" className="btn" style={{ textDecoration: "none" }}>
            Back to map
          </Link>
        </header>

        {linkService ? <ConnectPanel {...links} /> : null}

        {/* ── add ───────────────────────────────────────────────── */}
        <section style={{ marginBottom: 30 }}>
          <div className="label" style={{ marginBottom: 10 }}>Add an aircraft</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "stretch" }}>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && name && sysid) void add(); }}
              placeholder="Name — e.g. Falcon-1"
              aria-label="Aircraft name"
              style={fieldStyle(220)}
            />
            <input
              value={sysid}
              onChange={(e) => setSysid(e.target.value)}
              onFocus={() => { if (!sysid) setSysid(suggestSysid()); }}
              placeholder="MAVLink sysid"
              aria-label="MAVLink system id"
              inputMode="numeric"
              style={fieldStyle(130)}
            />
            <select
              value={vehicleClass}
              onChange={(e) => setVehicleClass(e.target.value)}
              aria-label="Vehicle class"
              style={fieldStyle(150)}
            >
              {CLASSES.map((c) => <option key={c} value={c}>{c.replace("_", " ")}</option>)}
            </select>
            <button className="btn" disabled={!name || !sysid || busy} onClick={() => void add()}>
              Add
            </button>
          </div>
          {error ? (
            <div style={{ color: "var(--crit)", fontFamily: "var(--mono)", fontSize: 11.5, marginTop: 10 }}>
              {error}
            </div>
          ) : null}
          <p style={{ color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 10.5, marginTop: 10, lineHeight: 1.6, maxWidth: 620 }}>
            The sysid must match the MAVLink system id the aircraft actually broadcasts. Get it
            wrong and the vehicle appears offline while its telemetry arrives for a unit that
            does not exist.
          </p>
        </section>

        {/* ── fleet ─────────────────────────────────────────────── */}
        <section style={{ marginBottom: 30 }}>
          <div className="label" style={{ marginBottom: 10 }}>
            {units.length} aircraft · {connected} connected
          </div>
          <div style={{ border: "1px solid var(--line)" }}>
            {units.length === 0 ? (
              <div style={{ padding: 16, color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 12 }}>
                {linkService ? "No aircraft yet. Connect one above — it registers itself — or add one by hand." : "No aircraft yet. Add one above."}
              </div>
            ) : (
              units.map((u) => (
                <div key={u.id} style={{ borderBottom: "1px solid var(--line)" }}>
                <div
                  style={{
                    display: "flex", alignItems: "center", gap: 14, padding: "11px 14px 6px",
                    fontFamily: "var(--mono)", fontSize: 12.5,
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span
                    className="dot"
                    title={u.connected ? "reporting telemetry" : "no telemetry"}
                    style={{ background: u.connected ? "var(--ok)" : "var(--dim)" }}
                  />
                  <span style={{ width: 150, fontFamily: "var(--sans)", fontSize: 14 }}>{u.name}</span>
                  <span style={{ width: 76, color: "var(--muted)" }}>sys {u.sysid}</span>
                  <span style={{ width: 110, color: "var(--dim)" }}>{u.vehicle_class.replace("_", " ")}</span>
                  <span style={{ width: 120, color: "var(--muted)" }}>
                    {u.connected ? `${(u.alt_rel_m ?? 0).toFixed(0)} m · ${u.battery_pct ?? "—"}%` : "offline"}
                  </span>
                  <button
                    className="btn"
                    style={{ marginLeft: "auto" }}
                    title={u.connected ? "Land it first — a connected aircraft cannot be removed" : "Remove from the fleet"}
                    disabled={u.connected}
                    onClick={() => void remove(u)}
                  >
                    Remove
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "0 14px 11px 36px", fontFamily: "var(--mono)", fontSize: 11 }}>
                  <span style={{ color: "var(--dim)", marginRight: 4 }}>carries</span>
                  {LOADOUT_ITEMS.map((item) => {
                    const on = u.loadout.includes(item);
                    return (
                      <button
                        key={item}
                        className="btn"
                        aria-pressed={on}
                        onClick={() => void toggleLoadout(u, item)}
                        style={{
                          padding: "2px 8px", fontSize: 11,
                          color: on ? "var(--paper)" : "var(--dim)",
                          borderColor: on ? "var(--signal)" : "var(--line)",
                        }}
                      >
                        {item}
                      </button>
                    );
                  })}
                  <span style={{ color: "var(--muted)", marginLeft: 6 }}>
                    {rolesOf(u.loadout).length ? `→ ${rolesOf(u.loadout).join(", ")}` : ""}
                  </span>
                </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* ── site envelope ─────────────────────────────────────── */}
        <section style={{ marginBottom: 30 }}>
          <div className="label" style={{ marginBottom: 10 }}>Site &amp; safety limits</div>
          <div style={{ border: "1px solid var(--line)", padding: 16 }}>
            <p style={{ margin: "0 0 16px", color: "var(--muted)", fontSize: 13.5, lineHeight: 1.65, maxWidth: 640 }}>
              These apply to every order, whether you issue it or an agent does. Changes take
              effect on the next command — nothing needs restarting.
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 14 }}>
              {SITE_FIELDS.map((f) => {
                const current =
                  f.key === "home_lat" ? site?.home.lat
                  : f.key === "home_lng" ? site?.home.lng
                  : (site?.[f.key as keyof Site] as number | undefined);
                return (
                  <label key={f.key} style={{ display: "block" }}>
                    <div style={{ fontFamily: "var(--mono)", fontSize: 10.5, color: "var(--muted)", marginBottom: 4 }}>
                      {f.label}
                    </div>
                    <input
                      value={siteDraft[f.key] ?? (current != null ? String(current) : "")}
                      onChange={(e) => setSiteDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                      inputMode="decimal"
                      step={f.step}
                      aria-label={f.label}
                      style={{ ...fieldStyle(0), width: "100%" }}
                    />
                    <div style={{ fontFamily: "var(--mono)", fontSize: 9.5, color: "var(--dim)", marginTop: 4, lineHeight: 1.5 }}>
                      {f.note}
                    </div>
                  </label>
                );
              })}
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 16 }}>
              <button
                className="btn"
                disabled={Object.keys(siteDraft).length === 0}
                onClick={() => void saveSite()}
              >
                Save limits
              </button>
              {Object.keys(siteDraft).length > 0 ? (
                <button className="btn" onClick={() => { setSiteDraft({}); setSiteMsg(null); }}>
                  Discard
                </button>
              ) : null}
              {siteMsg ? (
                <span
                  style={{
                    fontFamily: "var(--mono)", fontSize: 11.5,
                    color: siteMsg.startsWith("Saved") ? "var(--ok)" : "var(--crit)",
                  }}
                >
                  {siteMsg}
                </span>
              ) : null}
            </div>
          </div>
        </section>

        {/* ── comms: the relay setup, when there is no link service to do it ── */}
        {linkService ? null : <section>
          <div className="label" style={{ marginBottom: 10 }}>Connecting an aircraft</div>
          <div style={{ border: "1px solid var(--line)", padding: 16, color: "var(--muted)", fontSize: 13.5, lineHeight: 1.7 }}>
            <p style={{ margin: "0 0 12px", maxWidth: 640 }}>
              Everything arrives as MAVLink over UDP. Point your telemetry link at this machine
              and the bridge does the rest — it identifies each aircraft by the system id it
              broadcasts, which is why the sysid above has to match.
            </p>
            <pre
              style={{
                margin: 0, padding: 12, background: "var(--ink-0)", border: "1px solid var(--line)",
                fontFamily: "var(--mono)", fontSize: 11.5, color: "var(--paper)", overflowX: "auto",
              }}
            >
{`# a telemetry radio on USB
mavproxy.py --master=/dev/ttyUSB0 --baud 57600 \\
  --out=udp:127.0.0.1:${link?.mavlink_udp_port ?? 14550}

# a vehicle already on the network
mavproxy.py --master=udpin:0.0.0.0:14551 \\
  --out=udp:127.0.0.1:${link?.mavlink_udp_port ?? 14550}

# simulated aircraft
./scripts/sitl-up.sh 4`}
            </pre>
            <p style={{ margin: "12px 0 0", maxWidth: 640, fontFamily: "var(--mono)", fontSize: 11, color: "var(--dim)" }}>
              Route every vehicle through ONE relay. The bridge replies to the last address it
              heard from, so several relays make commands land on the wrong aircraft while
              telemetry still looks perfect.
            </p>
          </div>
        </section>}
      </div>
    </main>
  );
}

const fieldStyle = (width: number): React.CSSProperties => ({
  width,
  background: "var(--ink-1)",
  border: "1px solid var(--line-strong)",
  color: "var(--paper)",
  fontFamily: "var(--mono)",
  fontSize: 12.5,
  padding: "7px 9px",
});
