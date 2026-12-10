# Roles, zones and surveys

An SCV knows what it is for: right-click minerals and it mines, carries and returns without
being told each step. scdrone units work the same way. What a unit **carries** decides what
it **is**, and that decides what a right-click **means**.

## Loadout and roles

Each aircraft has a **loadout** — what it carries: `camera`, `thermal`, `lidar`,
`gripper`, `winch`, `sprayer`, `relay`. Set it on the **Fleet** page (click the items under
each aircraft), or an agent sets it with `set_loadout`.

Its **role** follows from the loadout and is never set by hand, so it cannot disagree
with the hardware:

| Role | Needs any of | Can |
|---|---|---|
| Surveyor (`SVY` in the roster) | camera, thermal, lidar | **survey** a zone |

More roles — courier, relay, scout — are designed for in the
[roles-and-tasks spec](../superpowers/specs/2026-12-10-roles-and-tasks.md) and not built yet.

## Zones

A **zone** is a named area on the map. Tasks target zones by name.

| Input | Does |
|---|---|
| **Z** (or **+ Draw** in the Zones panel) | start drawing |
| Left-click | place a corner |
| Backspace | remove the last corner |
| Enter | close the shape, then type its name and press Enter |
| Esc | abandon it |

The Zones panel lists them, with **×** to delete. Agents see zones in `get_fleet` — name,
centre, size, and how many lanes a survey would take — but cannot create them: a zone is
coordinates, and models do not author coordinates.

## Surveying

Select surveyors that are **already flying**, and hover inside a zone: it turns orange and
the dashed lanes they would fly appear. **Right-click** to survey it. (Without surveyors
selected, or outside a zone, right-click is still *move here*.)

- **Lanes** run along the zone's longest side, spaced from the camera footprint at the
  survey altitude (30 m unless an agent asks otherwise): 12.6 m apart at 30 m, with 70 %
  side overlap. Each unit takes a strip on its side of the zone and flies it back and forth.
- **Progress** counts lanes: *"4 of 6 lanes"*. On the map, a running survey's lanes are
  drawn solid once flown and dashed while still to fly, and the zone's row in the Zones
  panel reads *SURVEY 4/6* with a bar.
- **The job owns the lanes, not the drone.** Take a unit back, or let the battery watchdog
  land it, and its unflown lanes go to the others. A unit that finishes early takes the far
  half of whoever has the most left.
- **In the way?** Before each leg, a unit checks the waypoint *and the line to it* against
  every other aircraft. Something within the spacing floor — typically a unit you took
  back and parked on a lane — makes it **hold where it is** and say *"waiting — …"*. Move
  the other aircraft and it carries on; if the way stays blocked for 20 s it **skips that
  lane** and the order finishes as *"5 of 6 lanes flown, 1 skipped"*, with the reason.
- **Refused:** a unit on the ground (take off first — a survey never launches anything),
  a unit with no imaging sensor, a fixed-wing aircraft (turn-aware lanes are not built), a
  zone that runs outside the geofence or would need a lane above the ceiling.

**Photos are not taken yet.** The pattern is flown; triggering the camera
(`DO_SET_CAM_TRIGG_DIST`) needs a new bridge command handler. Until then, set the camera to
trigger on its own.

## Autocast

In StarCraft an autocast ability fires itself when its condition is met — a Medic heals
the wounded nearby without being told. Here it means a standing behaviour a unit carries
out without an order. Lane handover is the first; rejoining a survey after recharging, a
relay holding the mesh together and a courier returning to its depot are designed for and
not built. Whatever autocast does still goes through the one executor: audited, held to
the safety envelope, and taken back by any order of yours.
