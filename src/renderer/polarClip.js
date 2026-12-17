/* polarClip.js - lay the clipboard text around the north pole of the balloon,
 * scaled down, so a copy you just yanked can be previewed as a small polar cap.
 *
 * This is pure geometry: given the text, it returns the lon/lat of every glyph
 * and the angular radius of the cap they fill. Nothing here draws or reads the
 * DOM, so the layout is testable on its own.
 *
 * A line of text becomes a circle of latitude: the first line on the innermost
 * ring, each later line further from the pole. `scale` shrinks the whole cap,
 * so a long clipboard stays a small patch at the top of the balloon. The rings
 * are drawn on the real sphere, so the existing glyph pipeline needs only the
 * resulting lon/lat.
 */


const DEG = Math.PI / 180;

export const POLAR = {
  scaleMin: 0.15,
  scaleMax: 1.0,
  scaleStep: 1.25,
  default: 0.55,
  // the angular radius of the cap at full scale: how far from the pole the text
  // reaches before it is scaled down
  capDeg: 42,
  lineDeg: 6, // how far apart neighbouring lines sit
};

export const clampScale = (s) => Math.max(POLAR.scaleMin, Math.min(POLAR.scaleMax, s));
export const stepScale = (s, dir) => clampScale(s * (dir > 0 ? POLAR.scaleStep : 1 / POLAR.scaleStep));

export function clipLines(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
}

// Where the clipboard patch is anchored on the sheet. The old sphere hung it
// off the north pole; a sheet has no pole, so it sits at a fixed comfortable
// latitude and the caller passes the current view longitude (see gryce.js).
export const CAP_LAT = 0.6;
export const poleLat = () => CAP_LAT;

// Place one line's characters around the pole as a parallel of latitude: a real
// circle on the balloon at a fixed latitude, with the characters spread evenly
// around it. (A small circle *centred* on the pole would wrap over the far side
// near a near-pole latitude and has no defined meridian at the pole itself; a
// parallel is the well-behaved reading of "text around the pole".)
export function ring(poleLon, lat, chars) {
  const n = chars.length;
  if (n === 0) return [];
  if (n === 1) return [{ ch: chars[0], lon: poleLon, lat }];
  return chars.map((ch, i) => ({
    ch,
    lon: poleLon + (i / n) * Math.PI * 2,
    lat,
  }));
}

// The whole cap: every glyph's lon/lat, plus the angular radius it fills. `scale`
// shrinks the ring radii; each line sits POLAR.lineDeg further out than the last.
export function layout(text, { scale = POLAR.default, poleLon = 0, poleLat: pl = poleLat() } = {}) {
  const lines = clipLines(text);
  const s = clampScale(scale);
  const glyphs = [];
  const n = lines.length;
  lines.forEach((line, li) => {
    // the last line is the outermost ring (capDeg); earlier lines sit closer to
    // the pole, so reading runs from the pole outward
    const dist = (POLAR.capDeg - (n - 1 - li) * POLAR.lineDeg) * s;
    if (dist <= 0) return; // out of rings; the rest would sit on the pole
    glyphs.push(...ring(poleLon, pl - dist * DEG, [...line]));
  });
  return { glyphs, capDeg: POLAR.capDeg * s, lines: lines.length, scale: s };
}
