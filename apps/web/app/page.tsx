"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import type { Command, FormationId } from "@scdrone/commands";
import { MapView } from "@/src/map/MapView";
import { UnitLayer } from "@/src/map/UnitLayer";
import { useSelection } from "@/src/map/useSelection";
import { useGhosts, type PendingCommand } from "@/src/map/useGhosts";
import {
  buildFormUp, buildGoto, buildHalt, buildLand, buildSurvey, buildTakeoff, postCommand, type UnitIdMap,
} from "@/src/map/issueCommand";
import { useZoneDraw } from "@/src/map/useZoneDraw";
import { zoneAt } from "@/src/map/zones";
import { useZones } from "@/src/world/useZones";
import { ZonesPanel } from "@/src/ui/ZonesPanel";
import { useWorld } from "@/src/world/useWorld";
import { Roster } from "@/src/ui/Roster";
import { Readout } from "@/src/ui/Readout";
import { FormationBar } from "@/src/ui/FormationBar";
import { FlightBar } from "@/src/ui/FlightBar";
import { ControllerRail } from "@/src/ui/ControllerRail";
import { Profile3D } from "@/src/ui/Profile3D";
import { FlightLog, useFlightLog } from "@/src/ui/FlightLog";
import { ApprovalPanel } from "@/src/ui/ApprovalPanel";
import { decide, useFleet } from "@/src/world/useFleet";
import { GameMenu, MenuButton, useGameMenu } from "@/src/ui/GameMenu";
import { VoiceBar } from "@/src/ui/VoiceBar";
import { useVoice } from "@/src/voice/useVoice";

// ArduPilot SITL's default start location (CMAC, Canberra) — matches the seeded
// geofence home, so a fresh SITL appears under the camera without configuration.
const HOME: [number, number] = [149.165237, -35.363262];

export default function Home() {
  const [map, setMap] = useState<MlMap | null>(null);
  const { store, roster, connected } = useWorld();
  const { selected, setSelected, marquee, onProject, groups } = useSelection(map);
  // `pending` is already the ghost-preview command in this file; approvals get their
  // own name rather than shadowing it.
  const { controllers, agents, surveys, ownership, pending: pendingApprovals } = useFleet();
  const flightLog = useFlightLog();
  // Spoken (or typed) orders, through the same send() as every gesture.
  const voice = useVoice({
    context: () => ({
      units: Object.entries(idBySysid).map(([sysid, id]) => {
        const s = store.get(Number(sysid));
        return { id, name: nameById[id] ?? `Aircraft ${sysid}`, sysid: Number(sysid), position: s ? { lat: s.lat, lng: s.lng } : null };
      }),
      groups,
      selected: [...selected],
    }),
    send: (command) => send(() => command),
  });
  const { zones, create: createZone, remove: removeZone } = useZones();
  const zoneDraw = useZoneDraw(map);
  // Esc abandons a zone being drawn, then a spoken order waiting for "confirm", before it
  // opens the menu.
  const menu = useGameMenu(() => zoneDraw.cancel() || voice.cancel());
  const [idBySysid, setIdBySysid] = useState<UnitIdMap>({});
  const [nameById, setNameById] = useState<Record<string, string>>({});
  /** sysid → roles, from each unit's loadout. A role decides what a right-click means. */
  const [rolesBySysid, setRolesBySysid] = useState<Record<number, string[]>>({});
  const [pending, setPending] = useState<PendingCommand | null>(null);
  const [lastVerdict, setLastVerdict] = useState<{ verdict: string; detail?: string } | null>(null);

  const onReady = useCallback((m: MlMap) => setMap(m), []);

  // The map speaks sysids; the API speaks unit ids. Fetched on load, and again whenever an
  // aircraft is heard that the mapping does not know — one that just registered itself.
  const lastRegistryFetch = useRef(0);
  const loadRegistry = useCallback(() => {
    lastRegistryFetch.current = Date.now();
    void fetch("/api/command")
      .then((r) => r.json())
      .then((b: { units: Array<{ id: string; name: string; sysid: number | null; roles?: string[] }> }) => {
        const m: UnitIdMap = {};
        const names: Record<string, string> = {};
        const roles: Record<number, string[]> = {};
        for (const u of b.units) {
          if (u.sysid != null) { m[u.sysid] = u.id; roles[u.sysid] = u.roles ?? []; }
          names[u.id] = u.name;
        }
        setIdBySysid(m);
        setNameById(names);
        setRolesBySysid(roles);
      })
      .catch(() => setLastVerdict({ verdict: "error", detail: "could not load unit registry" }));
  }, []);
  useEffect(() => {
    loadRegistry();
    // A loadout changed on the Fleet page or by an agent (set_loadout) changes what a
    // right-click means, so the registry is refreshed now and then, not only on load.
    const t = setInterval(loadRegistry, 5_000);
    return () => clearInterval(t);
  }, [loadRegistry]);
  useEffect(() => {
    const unknown = roster.some((r) => idBySysid[r.sysid] == null);
    if (unknown && Date.now() - lastRegistryFetch.current > 3_000) loadRegistry();
  }, [roster, idBySysid, loadRegistry]);

  const { ghosts, lanes } = useGhosts(store, selected, idBySysid, pending);

  // The smart right-click: inside a zone, with every selected unit able to survey, the
  // order is "survey it" — as a right-click on minerals is "mine" to an SCV.
  const canSurvey = useMemo(
    () => selected.size > 0 && [...selected].every((s) => rolesBySysid[s]?.includes("surveyor")),
    [selected, rolesBySysid],
  );
  const drawing = zoneDraw.draft != null;

  // A unit above this is flying, so the altitude box commands a climb rather than a
  // takeoff. Well clear of the ground noise a landed aircraft reports.
  const airborneSelection = useMemo(
    () =>
      selected.size > 0 &&
      roster.filter((r) => selected.has(r.sysid)).every((r) => (r.altRelM ?? 0) > 2),
    [roster, selected],
  );
  const selectedSysids = useMemo(() => [...selected], [selected]);

  // Any Command: the builders throw on an unmapped sysid or empty selection, so the
  // build runs inside the try and a refusal reaches the readout the same way a
  // server-side verdict does.
  const send = useCallback(async (build: () => Command) => {
    let v: { verdict: string; detail?: string };
    try {
      const result = await postCommand(build());
      v = { verdict: result.verdict, ...(result.detail ? { detail: result.detail } : {}) };
    } catch (err) {
      v = { verdict: "error", detail: err instanceof Error ? err.message : String(err) };
    }
    setLastVerdict(v);
    return v;
  }, []);

  // Hover previews the move; right-click commits it.
  useEffect(() => {
    if (!map) return;
    const host = map.getCanvasContainer();

    const at = (e: MouseEvent) => {
      const r = host.getBoundingClientRect();
      const ll = map.unproject([e.clientX - r.left, e.clientY - r.top]);
      return { lat: ll.lat, lng: ll.lng };
    };
    const target = (p: { lat: number; lng: number }) => (canSurvey ? zoneAt(p, zones) : null);

    const hover = (e: MouseEvent) => {
      if (selected.size === 0 || drawing) { setPending(null); return; }
      const p = at(e);
      const zone = target(p);
      setPending(zone ? { kind: "survey", zone } : { kind: "goto", at: p });
    };

    const commit = (e: MouseEvent) => {
      e.preventDefault();
      if (selected.size === 0 || drawing) return;
      const p = at(e);
      const zone = target(p);
      void send(() => (zone ? buildSurvey(selectedSysids, idBySysid, zone.id) : buildGoto(selectedSysids, idBySysid, p)));
    };

    host.addEventListener("mousemove", hover);
    host.addEventListener("contextmenu", commit);
    return () => {
      host.removeEventListener("mousemove", hover);
      host.removeEventListener("contextmenu", commit);
    };
  }, [map, selected, selectedSysids, idBySysid, send, canSurvey, zones, drawing]);

  const onFormUp = useCallback(
    (shape: FormationId, inPlace: boolean) => {
      if (!inPlace) return; // shift-click placement lands in a later pass
      void send(() => buildFormUp(selectedSysids, idBySysid, shape, null));
    },
    [selectedSysids, idBySysid, send],
  );

  const onTakeoff = useCallback(
    (altM: number) => void send(() => buildTakeoff(selectedSysids, idBySysid, altM)),
    [selectedSysids, idBySysid, send],
  );
  // Already flying? Then the altitude box means "climb or descend", which is a goto that
  // holds station: plan() translates the group by centroid→target, so a target at the
  // current centroid moves nobody sideways and only the altitude changes.
  const onSetAltitude = useCallback(
    (altM: number) => {
      const now = Date.now();
      const fixes = selectedSysids
        .map((s) => store.renderPosition(s, now))
        .filter((p): p is { lat: number; lng: number } => p != null);
      if (fixes.length === 0) {
        setLastVerdict({ verdict: "error", detail: "no position for the selected units" });
        return;
      }
      const at = {
        lat: fixes.reduce((a, p) => a + p.lat, 0) / fixes.length,
        lng: fixes.reduce((a, p) => a + p.lng, 0) / fixes.length,
      };
      void send(() => ({ ...buildGoto(selectedSysids, idBySysid, at), alt: altM }));
    },
    [selectedSysids, idBySysid, store, send],
  );

  const onHalt = useCallback(
    () => void send(() => buildHalt(selectedSysids, idBySysid)),
    [selectedSysids, idBySysid, send],
  );
  const onLand = useCallback(
    () => void send(() => buildLand(selectedSysids, idBySysid)),
    [selectedSysids, idBySysid, send],
  );

  // Taking units back from an agent is just a pilot order: the latest order owns a unit.
  const onTakeBack = useCallback(
    (unitIds: string[]) => void send(() => ({ verb: "halt", units: unitIds })),
    [send],
  );

  const onRosterSelect = useCallback(
    (sysid: number, additive: boolean) => {
      setSelected((prev) => {
        if (!additive) return new Set([sysid]);
        const next = new Set(prev);
        if (next.has(sysid)) next.delete(sysid);
        else next.add(sysid);
        return next;
      });
    },
    [setSelected],
  );

  return (
    // Fixed rather than absolute, with its own overflow rule: the map fills the viewport
    // and must not scroll, but that is the map's business and not the whole app's.
    <main style={{ position: "fixed", inset: 0, overflow: "hidden" }}>
      <MapView center={HOME} onReady={onReady}>
        {map ? (
          <UnitLayer
            map={map}
            store={store}
            selected={selected}
            marquee={marquee}
            ghosts={ghosts}
            ownership={ownership}
            idBySysid={idBySysid}
            zones={zones}
            hotZoneId={pending?.kind === "survey" ? pending.zone.id : null}
            draft={zoneDraw.draft}
            lanes={lanes}
            surveys={surveys}
            onProject={onProject}
          />
        ) : null}
      </MapView>
      {/* Left rail: who is flying, then who is commanding them. */}
      <div
        style={{
          position: "absolute", top: 12, left: 12, display: "flex", flexDirection: "column",
          gap: 8,
          // Many units and several agents can outgrow the window. Scroll the rail, not the
          // map behind it.
          maxHeight: "calc(100vh - 84px)", overflowY: "auto", paddingRight: 4,
        }}
      >
        <Roster roster={roster} selected={selected} onSelect={onRosterSelect} roles={rolesBySysid} />
        <ControllerRail controllers={controllers} agents={agents} names={nameById} onTakeBack={onTakeBack} />
        <ZonesPanel
          zones={zones}
          surveys={surveys}
          drawing={drawing}
          corners={zoneDraw.draft?.length ?? 0}
          naming={zoneDraw.naming}
          onDraw={zoneDraw.start}
          onCancel={() => void zoneDraw.cancel()}
          onSave={async (name) => {
            const err = await createZone(name, zoneDraw.naming ?? []);
            if (!err) zoneDraw.done();
            return err;
          }}
          onDelete={(id) => void removeZone(id)}
        />
      </div>
      <Readout connected={connected} selectedCount={selected.size} lastVerdict={lastVerdict} />
      {/* Right rail: what needs a decision, then the vertical view the map cannot give. */}
      <div
        style={{
          position: "absolute", top: 46, right: 12, display: "flex", flexDirection: "column",
          gap: 8, alignItems: "flex-end",
          maxHeight: "calc(100vh - 118px)", overflowY: "auto", paddingLeft: 4,
        }}
      >
        <ApprovalPanel pending={pendingApprovals} onDecide={(id, d) => void decide(id, d)} />
        <Profile3D store={store} selected={selected} ownership={ownership} idBySysid={idBySysid} />
        <FlightLog orders={flightLog} />
      </div>
      <FlightBar
        disabled={selected.size === 0}
        airborne={airborneSelection}
        onTakeoff={onTakeoff}
        onSetAltitude={onSetAltitude}
        onHalt={onHalt}
        onLand={onLand}
      />
      <FormationBar disabled={selected.size === 0} onFormUp={onFormUp} />
      <VoiceBar voice={voice} />
      <MenuButton onOpen={() => menu.setOpen(true)} />
      {menu.open ? <GameMenu onClose={() => menu.setOpen(false)} /> : null}
    </main>
  );
}
