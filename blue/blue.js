/* blue - the smallest WebGL2 program, split across files.
 *
 *   blue.html   the page and the canvas
 *   blue.vert   vertex shader   (where the point is)
 *   blue.frag   fragment shader (what colour it is)
 *   blue.js     this file: load the shaders, compile, draw once
 *
 * The shaders are text files, fetched at startup. That is why this page has
 * to be served over HTTP (or opened with a file:// flag): fetch() of a local
 * file is blocked by the browser's same-origin rules.
 */

export async function run(canvas) {
    const gl = canvas.getContext('webgl2');
    if (!gl) throw new Error('no WebGL2 context');

    // load shaders -- the whole reason the GLSL lives in its own files
    const [vertSrc, fragSrc] = await Promise.all([
        fetchText('blue.vert'),
        fetchText('blue.frag'),
    ]);

    const program = link(gl, vertSrc, fragSrc);
    gl.useProgram(program);

    canvas.width = innerWidth;
    canvas.height = innerHeight;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 1);          // the rest of the canvas: black
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.POINTS, 0, 1);     // one point, one vertex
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
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertSrc, 'blue.vert'));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragSrc, 'blue.frag'));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`link: ${gl.getProgramInfoLog(program)}`);
    }
    return program;
}
