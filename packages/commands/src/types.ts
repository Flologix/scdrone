/** Latitude/longitude in decimal degrees, WGS84. */
export type LatLng = { lat: number; lng: number };

/** Metres. */
export type Meters = number;

/** Compass bearing in degrees. 0 = north, 90 = east. Always normalised to [0, 360). */
export type Bearing = number;

/** Opaque unit identifier. A UUID in practice; never parsed. */
export type UnitId = string;

/** Opaque agent identifier. */
export type AgentId = string;

/** Opaque order identifier. */
export type OrderId = string;
