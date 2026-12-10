"use client";

// Zones on the map, polled like the fleet panels: they change when someone draws or
// deletes one, not at telemetry rate.

import { useCallback, useEffect, useState } from "react";
import type { LatLng, Zone } from "@scdrone/commands";

const POLL_MS = 3_000;

export function useZones() {
  const [zones, setZones] = useState<Zone[]>([]);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/zones");
      if (r.ok) setZones(((await r.json()) as { zones: Zone[] }).zones);
    } catch { /* the next poll tries again; the zones on screen stay */ }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  /** Save a drawn zone. Resolves to an error message, or null when it was saved. */
  const create = useCallback(async (name: string, polygon: readonly LatLng[]): Promise<string | null> => {
    const r = await fetch("/api/zones", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, polygon: polygon.map((p) => [p.lat, p.lng]) }),
    });
    if (!r.ok) return ((await r.json().catch(() => ({}))) as { detail?: string }).detail ?? "could not save the zone";
    await refresh();
    return null;
  }, [refresh]);

  const remove = useCallback(async (id: string) => {
    await fetch(`/api/zones/${id}`, { method: "DELETE" });
    await refresh();
  }, [refresh]);

  return { zones, create, remove };
}
