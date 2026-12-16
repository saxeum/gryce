#version 300 es
// A glyph quad, wrapped onto a sphere and projected.
//
// aPos is the page position in pixels, measured from the centre of the canvas
// and *not* yet zoomed; aUV is where to read the glyph in the atlas. The page
// is bent onto a unit sphere: x becomes longitude, y latitude, scaled by
// uKappa (1/radius). A perspective camera on the +z axis looks down -z. With
// uCamZ set as in green.js, the centre of the page is 1:1 with screen pixels,
// so uZoom alone changes the text size.

in vec2 aPos;   // page position, pixels, centred, unzoomed
in vec2 aUV;    // atlas uv
uniform float uZoom;
uniform float uKappa;   // 1 / radius, in 1/px
uniform float uCamZ;    // camera distance in sphere radii
uniform float uFocal;   // tan(fov/2)
uniform float uAspect;  // width / height
out vec2 vUV;

void main() {
  vec2 l = aPos * uZoom;
  float phi = l.x * uKappa;         // longitude from x
  float psi = -l.y * uKappa;        // latitude from y (negated: page y goes down)
  float cp = cos(psi);
  vec3 V = vec3(sin(phi) * cp, sin(psi), cos(phi) * cp);   // on the sphere
  float depth = uCamZ - V.z;                               // distance along the view axis
  vec2 ndc = vec2(V.x / (depth * uFocal * uAspect), V.y / (depth * uFocal));
  gl_Position = vec4(ndc, 0.0, 1.0);
  vUV = aUV;
}
