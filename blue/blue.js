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

// a point grows from PX_MIN to PX_MAX over GROW_MS, then starts again.
const PX_MIN = 1;
const PX_MAX = 512;
const GROW_MS = 2000;

export async function run(canvas) {
  // The square only grows and stays centred, so a bigger frame paints over the
  // smaller one below it -- growing needs no clear. The one exception is the
  // loop wrap (see frame()), where a clear erases the largest square. Keep the
  // buffer between frames so the background is not redrawn every tick.
  const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true });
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
  let phase = 0;

  function frame(now) {
    // A bigger square paints over the smaller one before it, so growing needs
    // no clear: the last draw is covered by this one. The only thing that does
    // need erasing is the loop wrap, where the size snaps back to PX_MIN -- a
    // 1px square cannot paint over the 512px one still on the buffer. Clear
    // just on the wrap, not every frame.
    const next = ((now - t0) % GROW_MS) / GROW_MS;
    if (next < phase) gl.clear(gl.COLOR_BUFFER_BIT);
    phase = next;

    // gl_PointSize is in pixels and is clamped by the driver to
    // ALIASED_POINT_SIZE_RANGE (often 63-255, 1023 here).
    gl.uniform1f(uPointSizeLoc, PX_MIN + (PX_MAX - PX_MIN) * phase);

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
