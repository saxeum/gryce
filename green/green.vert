#version 300 es
// A glyph quad, wrapped onto a sphere and projected.
//
// aPos is the page position in pixels, measured from the centre of the canvas
// and *not* zoomed. The page is bent onto a sphere of radius uRadius (pixels):
// x becomes longitude, y latitude. A camera sits on the +z axis at
// uCamZ = R + focal (uFocal pixels) looking at the sphere, and projects with
// that focal length, so the view centre stays 1:1 with screen pixels.
//
// uRadius is passed in already scaled by zoom, so the curvature is relative to
// the text size: zooming magnifies the text and its bend together, and the
// text never changes shape as you zoom.

in vec2 aPos;    // page position, pixels, centred, unzoomed
in vec2 aUV;     // atlas uv
uniform float uZoom;    // text size multiplier
uniform vec2 uPan;      // page-space pan, in unzoomed page pixels
uniform vec2 uAnchor;   // page px that zoom grows from (text top-left)
uniform float uRadius;  // sphere radius in pixels, pre-scaled by zoom
uniform float uCamZ;    // camera distance from the sphere centre, pixels
uniform float uFocal;   // focal length in pixels
uniform vec2 uRes;      // canvas size in pixels
out vec2 vUV;

void main() {
  // pan, then zoom about the anchor so the text grows in place rather than
  // sliding off the top-left corner
  vec2 q = aPos + uPan;
  vec2 l = uAnchor + (q - uAnchor) * uZoom;
  // keep the angle short of the pole: past 90 deg the far side of the sphere
  // swings into view, which reads as upside-down, mirrored text
  const float MAX_ANGLE = 1.35;      // ~77 deg
  float phi = clamp(l.x / uRadius, -MAX_ANGLE, MAX_ANGLE);   // longitude
  float psi = clamp(-l.y / uRadius, -MAX_ANGLE, MAX_ANGLE);  // latitude
  float cp = cos(psi);
  vec3 V = uRadius * vec3(sin(phi) * cp, sin(psi), cos(phi) * cp);  // on the sphere
  float depth = uCamZ - V.z;                                        // towards the camera
  vec2 screen = uFocal * V.xy / depth;   // perspective projection, pixels
  vec2 ndc = screen * 2.0 / uRes;        // pixels -> clip space
  gl_Position = vec4(ndc, 0.0, 1.0);
  vUV = aUV;
}
