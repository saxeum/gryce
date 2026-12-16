#version 300 es

// One point at the centre of the screen, drawn big enough to see.
// (A point is 1 pixel unless the vertex shader sets gl_PointSize.)
void main() {
    gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
    gl_PointSize = 150.0;
}
