#version 300 es
precision highp float;

in vec2 vUV;
in float vNz;
uniform sampler2D uAtlas;
uniform vec4 uColor;
uniform float uSolid;   // 1 for lines: opaque, ignore the atlas
uniform float uFade;    // 1 to fade out towards the limb
out vec4 outColor;

void main() {
  if (vNz < 0.0) discard;   // the far side of the balloon
  float a = mix(texture(uAtlas, vUV).a, 1.0, uSolid);
  a *= mix(1.0, smoothstep(0.0, 0.12, vNz), uFade);
  if (a <= 0.0) discard;
  outColor = vec4(uColor.rgb, uColor.a * a);
}
