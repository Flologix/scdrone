# Safety

> scdrone is experimental and tested against simulated aircraft only. It is a supervisory
> layer, not a replacement for the autopilot's own protections — configure those first.

Every order, whoever gives it — you, your voice, an agent — passes the same checks before
anything is sent. They are code, not instructions to a model: a confused agent can propose
anything, but it cannot make a bad order pass.

## The envelope

Set under **Fleet → Site & safety limits**. Changes apply to the next order.

| Limit | Default | What it stops |
|---|---|---|
| Home | ArduPilot SITL's site | the centre of the geofence |
| Geofence radius | 1000 m | sending anything further than this from home |
| Altitude ceiling | 120 m | commanding any aircraft above it |
| Altitude floor | 0 m | commanding any aircraft below it |
| Minimum spacing | 5 m | orders that would put two aircraft closer, measured in 3D |
| Battery reserve | 20 % | flights below it go to Approvals |
| Battery hard floor | 5 % | below it, only land and halt — and it cannot be approved |
| Max units per agent | 12 | larger agent orders go to Approvals (pilots are exempt) |

### Hard limits and approvals

- **Hard limits** — geofence, ceiling, floor, spacing, the battery floor — bind everyone,
  including you. The order is refused with the reason. There is no override button.
- **Authority limits** — the battery reserve, the agent unit cap — are judgement calls.
  The order waits in **Approvals**; approving it is you granting that authority.

**Land and halt are always allowed**, whatever the battery, and outside the geofence too —
they do not move an aircraft sideways, so refusing them could only keep it out there.
Halt also ignores spacing (stopping never brings anything closer). Land keeps it:
descending onto a parked aircraft is the collision the rule exists for.

## The battery watchdog

The envelope sees the battery when an order is given. An orbit started at 25 % would
otherwise fly on through zero. So every half second scdrone checks each aircraft it is
flying, and **lands any airborne aircraft below the reserve**:

- It takes the aircraft from whoever was flying it, and the agent sees why
  (`battery_watchdog: Aircraft 2 at 13%, reserve is 20% — landing`).
- If another aircraft is parked or flying below it, it first moves to the nearest clear
  spot, then lands.
- An order you approved below the reserve is left alone — until the hard floor, where
  nothing is exempt.
- It does not touch an aircraft in a manual mode (someone on a radio has it), one already
  landing or returning home, or one whose battery or telemetry it cannot read.

Its landings are in the flight log as **WATCHDOG**.

## Link loss

If an aircraft stops reporting for 3 seconds it is marked stale: new orders for it are
refused rather than planned against where it used to be, and its orders' clocks pause. When
it comes back, orders resume.

What the **aircraft** does meanwhile is up to its autopilot — see below.

## The autopilot's own failsafes

scdrone cannot help an aircraft it cannot reach. Before any real flight, set these on every
aircraft (Mission Planner or QGroundControl):

| Parameter | Set to | Why |
|---|---|---|
| `FS_GCS_ENABLE` | 1 (RTL) or 5 (Land) | what to do when the ground station link is lost — including when you **exit scdrone** |
| `BATT_FS_LOW_ACT` | 2 (RTL) or 1 (Land) | the autopilot's own low-battery action |
| `BATT_LOW_VOLT` / `BATT_LOW_MAH` | per your battery | when that triggers |
| `FENCE_ENABLE` | 1 | the autopilot's own geofence, independent of scdrone's |
| `SYSID_THISMAV` | unique per aircraft | see [Connecting aircraft](connecting-aircraft.md) |

The preflight check (`node scripts/link-check.mjs`, or an agent's `preflight` tool) checks
telemetry, GPS, EKF, the autopilot's pre-arm verdict, battery and geofence before you fly.

## Exiting the app

Esc → **Exit app** asks first, and names any aircraft still in the air: exiting ends
scdrone's link to them, and each then does what `FS_GCS_ENABLE` says.

## Known limits

- An aircraft outside the geofence with another parked directly below it cannot be moved
  aside to land (that move would leave the fence); its landing is refused and retried.
- The watchdog's move aside checks where it ends, not the path there — at most 30 m, at the
  aircraft's own altitude.
- Predicted collisions are warnings, not refusals: straight-line prediction over turning
  aircraft gives false alarms.
- In orbit transitions, aircraft are assigned ring slots in order, not by nearest position,
  so from some arrangements their paths cross (seen once in SITL at 1.5 m).
