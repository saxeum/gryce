#version 300 es
// One glyph quad: a pixel-space rectangle plus where to read it in the atlas.
// Positions are in device pixels, origin top-left; we flip y on the way out.
in vec2 aPos;
in vec2 aUV;
uniform vec2 uRes;     // canvas size in device pixels
out vec2 vUV;
void main() {
  vec2 p = aPos / uRes * 2.0 - 1.0;    // [0,res] -> [-1,1]
  gl_Position = vec4(p.x, -p.y, 0.0, 1.0);
  vUV = aUV;
}
