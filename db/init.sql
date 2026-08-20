-- scdrone schema. Pre-release: this file is rebased, never migrated.

CREATE TABLE units (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL UNIQUE,
  vehicle_class TEXT NOT NULL DEFAULT 'multicopter'
                CHECK (vehicle_class IN ('multicopter','rover','fixed_wing')),
  -- How this unit accepts orders. 'waypoint' units need plan() to resolve
  -- intent into coordinates; 'intent' units resolve it themselves onboard.
  tier          TEXT NOT NULL DEFAULT 'waypoint'
                CHECK (tier IN ('waypoint','intent')),
  -- Verbs an 'intent' unit accepts directly. Empty for 'waypoint' units.
  intent_verbs  TEXT[] NOT NULL DEFAULT '{}',
  -- MAVLink system id. The bridge addresses vehicles by this, so it must be unique:
  -- two rows sharing one would both receive that aircraft's telemetry, and commands for
  -- either would fly the same machine. Range is MAVLink's own, 1-255.
  sysid         INTEGER NOT NULL UNIQUE CHECK (sysid BETWEEN 1 AND 255),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Audit log. Approve-by-exception needs a record of what was approved, what
-- auto-passed, and what each agent actually did. Also the primary tool for
-- answering "why did it do that".
CREATE TABLE orders (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  command      JSONB NOT NULL,
  issued_by    JSONB NOT NULL,
  verdict      TEXT NOT NULL CHECK (verdict IN ('pass','violate','exceeds-authority')),
  violations   JSONB NOT NULL DEFAULT '[]',
  targets      JSONB NOT NULL DEFAULT '[]',
  dispatched   BOOLEAN NOT NULL DEFAULT false,
  -- The approval queue. Null for orders that never needed approval; 'pending' the moment
  -- an order comes back exceeds-authority. The audit log IS the queue, so an approval
  -- cannot happen without being recorded.
  approval     TEXT CHECK (approval IN ('pending','approved','refused')),
  issued_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX orders_issued_at_idx ON orders (issued_at DESC);
CREATE INDEX orders_pending_approval_idx ON orders (issued_at DESC) WHERE approval = 'pending';

-- The safety envelope for this site.
--
-- One row, ever. It lives in the database rather than the environment because a flying
-- site is a property of where you are standing, not of how the process was launched —
-- moving to a new field should not mean editing a dotfile and restarting three services.
--
-- Agents cannot reach this table. Changing it is an operator act, and the limits still
-- apply identically to every order whatever issued it.
CREATE TABLE site_config (
  id                  BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  home_lat            DOUBLE PRECISION NOT NULL,
  home_lng            DOUBLE PRECISION NOT NULL,
  geofence_radius_m   DOUBLE PRECISION NOT NULL CHECK (geofence_radius_m > 0),
  alt_ceiling_m       DOUBLE PRECISION NOT NULL CHECK (alt_ceiling_m > 0),
  alt_floor_m         DOUBLE PRECISION NOT NULL,
  min_spacing_m       DOUBLE PRECISION NOT NULL CHECK (min_spacing_m >= 0),
  battery_reserve_pct DOUBLE PRECISION NOT NULL CHECK (battery_reserve_pct BETWEEN 0 AND 100),
  -- Beneath the reserve, and unapprovable. See Envelope.batteryFloorPct.
  battery_floor_pct   DOUBLE PRECISION NOT NULL CHECK (battery_floor_pct BETWEEN 0 AND 100),
  max_units_per_agent INTEGER NOT NULL CHECK (max_units_per_agent > 0),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (battery_floor_pct <= battery_reserve_pct)
);

-- Seeded at CMAC, the ArduPilot SITL default, with conservative civilian limits.
INSERT INTO site_config
  (home_lat, home_lng, geofence_radius_m, alt_ceiling_m, alt_floor_m,
   min_spacing_m, battery_reserve_pct, battery_floor_pct, max_units_per_agent)
VALUES (-35.363262, 149.165237, 1000, 120, 0, 5, 20, 5, 12);

-- Delegations. `unit_ids` is the fleet the agent owns; ownership is exclusive and is
-- re-claimed from these rows when the commander restarts.
CREATE TABLE agents (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  unit_ids   UUID[] NOT NULL,
  objective  TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('active','satisfied','error','ended')),
  -- Why it ended or errored, shown to the operator. Null while active.
  detail     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only active agents hold units, so only they are rehydrated on restart.
CREATE INDEX agents_active_idx ON agents (state) WHERE state = 'active';

-- Every turn an agent takes, including the ones that decided to do nothing.
--
-- `orders` records what was *done*; this records what was *considered*. The difference is
-- the interesting half: a turn that woke, looked, and correctly declined to act leaves no
-- order behind, and without this row there is no evidence it happened at all. That makes
-- this the table to mine when asking why an agent behaved the way it did, and the input
-- to any later work on objectives or prompting.
CREATE TABLE agent_turns (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id   UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  -- The event that woke it, as an event key: "arrived:u-1".
  woken_by   TEXT NOT NULL,
  -- Order signatures issued this turn. Empty when the agent chose not to act.
  order_keys TEXT[] NOT NULL DEFAULT '{}',
  -- State the turn concluded in: active, satisfied, error, ended.
  state      TEXT NOT NULL,
  -- The turn's own account of itself, shown to the operator.
  notes      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX agent_turns_agent_idx ON agent_turns (agent_id, created_at DESC);

-- Four SITL copters. `scripts/sitl-up.sh 4` starts one simulator per sysid; running
-- fewer simply leaves the extra rows without telemetry, which the world snapshot handles.
INSERT INTO units (name, vehicle_class, tier, sysid)
SELECT 'SITL-' || i, 'multicopter', 'waypoint', i FROM generate_series(1, 8) AS i;
