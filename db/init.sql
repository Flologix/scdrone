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
  -- What it carries: camera, thermal, lidar, gripper, winch, sprayer, relay. Its roles
  -- are derived from this (packages/commands/src/roles.ts), never stored.
  loadout       TEXT[] NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Named areas tasks target (a survey flies one). Drawn by the operator; agents refer to
-- them by name and cannot create them — a zone is coordinates, and models do not author
-- coordinates. polygon is [[lat, lng], ...], at least three corners.
CREATE TABLE zones (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL UNIQUE,
  polygon     JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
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


-- Where aircraft are reached from: one row per MAVLink connection the link service
-- opens (`packages/link`) — a serial port, a UDP listener, a TCP endpoint. Kept here so
-- the Connect panel's choices survive a restart. Used by the desktop app; the Docker
-- stack relays through MAVProxy instead and leaves this empty.
CREATE TABLE links (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  uri         TEXT NOT NULL UNIQUE,
  enabled     BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- No units are seeded: an aircraft registers itself on its first heartbeat (see
-- apps/web/src/runtime.ts). The SITL stacks seed theirs from db/seed-sitl.sql.
