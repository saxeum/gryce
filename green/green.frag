#version 300 es
precision highp float;   // fragment shaders must pick a float precision

// The atlas is white text on transparent, so its alpha is the glyph coverage.
in vec2 vUV;
uniform sampler2D uAtlas;
uniform vec4 uColor;     // straight (unpremultiplied) colour
out vec4 outColor;

void main() {
  float a = texture(uAtlas, vUV).a;
  outColor = vec4(uColor.rgb, uColor.a * a);
}
