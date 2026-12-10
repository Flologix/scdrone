# Flying

The map works like a real-time strategy game: select units, then tell them where to go.

## The screen

```
┌ Units ─────────┐            [ MENU Esc ]           ┌ Elevation ────┐
│ roster, battery│                                    │ side view     │
├ Agents ────────┤                                    ├ Flight log ───┤
│ who is flying  │            the map                 │ every order   │
└────────────────┘                                    └───────────────┘
┌ Status ────────┐  ┌ voice bar: hold V to talk ──┐
│ link, selection│  [ formations ]   [ Take off · alt · Halt · Land ]
```

- **Units** (top left): every aircraft, with battery and state. Click to select;
  **Fleet** opens the setup page.
- **Agents** (under it): which AI agent is flying which aircraft, with a button to take
  them back.
- **Elevation** (top right): a side view the top-down map cannot give — drag to orbit it.
- **Approvals** (top right, when needed): orders waiting for your yes or no.
- **Flight log** (right): every order, who gave it, and what happened.
- **Status** (bottom left): whether the live telemetry feed is connected, how many units are
  selected, and the result of the last order.

## Vehicle types

scdrone flies multicopters, fixed-wing aircraft and ground vehicles (rovers, boats). Each
reports what it is, and is drawn and commanded accordingly:

| | Multicopter | Fixed-wing | Ground vehicle |
|---|---|---|---|
| On the map | chevron | swept-wing silhouette | box with a notch at the front |
| Roster tag | — | PLANE | ROVER |
| halt | stops and hovers | circles where it is (LOITER) | stops (HOLD) |
| land | lands where it is | flies home to land (RTL) | — refused |
| take off | climbs | takes off | — refused |
| form up, follow, look at | yes | — refused (it cannot stop or turn in place) | yes |
| orbit | any radius | at least 80 m | any radius |

A refused order says why, e.g. *"unsupported: Rover 21 — ground vehicles do not take off"*.
Fixed-wing and ground support is tested with emulated vehicles; flights in ArduPlane and
ArduRover simulation are next.

## Unit colours

| Colour | Means |
|---|---|
| green | armed |
| grey | disarmed, healthy |
| red | battery below the reserve, or battery unknown |
| dark grey | telemetry lost (stale) |
| amber outline | selected |

A coloured dot beside a unit means an agent is flying it.

## Controls

| Input | Does |
|---|---|
| Left-drag | select units in a box |
| Left-click | select one unit |
| Shift + left-click | add to the selection |
| Right-click | move the selection there (a ghost previews it while you hover) — or, inside a zone with surveyors selected, survey it |
| Z | draw a zone — see [Roles, zones and surveys](tasks.md) |
| Middle-drag | pan |
| Wheel | zoom |
| Ctrl + 1–9 | save the selection as a control group |
| 1–9 | recall a control group |
| Hold V | speak an order — see [Spoken orders](voice.md) |
| Esc / F10 | the menu |

A mouse is needed to fly; on a touch screen the map is view-only.

## Orders

All ten orders, from the mouse, the voice bar or an agent, are the same commands:

| Order | From the map | Does |
|---|---|---|
| **takeoff** | Take off (bottom right) | arm and climb to the altitude in the box |
| **goto** | right-click | fly to a point, keeping the group's arrangement |
| **move** | voice / agents | travel a distance on a compass bearing |
| **form_up** | formation bar | rearrange into a shape, in place |
| **halt** | Halt | stop and hold position |
| **land** | Land | land where it is |
| **orbit** | voice / agents | circle a point, evenly spaced, facing in |
| **follow** | voice / agents | keep station on another aircraft |
| **look_at** | voice / agents | turn to face a point without moving |
| **survey** | right-click in a zone | fly the zone in lanes, sharing the work — see [Roles, zones and surveys](tasks.md) |

Once the selection is airborne, **Take off** becomes **Go to alt**: the altitude box then
climbs or descends the group without moving it sideways.

### Formations

Column, Sweep, V, Arrowhead, Scattered, Grid, Diagonal left, Diagonal right, Stack.
Spacing and heading are computed for you — there is nothing to tune.

## Control groups

Select some aircraft, press **Ctrl+2**: they are group 2. Press **2** to select them again,
or say *"group two…"*. Groups last while the window is open.

## Approvals

Some orders are legal but need a human: an aircraft below the battery reserve, or an agent
commanding more aircraft at once than allowed. They wait in **Approvals** until you click
approve or refuse. A hard limit (the geofence, the ceiling, the battery floor) is never
queued — it is refused, and the reason shown. See [Safety](safety.md).

## Taking control back

The latest order to reach an aircraft owns it — so **any order you give takes it back** from
an agent. The agent's order shows as *superseded*. The **Agents** panel has a one-click
take-back (it halts the aircraft).

## Setting up

**Fleet** (from the Units panel, or Esc → Fleet & safety limits) is where configuration
lives, apart from the map on purpose:

- **Connections** — see [Connecting aircraft](connecting-aircraft.md).
- **Add an aircraft** by name and sysid (self-registration usually makes this unnecessary).
- **Aircraft list** — rename, set what each carries (its loadout, which decides its roles), or remove one that is not connected.
- **Site & safety limits** — home, geofence, ceiling, spacing, battery rules. Changes apply
  to the next order; nothing restarts.
