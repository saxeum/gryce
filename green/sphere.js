/* sphere.js - the geometry of the balloon. Pure functions, no GL, no DOM.
 *
 * The balloon is a unit sphere. A point on it is named by (longitude, latitude)
 * in radians; +lon is east (screen right when looking at the view centre), +lat
 * is north (screen up). This module is the single source of truth for the
 * mapping between lon/lat and the screen, and the shader mirrors it.
 */

// (lon, lat) -> unit vector on the sphere
export function toUnit(lon, lat) {
  const cl = Math.cos(lat);
  return [cl * Math.sin(lon), Math.sin(lat), cl * Math.cos(lon)];
}

// unit vector -> { lon, lat }. The vertical axis is y.
export function fromUnit([x, y, z]) {
  return { lon: Math.atan2(x, z), lat: Math.asin(Math.max(-1, Math.min(1, y))) };
}

// The orthonormal view basis for a camera looking at (lon0, lat0):
//   f     towards the view centre (depth axis; f.z > 0 is the front hemisphere)
//   right screen right
//   up    screen up
export function viewBasis(lon0, lat0) {
  const f = toUnit(lon0, lat0);
  const right = [Math.cos(lon0), 0, -Math.sin(lon0)];
  const up = cross(f, right);
  return { f, right, up };
}

// Project a point on the sphere into view space. The result is a point on the
// unit sphere: {x, y} are the screen position in units of the balloon radius,
// {z} is depth (positive = front hemisphere, so it is visible).
export function project(lon, lat, lon0, lat0) {
  const n = toUnit(lon, lat);
  const { f, right, up } = viewBasis(lon0, lat0);
  return { x: dot(n, right), y: dot(n, up), z: dot(n, f) };
}

// Inverse of project's {x, y}: a screen position in units of the balloon radius
// (must be inside the unit disc) back to (lon, lat) on the front hemisphere.
// Returns null outside the disc.
export function unproject(x, y, lon0, lat0) {
  const r2 = x * x + y * y;
  if (r2 > 1) return null;
  const z = Math.sqrt(1 - r2);
  const { f, right, up } = viewBasis(lon0, lat0);
  const n = [
    x * right[0] + y * up[0] + z * f[0],
    x * right[1] + y * up[1] + z * f[1],
    x * right[2] + y * up[2] + z * f[2],
  ];
  return fromUnit(n);
}

// screen device px -> (lon, lat), or null if the point is off the balloon
export function screenToLonLat(px, py, w, h, radiusPx, lon0, lat0) {
  return unproject((px - w / 2) / radiusPx, (h / 2 - py) / radiusPx, lon0, lat0);
}

// is a point on the sphere facing the camera at (lon0, lat0)?
export function isVisible(lon, lat, lon0, lat0) {
  const n = toUnit(lon, lat);
  const f = toUnit(lon0, lat0);
  return dot(n, f) > 0;
}

// --- tiny vector helpers --------------------------------------------------
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

// smallest signed difference a-b, wrapped to (-pi, pi]
// A latitude or longitude in radians, written as degrees, minutes and seconds
// ("51°28'38\""). Geography spends its angles in d/m/s, and whole degrees are too
// coarse to read a heading off. Hemisphere letters for the two axes: lon is E/W,
// lat is N/S. Pure, so the formatting is testable without a camera.
export function formatAngle(rad, axis) {
  const deg = (rad * 180) / Math.PI;
  const hemi = axis === "lat" ? (deg < 0 ? "S" : "N") : deg < 0 ? "W" : "E";
  const a = Math.abs(deg);
  let d = Math.floor(a);
  let m = Math.floor((a - d) * 60);
  let sec = Math.round(((a - d) * 60 - m) * 60);
  if (sec === 60) { sec = 0; m += 1; } // rounding can carry into the minute
  if (m === 60) { m = 0; d += 1; }
  const pad = (n) => String(n).padStart(2, "0");
  return `${hemi}${d}\u00b0${pad(m)}'${pad(sec)}"`;
}

export function angleDelta(a, b) {
  let d = (a - b) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d <= -Math.PI) d += 2 * Math.PI;
  return d;
}
