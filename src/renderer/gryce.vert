#version 300 es
// A point on the balloon: (longitude, latitude) in radians, projected
// orthographically. The view is centred on (uLon0, uLat0); we rotate the sphere
// so that point faces the camera and drop the depth, so the visible surface is
// exactly the front hemisphere and the silhouette is a circle of radius
// uRadius * uZoom.

in vec2 aLonLat;   // (longitude, latitude), radians
in vec2 aUV;       // atlas uv; line vertices point at a solid white cell
in vec4 aTint;     // per-vertex colour; the grid's per-cell highlight
uniform float uLon0;
uniform float uLat0;
uniform float uRadius;   // balloon size: screen px per radian at zoom 1
uniform float uZoom;
uniform vec2 uRes;
out vec2 vUV;
out vec4 vTint;
out float vNz;     // view-space depth: > 0 is the front hemisphere

void main() {
  float cl = cos(aLonLat.y);
  vec3 n = vec3(cl * sin(aLonLat.x), sin(aLonLat.y), cl * cos(aLonLat.x));

  // view basis: f towards the view centre, rr screen-right, up screen-up
  float cl0 = cos(uLat0);
  vec3 f = vec3(cl0 * sin(uLon0), sin(uLat0), cl0 * cos(uLon0));
  vec3 rr = vec3(cos(uLon0), 0.0, -sin(uLon0));
  vec3 up = cross(f, rr);

  vec3 P = vec3(dot(n, rr), dot(n, up), dot(n, f));
  vec2 screen = (uZoom * uRadius) * P.xy;   // orthographic projection
  gl_Position = vec4(screen * 2.0 / uRes, 0.0, 1.0);
  vUV = aUV;
  vTint = aTint;
  vNz = P.z;
}
