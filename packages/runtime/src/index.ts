// The public surface of @scdrone/runtime — everything that touches the world.
//
// The split from @scdrone/commands is the point: that package is pure and has zero
// dependencies; this one owns MQTT, Postgres, and the clock.

export { readConfig, type Config } from "./config.js";
export { loadEnvelope, loadSiteEnvelope, toEnvelope, updateSite, type SitePatch } from "./site.js";
export { getPool, closePool, type Db } from "./db.js";
// Moved to @scdrone/commands: it is pure, and the browser needs it without dragging
// pg along. Re-exported here so server-side callers keep one import site.
export { parseTelemetry, type TelemetrySample } from "@scdrone/commands";
export { TelemetryCache } from "./telemetryCache.js";
export { buildWorldState, DEFAULT_STALE_MS } from "./worldSnapshot.js";
export {
  commandTopic,
  deleteUnit,
  insertUnit,
  loadUnits,
  rowToUnitRecord,
  telemetryTopic,
  UnitConflict,
  updateUnit,
  type NewUnit,
  type UnitRecord,
  type UnitRow,
} from "./registry.js";
export { connect, createPublisher, type MqttLike, type Publisher } from "./mqttClient.js";
export { dispatch, type DispatchConfig, type DispatchResult } from "./dispatch.js";
export { executeOrder, type ExecuteDeps, type ExecuteResult } from "./execute.js";
export {
  loadPendingOrder, loadPendingOrders, loadRecentOrders, orderLogRow, setApproval, writeOrder,
  type LoggedOrder, type OrderRow, type PendingOrder,
} from "./orders.js";
export { Fleet, UnitsHeld, type FleetDeps, type OrderEvent, type OrderStatus, type UnitProgress } from "./fleet.js";
export { goalReached, TERMINAL, type UnitState } from "./progress.js";
export {
  addLink, deleteLink, desiredLinks, loadLinks, setLinkEnabled, LINK_TOPICS, type LinkRow,
} from "./links.js";
export { deleteZone, insertZone, loadZones, parsePolygon, rowToZone, ZoneInvalid } from "./zones.js";
export { SCHEMA_UPGRADES, upgradeSchema } from "./schema.js";
export { preflight, PREFLIGHT_STALE_MS, type Preflight, type PreflightCheck } from "./preflight.js";
