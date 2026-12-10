# Agents and MCP

Any agent that speaks the Model Context Protocol — Claude Code, Marv, your own — can set up
and fly the fleet. It gets the same ten orders as the mouse, tools to connect radios and
check aircraft, and code-decided answers to "did it happen?".

scdrone does not contain an AI. It is an MCP server; the intelligence connects to it. That
keeps the app independent of any one model, and every agent goes through the same safety
checks you do.

## Connecting an agent

The endpoint is **`http://127.0.0.1:3210/api/mcp`** (streamable HTTP). The menu's
**Agents** page shows it with copy buttons.

**Claude Code**

```bash
claude mcp add --transport http scdrone http://127.0.0.1:3210/api/mcp
```

**Marv**, or any client configured with an `mcpServers` file (Marv's is `~/.marv/mcp.json`):

```json
{
  "mcpServers": {
    "scdrone": { "type": "http", "url": "http://127.0.0.1:3210/api/mcp" }
  }
}
```

Start a new chat after adding it, and ask the agent to call `get_fleet`.

The app must be running — the endpoint lives inside it.

## What an agent can do

Ask in plain language; the agent picks the tools.

> *"Connect the radio on USB and get the drones ready."*
> → `list_connections`, `connect` with `wait_s`, `preflight`

> *"Take the three of them up to 20 metres and orbit Aircraft 3."*
> → `takeoff`, `orbit` — each reports per-aircraft progress

| | Tools |
|---|---|
| See | `get_fleet`, `get_order` |
| Fly | `takeoff`, `land`, `halt`, `goto`, `move`, `form_up`, `orbit`, `follow`, `look_at`, `survey` |
| Set up | `list_connections`, `connect`, `disconnect`, `add_aircraft`, `rename_aircraft`, `set_loadout`, `preflight` |

Full arguments and results: [MCP tools reference](../reference/mcp-tools.md).

## What an agent cannot do

These are refused by code, whatever the agent is told:

- **Change the safety limits.** The geofence, ceiling and battery rules are yours. A model
  must not be able to loosen its own leash.
- **Break a hard limit.** An order through the ceiling or out of the geofence is refused,
  with the reason, which the agent can read and correct.
- **Fly below the battery reserve without you.** Such orders wait in your Approvals panel.
- **Take an aircraft another agent is flying.** It gets `units_held`.
- **Disconnect a link while an aircraft on it is flying** — losing the link trips the
  aircraft's failsafe; that is your call.
- **Outrank you.** Any order you give takes the aircraft back; the agent sees *superseded*.

Every agent order is in the flight log as `agent:mcp:<client name>`.

## Order progress

Orders return an `order_id` and per-aircraft progress, decided from telemetry:

`sent` → `accepted` (the autopilot acknowledged) → `arrived` — or `active` (holding an
orbit or follow), `rejected` (the autopilot refused, with its reason), `refused` (the safety
envelope), `queued` (waiting for your approval), `superseded`, `stopped`, `timeout`.

Pass `wait_s` (up to 50) to get the answer when the order finishes instead of when it is
sent. Small models in particular are bad at judging for themselves whether they reached a
goal; here they do not have to.

## Agents on other machines

By default the app only listens on this computer. To let an agent elsewhere connect:

```bash
SCDRONE_BIND=0.0.0.0 SCDRONE_MCP_TOKEN=<a long secret> ~/Applications/scdrone.AppImage
```

The agent then sends `Authorization: Bearer <secret>`. **Never expose it without a token** —
anything that can reach the endpoint can fly the aircraft.
