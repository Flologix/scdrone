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
  -- MAVLink system id. The bridge addresses vehicles by this.
  sysid         INTEGER NOT NULL,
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
  issued_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX orders_issued_at_idx ON orders (issued_at DESC);

-- Two SITL copters, matching the default ArduPilot SITL sysids.
INSERT INTO units (name, vehicle_class, tier, sysid) VALUES
  ('SITL-1', 'multicopter', 'waypoint', 1),
  ('SITL-2', 'multicopter', 'waypoint', 2);
