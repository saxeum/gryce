# gryce

The smallest version of the Bryce idea: a fractal heightmap, ray-marched in a
fragment shader. 175 lines across `index.html` (the page) and `main.js`
(all the code), no dependencies, no build step.

Open `index.html` in any WebGL2 browser.

![gryce](preview.png)

---

## The whole pipeline

```
JS:   noise(x,y) -> fbm(x,y) -> heights[512][512]
      |
      v  gl.texImage2D  (one float per texel)
GPU:  a texture of heights
      |
      v  one fragment shader, one draw call
      for each pixel: make a ray, walk it until it goes under the height,
                      shade that point, write the colour
```

There is no mesh, no camera matrix, no depth buffer, no render pass. The
"geometry" is a function `ground(x, z)` and the renderer is a loop.

## The shader, function by function

| function | what it does |
| --- | --- |
| `ground(xz)` | world position -> height. One texture lookup. |
| `march(eye, dir)` | step along the ray while it is above `ground`. Step size = half the gap above the ground, so flat ground is cheap and the approach to a surface is fine. Returns the distance, or `-1` if it never hits. |
| `sky(dir)` | a two-colour vertical gradient. Also used as the haze colour. |
| `shade(p)` | normal from four nearby heights (the slope of the heightmap), sand on flats, rock on slopes, sun light + 24-step shadow ray + a little blue sky ambient. |
| `main()` | pixel -> ray -> `march` -> `sky` or `shade` + haze -> gamma. |

## Knobs

| what | where |
| --- | --- |
| map size / world size | `SIZE`, `WORLD` (top of the script) |
| terrain shape | the loop at `// 1. the heightmap`: `land`, `ridge`, `grit`, `mount`, `edge` |
| sun direction | `SUN` in the shader |
| camera | `eye` and `dir` in `main()` |
| colours | two `vec3`s in `shade()`, two in `sky()` |
| haze distance | `smoothstep(14.0, 26.0, t)` in `main()` |

## Adding the next features

**Water.** Intersect a horizontal plane as well as the heightfield and take
whichever is nearer, then colour it by depth:

```glsl
float tw = (0.0 - eye.y) / dir.y;                 // plane at y = 0
if (tw > 0.0 && (t < 0.0 || tw < t)) {
  col = water(eye + dir * tw);                    // mix sky reflection with depth colour
}
```

**Clouds.** In `sky()`, project the direction onto a plane and noise it:

```glsl
vec2 p = dir.xz / max(dir.y, 0.05) * 1.5 + vec2(time);
float c = smoothstep(0.45, 0.7, fbm(p));
return mix(gradient, vec3(1.0), c * 0.8);
```

**Erosion.** Before the upload, run droplet erosion on the `heights` array.
Nothing downstream changes.

**Rock strata.** Add one line to the albedo in `shade()`:

```glsl
alb *= 1.0 + 0.15 * sin(p.y * 9.0);
```

**Sliders.** One `uniform float` per knob, one `<input type=range>` per knob,
one `gl.uniform1f` in `draw()`, and `draw()` on `input`.

**Presets.** An object of numbers per look, applied to the uniforms. (This is
how the bigger version in `../bryce/` is organised.)

## Known shortcuts

- No water, clouds, or objects.
- The camera is a constant, not a matrix.
- Shadows are a fixed 24-sample walk, not a real trace, so they are approximate.
- The heightmap's border fades to 0, which is what makes the map look like it
  continues; the haze hides the seam.
