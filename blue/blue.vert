#version 300 es

// One point at the centre of the screen, drawn big enough to see.
// (A point is 1 pixel unless the vertex shader sets gl_PointSize.)

uniform float uPointSize;
uniform vec2 uPosition;

void main() {
    gl_PointSize = uPointSize;
    gl_Position = vec4(uPosition, 0.0, 1.0);
}
