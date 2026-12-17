#version 300 es
// A point on the curved sheet: (u, v) in radians -- arc length across, height.
// The sheet curves horizontally with curvature uCurv (= 1/radius); vertical is
// linear, so a row is the same height everywhere and travel is unbounded.
//
//   screen-x = sin(uCurv * (u - uLon0)) / uCurv     (flat as uCurv -> 0)
//   depth    = cos(uCurv * (u - uLon0))             (> 0 is the near face)
//   screen-y = v - uLat0
//
// This mirrors surface.js (project()); keep the two in step.

in vec2 aLonLat;   // (u, v), radians
in vec2 aUV;       // atlas uv; line vertices point at a solid white cell
in vec4 aTint;     // per-vertex colour; the grid's per-cell highlight
uniform float uLon0;    // view centre across the sheet (arc radians)
uniform float uLat0;    // view centre up the sheet (radians)
uniform float uRadius;  // sheet scale: screen px per radian at zoom 1
uniform float uZoom;
uniform float uCurv;    // curvature k = 1/radius, > 0 (small = nearly flat)
uniform vec2 uRes;
out vec2 vUV;
out vec4 vTint;
out float vNz;     // view-space depth: > 0 is the near face, so visible

void main() {
  float d = aLonLat.x - uLon0;
  float x = sin(uCurv * d) / uCurv;   // horizontal: wrapped by curvature
  float y = aLonLat.y - uLat0;        // vertical: linear, no pole
  float z = cos(uCurv * d);           // depth

  vec2 screen = (uZoom * uRadius) * vec2(x, y);
  gl_Position = vec4(screen * 2.0 / uRes, 0.0, 1.0);
  vUV = aUV;
  vTint = aTint;
  vNz = z;
}
