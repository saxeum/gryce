#version 300 es
precision highp float;   // fragment shaders must pick a float precision

out vec4 outColor;

void main() {
    outColor = vec4(0.0, 0.0, 1.0, 1.0);   // blue
}
