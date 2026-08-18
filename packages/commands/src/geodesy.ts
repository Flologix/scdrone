// Spherical-earth geodesy. Accurate to ~0.5% versus WGS84 ellipsoid math, which is
// far below GPS error at the distances a drone formation spans. Ported from
// FLAI_GCS_Version/frontend/src/lib/formationPositions.ts.

const EARTH_RADIUS_M = 6_371_000;

const toRad = (deg: number): number => (deg * Math.PI) / 180;
const toDeg = (rad: number): number => (rad * 180) / Math.PI;

/** Great-circle distance in metres (haversine). */
export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

/** Initial bearing from point 1 to point 2, in degrees. 0 = north, normalised to [0, 360). */
export function getBearing(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lng2 - lng1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const deg = toDeg(Math.atan2(y, x));
  return deg < 0 ? deg + 360 : deg;
}

/** Project a point along a bearing for a distance. Returns [lat, lng]. */
export function movePoint(
  lat: number,
  lng: number,
  bearingDeg: number,
  distanceM: number,
): [number, number] {
  const phi1 = toRad(lat);
  const lambda1 = toRad(lng);
  const theta = toRad(bearingDeg);
  const delta = distanceM / EARTH_RADIUS_M;
  const phi2 = Math.asin(
    Math.sin(phi1) * Math.cos(delta) + Math.cos(phi1) * Math.sin(delta) * Math.cos(theta),
  );
  const lambda2 =
    lambda1 +
    Math.atan2(
      Math.sin(theta) * Math.sin(delta) * Math.cos(phi1),
      Math.cos(delta) - Math.sin(phi1) * Math.sin(phi2),
    );
  return [toDeg(phi2), toDeg(lambda2)];
}

/** Offset a point by metres north and metres east. Returns [lat, lng]. */
export function offsetMeters(
  lat: number,
  lng: number,
  northM: number,
  eastM: number,
): [number, number] {
  const [latN, lngN] = movePoint(lat, lng, 0, northM);
  return movePoint(latN, lngN, 90, eastM);
}
