/* blue - the smallest WebGL2 program, split across files.
 *
 *   blue.html   the page and the canvas
 *   blue.vert   vertex shader   (where the point is, how big)
 *   blue.frag   fragment shader (what colour it is)
 *   blue.js     this file: load the shaders, compile, animate
 *
 * The shaders are text files, fetched at startup. That is why this page has
 * to be served over HTTP (or opened with a file:// flag): fetch() of a local
 * file is blocked by the browser's same-origin rules.
 */

// a point shrinks from PX_MAX down to PX_MIN over SHRINK_MS, then starts again.
const PX_MIN = 1;
const PX_MAX = 512;
const SHRINK_MS = 2000;

export async function run(canvas) {
  // The square only shrinks and stays centred, so every new frame is smaller
  // than the one before and cannot paint over it: the old, larger square is
  // still on the buffer. A shrink therefore needs a clear every frame, and
  // there is no reason to keep the buffer between frames.
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("no WebGL2 context");

  // load shaders -- the whole reason the GLSL lives in its own files
  const [vertSrc, fragSrc] = await Promise.all([
    fetchText("blue.vert"),
    fetchText("blue.frag"),
  ]);

  const program = link(gl, vertSrc, fragSrc);
  gl.useProgram(program);

  canvas.width = innerWidth;
  canvas.height = innerHeight;
  gl.viewport(0, 0, canvas.width, canvas.height);

  const uPositionLoc = gl.getUniformLocation(program, "uPosition");
  const uPointSizeLoc = gl.getUniformLocation(program, "uPointSize");

  gl.clearColor(0, 0, 0, 1); // panel behind the square: black
  gl.uniform2f(uPositionLoc, 0, 0); // centre of the screen

  let t0 = performance.now();

  function frame(now) {
    // Every frame the square is smaller than the last, so it cannot cover the
    // previous one; clear the whole buffer, or we would just pile up rings of
    // once-bigger squares.
    // gl.clear(gl.COLOR_BUFFER_BIT);

    // size runs PX_MAX -> PX_MIN, then wraps back. gl_PointSize is in pixels
    // and is clamped by the driver to ALIASED_POINT_SIZE_RANGE (often 63-255,
    // 1023 here).
    const phase = ((now - t0) % SHRINK_MS) / SHRINK_MS;
    gl.uniform1f(uPointSizeLoc, PX_MAX - (PX_MAX - PX_MIN) * phase);

    gl.drawArrays(gl.POINTS, 0, 1); // one point, one square
    requestAnimationFrame(frame);
  }

  requestAnimationFrame(frame);
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
}

// compile one shader, throwing the compiler's log on failure
function compile(gl, type, source, name) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`${name}: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

// compile + link, throwing the linker's log on failure
function link(gl, vertSrc, fragSrc) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertSrc, "blue.vert"));
  gl.attachShader(
    program,
    compile(gl, gl.FRAGMENT_SHADER, fragSrc, "blue.frag"),
  );
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`link: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}
