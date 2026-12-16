#version 300 es
// A glyph quad, wrapped onto a sphere and projected.
//
// aPos is the page position in pixels, measured from the centre of the canvas
// and *not* zoomed. The page is bent onto a sphere of radius uRadius (pixels):
// x becomes longitude, y latitude. A camera sits on the +z axis at uCamZ = R +
// focal (uFocal pixels), looking at the sphere, and projects with that focal
// length. Because the camera is far from the surface relative to the visible
// patch, the centre of the page stays 1:1 with screen pixels and glyphs hardly
// distort; uRadius alone sets the curvature, uZoom the size.

in vec2 aPos;    // page position, pixels, centred, unzoomed
in vec2 aUV;     // atlas uv
uniform float uZoom;
uniform vec2 uAnchor;   // page px the zoom grows from (text top-left)
uniform float uRadius;  // sphere radius in pixels (1 / curvature)
uniform float uCamZ;    // camera distance from the sphere centre, pixels
uniform float uFocal;   // focal length in pixels
uniform vec2 uRes;      // canvas size in pixels
out vec2 vUV;

void main() {
  vec2 l = uAnchor + (aPos - uAnchor) * uZoom;
  float phi = l.x / uRadius;         // longitude from x
  float psi = -l.y / uRadius;        // latitude from y (page y is down)
  float cp = cos(psi);
  vec3 V = uRadius * vec3(sin(phi) * cp, sin(psi), cos(phi) * cp);  // page, on the sphere
  float depth = uCamZ - V.z;                                        // towards the camera
  vec2 screen = uFocal * V.xy / depth;   // perspective projection, pixels
  vec2 ndc = screen * 2.0 / uRes;        // pixels -> clip space
  gl_Position = vec4(ndc, 0.0, 1.0);
  vUV = aUV;
}
