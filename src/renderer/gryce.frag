#version 300 es
precision highp float;

in vec2 vUV;
in vec4 vTint;          // per-vertex colour (the grid's per-cell highlight)
in float vNz;
uniform sampler2D uAtlas;
uniform vec4 uColor;    // a flat colour, multiplied in (white for grid text)
uniform float uSolid;   // 1 for lines: opaque, ignore the atlas
uniform float uFade;    // 1 to fade out towards the limb
out vec4 outColor;

void main() {
  if (vNz < 0.0) discard;   // the far side of the balloon
  float a = mix(texture(uAtlas, vUV).a, 1.0, uSolid);
  a *= mix(1.0, smoothstep(0.0, 0.12, vNz), uFade);
  if (a <= 0.0) discard;
  vec4 c = uColor * vTint;          // per-cell colour tinted by the draw colour
  outColor = vec4(c.rgb, c.a * a);
}
