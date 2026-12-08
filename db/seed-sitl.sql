-- SITL copters, named for the simulators that fly them. Loaded after init.sql by the
-- Docker stack and dev-up.sh — not by the desktop app, where a real aircraft on sysid 1
-- must not turn up calling itself SITL-1.
--
-- `scripts/sitl-up.sh 4` starts one simulator per sysid; running fewer simply leaves the
-- extra rows without telemetry, which the world snapshot handles.
INSERT INTO units (name, vehicle_class, tier, sysid)
SELECT 'SITL-' || i, 'multicopter', 'waypoint', i FROM generate_series(1, 8) AS i;
