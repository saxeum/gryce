/* ---------------------------------------------------------------- gryce
   The smallest Bryce: a terrain heightmap, ray-marched in a shader.

   Three steps:
     1. JS makes a heightmap (a 512x512 grid of heights)
     2. upload it to the GPU as a texture
     3. a fragment shader shoots a ray through every pixel, walks it until it
        goes under the heightmap, and shades that spot

   Every reload picks a new scene: the terrain field, the sun, the camera and
   the haze are rolled at load time and folded into the heightmap and the
   shader source below. Reload for a different view.
----------------------------------------------------------------------- */

// 0. roll a scene ----------------------------------------------------------
// bounds are the interesting range for each knob, not the full legal one.
const pick = (lo, hi) => lo + Math.random() * (hi - lo);

const scene = {
  // terrain field: how the ranges are shaped and where they sit
  landFreq: pick(0.16, 0.3), // where the ranges are
  ridgeFreq: pick(0.4, 0.7), // how folded the crests are
  gritFreq: pick(1.3, 2.1), // finer crests
  offset: pick(-40, 40), // shifts the whole field -> different mountains
  relief: pick(3.5, 6.5), // peak height multiplier
  // sun: an azimuth around the horizon and an elevation above it
  sunAz: pick(0, Math.PI * 2),
  sunEl: pick(0.18, 0.55),
  // camera: eye height, distance back, and how far down it looks
  eyeY: pick(2.6, 4.4),
  eyeZ: pick(12, 19),
  look: pick(0.05, 0.28),
  // haze: distance at which the map's edge fades into the sky
  haze: pick(12, 18),
};

const SUN = [
  Math.cos(scene.sunEl) * Math.cos(scene.sunAz),
  Math.sin(scene.sunEl),
  Math.cos(scene.sunEl) * Math.sin(scene.sunAz),
].map((v) => v.toFixed(4).replace(/^(-?)0\./, "$1."));

console.log("gryce scene", scene);

// 1. the heightmap ---------------------------------------------------------
const SIZE = 512; // grid resolution
const WORLD = 16; // the grid covers 16 x 16 units of ground

const rand = (x, y) => {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
};

// smooth 2D value noise: random values on a grid, blended between
function noise(x, y) {
  const ix = Math.floor(x),
    iy = Math.floor(y);
  const fx = x - ix,
    fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx),
    uy = fy * fy * (3 - 2 * fy);
  const a = rand(ix, iy),
    b = rand(ix + 1, iy);
  const c = rand(ix, iy + 1),
    d = rand(ix + 1, iy + 1);
  return (a + (b - a) * ux) * (1 - uy) + (c + (d - c) * ux) * uy;
}

// fractal noise: add shrinking copies of itself -> hills with detail
function fbm(x, y) {
  return (
    noise(x, y) * 0.5 +
    noise(x * 2, y * 2) * 0.25 +
    noise(x * 4, y * 4) * 0.125 +
    noise(x * 8, y * 8) * 0.0625
  );
}

const heights = new Float32Array(SIZE * SIZE);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const px = (x / SIZE - 0.5) * WORLD; // pixel -> world coordinates
    const pz = (y / SIZE - 0.5) * WORLD;
    const o = scene.offset;
    const land = fbm(px * scene.landFreq + o, pz * scene.landFreq + o); // where ranges are
    const ridge = 1 - Math.abs(fbm(px * scene.ridgeFreq + o, pz * scene.ridgeFreq + o) * 2 - 1); // 1 - |2n-1| folds
    const grit = 1 - Math.abs(fbm(px * scene.gritFreq + o, pz * scene.gritFreq + o) * 2 - 1); // finer crests
    const mount = Math.max(land - 0.3, 0) / 0.7; // 0 plain, 1 range
    // fall off towards the border, so there is a plain to stand on
    const edge = Math.max(Math.abs(px), Math.abs(pz)) / (WORLD * 0.5);
    heights[y * SIZE + x] =
      (ridge ** 2.0 * mount * scene.relief + grit * mount * 0.7 + land * 0.5 - 0.5) *
      (1 - edge ** 5);
  }
}

// 2. send it to the GPU ----------------------------------------------------
const canvas = document.querySelector("canvas");
const gl = canvas.getContext("webgl2");

const VERT = `#version 300 es
// one triangle, big enough to cover the screen. no buffers needed.
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uMap;     // the heightmap
uniform vec2 uRes;          // canvas size in pixels
uniform float uWorld;       // how many units of ground the heightmap covers
out vec4 outColor;

const vec3 SUN = normalize(vec3(${SUN[0]}, ${SUN[1]}, ${SUN[2]}));  // direction of the sun

// the terrain: world position -> height
float ground(vec2 p) {
  return texture(uMap, p / uWorld + 0.5).r;
}

// walk a ray until it goes under the ground. returns the distance, or -1
float march(vec3 eye, vec3 dir) {
  float t = 0.02;
  for (int i = 0; i < 200; i++) {
    vec3 p = eye + dir * t;
    float h = ground(p.xz);
    if (p.y < h) return t;                 // hit
    t += max(0.01, (p.y - h) * 0.5);       // step by the gap above the ground
  }
  return -1.0;
}

vec3 sky(vec3 dir) {
  float up = 1.0 - exp(-3.5 * max(dir.y, 0.0));   // 0 at the horizon, 1 overhead
  return mix(vec3(1.0, 0.80, 0.55), vec3(0.12, 0.34, 0.82), up);
}

vec3 shade(vec3 p) {
  // normal from two pairs of nearby heights
  float e = 0.05;   // a bit more than one texel
  vec3 n = normalize(vec3(ground(p.xz - vec2(e, 0.0)) - ground(p.xz + vec2(e, 0.0)),
                          2.0 * e,
                          ground(p.xz - vec2(0.0, e)) - ground(p.xz + vec2(0.0, e))));
  float slope = 1.0 - n.y;                                  // 0 flat, 1 vertical
  vec3 alb = mix(vec3(0.80, 0.47, 0.27), vec3(0.34, 0.16, 0.11), slope);  // sand, rock

  // walk 24 short steps towards the sun; anything taller than the ray blocks it
  float shadow = 1.0;
  for (int i = 1; i <= 24; i++) {
    vec3 q = p + SUN * (float(i) * 0.4 + 0.3);
    shadow = min(shadow, clamp((q.y - ground(q.xz)) * 3.0, 0.0, 1.0));
  }

  float sun = max(dot(n, SUN), 0.0) * shadow;
  vec3 light = vec3(0.28, 0.38, 0.56) * 0.45 + vec3(1.0, 0.86, 0.66) * sun;
  return alb * light;
}

void main() {
  // screen pixel -> ray direction (a simple perspective camera)
  vec2 uv = (gl_FragCoord.xy * 2.0 - uRes) / uRes.y;
  vec3 eye = vec3(0.0, ${scene.eyeY.toFixed(2)}, ${scene.eyeZ.toFixed(2)});
  vec3 dir = normalize(vec3(uv.x, uv.y - ${scene.look.toFixed(2)}, -1.5));

  float t = march(eye, dir);
  vec3 col = sky(dir);                                  // nothing hit: sky
  if (t > 0.0) {
    col = shade(eye + dir * t);
    col = mix(col, sky(dir), smoothstep(${scene.haze.toFixed(1)}, ${(scene.haze * 1.85).toFixed(1)}, t)); // haze hides the map's edge
  }
  outColor = vec4(pow(col, vec3(0.4545)), 1.0);          // gamma
}`;

function compile(type, source) {
  const s = gl.createShader(type);
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
    throw gl.getShaderInfoLog(s);
  return s;
}

const program = gl.createProgram();
gl.attachShader(program, compile(gl.VERTEX_SHADER, VERT));
gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAG));
gl.linkProgram(program);
gl.useProgram(program);

const texture = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, texture);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texImage2D(
  gl.TEXTURE_2D,
  0,
  gl.R16F,
  SIZE,
  SIZE,
  0,
  gl.RED,
  gl.FLOAT,
  heights,
);

// 3. draw ------------------------------------------------------------------
const uMap = gl.getUniformLocation(program, "uMap");
const uRes = gl.getUniformLocation(program, "uRes");
const uWorld = gl.getUniformLocation(program, "uWorld");

function draw() {
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.uniform1i(uMap, 0);
  gl.uniform2f(uRes, canvas.width, canvas.height);
  gl.uniform1f(uWorld, WORLD);
  gl.drawArrays(gl.TRIANGLES, 0, 3); // one draw call for the whole image
}

addEventListener("resize", draw);
draw();
