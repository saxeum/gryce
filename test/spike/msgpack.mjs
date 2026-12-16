/* A minimal msgpack codec, hand-rolled, for the spike. This is the throwaway
 * candidate for "no dependency": encode/decode just the subset Neovim's
 * msgpack-RPC uses -- nil, bool, int (all widths), float64, str, bin, array,
 * map (both fix and 16/32). Not a general library; deliberately small so we can
 * judge the hand-rolled option honestly against @msgpack/msgpack.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encode(v) {
  const out = [];
  pack(v, out);
  return concat(out);
}

function concat(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const b = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { b.set(c, o); o += c.length; }
  return b;
}

function u16(n) { return new Uint8Array([(n >> 8) & 0xff, n & 0xff]); }
function u32(n) { return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]); }
// msgpack integers are big-endian. 64-bit holds unsigned 32..2^64-1 and signed
// < -2^31; the shorter widths cover the rest (see the number branch below).
function u64(n) {
  let v = BigInt.asUintN(64, BigInt(n));
  const b = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) { b[i] = Number(v & 0xffn); v >>= 8n; }
  return b;
}
function i64(n) {
  let v = BigInt.asIntN(64, BigInt(n));
  const b = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) { b[i] = Number(v & 0xffn); v >>= 8n; }
  return b;
}

function pack(v, out) {
  if (v === null || v === undefined) return out.push(new Uint8Array([0xc0]));
  if (v === false) return out.push(new Uint8Array([0xc2]));
  if (v === true) return out.push(new Uint8Array([0xc3]));
  if (typeof v === "number") {
    if (!Number.isInteger(v)) { // float64
      const b = new Uint8Array(9); b[0] = 0xcb; new DataView(b.buffer).setFloat64(1, v); return out.push(b);
    }
    if (v >= 0) { // unsigned, canonical width
      if (v < 128) return out.push(new Uint8Array([v]));
      if (v < 256) return out.push(new Uint8Array([0xcc, v]));
      if (v < 65536) return out.push(new Uint8Array([0xcd]), u16(v));
      if (v < 4294967296) return out.push(new Uint8Array([0xce]), u32(v));
      out.push(new Uint8Array([0xcf])); return out.push(u64(v));  // uint64
    }
    if (v >= -32) return out.push(new Uint8Array([0xe0 | (v + 32)]));
    if (v >= -128) return out.push(new Uint8Array([0xd0, v & 0xff]));
    if (v >= -32768) return out.push(new Uint8Array([0xd1]), u16(v & 0xffff));
    if (v >= -2147483648) { out.push(new Uint8Array([0xd2])); return out.push(u32(v >>> 0)); }
    out.push(new Uint8Array([0xd3])); return out.push(i64(v));       // int64
  }
  if (typeof v === "bigint") { out.push(new Uint8Array([0xd3])); return out.push(i64(v)); }
  if (typeof v === "string") {
    const b = enc.encode(v);
    if (b.length < 32) out.push(new Uint8Array([0xa0 | b.length]));
    else if (b.length < 256) out.push(new Uint8Array([0xd9, b.length]));
    else if (b.length < 65536) out.push(new Uint8Array([0xda]), u16(b.length));
    else out.push(new Uint8Array([0xdb]), u32(b.length));
    return out.push(b);
  }
  if (v instanceof Uint8Array) {
    if (v.length < 256) out.push(new Uint8Array([0xc4, v.length]));
    else if (v.length < 65536) out.push(new Uint8Array([0xc5]), u16(v.length));
    else out.push(new Uint8Array([0xc6]), u32(v.length));
    return out.push(v);
  }
  if (v && v.__ext !== undefined) {
    const d = v.data;
    const t = v.__ext;
    if (d.length === 1) out.push(new Uint8Array([0xd4, t & 0xff]));
    else if (d.length === 2) out.push(new Uint8Array([0xd5, t & 0xff]));
    else if (d.length === 4) out.push(new Uint8Array([0xd6, t & 0xff]));
    else if (d.length === 8) out.push(new Uint8Array([0xd7, t & 0xff]));
    else if (d.length === 16) out.push(new Uint8Array([0xd8, t & 0xff]));
    else if (d.length < 256) out.push(new Uint8Array([0xc7, d.length, t & 0xff]));
    else if (d.length < 65536) out.push(new Uint8Array([0xc8]), u16(d.length), new Uint8Array([t & 0xff]));
    else { out.push(new Uint8Array([0xc9]), u32(d.length), new Uint8Array([t & 0xff])); }
    return out.push(d);
  }
  if (Array.isArray(v)) {
    if (v.length < 16) out.push(new Uint8Array([0x90 | v.length]));
    else if (v.length < 65536) out.push(new Uint8Array([0xdc]), u16(v.length));
    else out.push(new Uint8Array([0xdd]), u32(v.length));
    for (const x of v) pack(x, out);
    return;
  }
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length < 16) out.push(new Uint8Array([0x80 | keys.length]));
    else if (keys.length < 65536) out.push(new Uint8Array([0xde]), u16(keys.length));
    else out.push(new Uint8Array([0xdf]), u32(keys.length));
    for (const k of keys) { pack(k, out); pack(v[k], out); }
    return;
  }
  throw new Error("cannot pack " + typeof v);
}

export function makeDecoder() {
  let buf = new Uint8Array(0);
  return {
    push(chunk) { buf = concat([buf, chunk]); },
    // decode one value; returns [value, bytesConsumed] or null if incomplete
    read() {
      const r = unpack(buf, 0);
      if (r === null) return null;
      buf = buf.subarray(r[1]);
      return r[0];
    },
    get buffered() { return buf.length; },
  };
}

function unpack(b, o) {
  if (o >= b.length) return null;
  const c = b[o];
  if (c <= 0x7f) return [c, o + 1];
  if (c >= 0xe0) return [c - 0x100, o + 1];
  if (c >= 0xa0 && c <= 0xbf) return str(b, o + 1, c & 0x1f);
  if (c >= 0x90 && c <= 0x9f) return arr(b, o + 1, c & 0x0f);
  if (c >= 0x80 && c <= 0x8f) return map(b, o + 1, c & 0x0f);
  switch (c) {
    case 0xc0: return [null, o + 1];
    case 0xc2: return [false, o + 1];
    case 0xc3: return [true, o + 1];
    case 0xcc: return need(b, o, 2) && [b[o + 1], o + 2];
    case 0xcd: return need(b, o, 3) && [b[o + 1] * 256 + b[o + 2], o + 3];
    case 0xce: return need(b, o, 5) && [((b[o + 1] << 24) >>> 0) + (b[o + 2] << 16) + (b[o + 3] << 8) + b[o + 4], o + 5];
    case 0xd0: return need(b, o, 2) && [int8(b[o + 1]), o + 2];
    case 0xd1: return need(b, o, 3) && [int16(b[o + 1], b[o + 2]), o + 3];
    case 0xd2: return need(b, o, 5) && [int32(b, o + 1), o + 5];
    case 0xd3: return need(b, o, 9) && [i64at(b, o + 1), o + 9];
    case 0xcf: return need(b, o, 9) && [u64at(b, o + 1), o + 9];
    case 0xcd: return need(b, o, 3) && [b[o + 1] * 256 + b[o + 2], o + 3];
    case 0xca: return need(b, o, 5) && [new DataView(b.buffer, b.byteOffset + o + 1, 4).getFloat32(0), o + 5];
    case 0xcb: return need(b, o, 9) && [new DataView(b.buffer, b.byteOffset + o + 1, 8).getFloat64(0), o + 9];
    case 0xd9: return need(b, o, 2) && str(b, o + 2, b[o + 1]);
    case 0xda: return need(b, o, 3) && str(b, o + 3, b[o + 1] * 256 + b[o + 2]);
    case 0xdb: return need(b, o, 5) && str(b, o + 5, u32at(b, o + 1));
    case 0xc4: return need(b, o, 2) && bin(b, o + 2, b[o + 1]);
    case 0xc5: return need(b, o, 3) && bin(b, o + 3, b[o + 1] * 256 + b[o + 2]);
    case 0xc6: return need(b, o, 5) && bin(b, o + 5, u32at(b, o + 1));
    case 0xdc: return need(b, o, 3) && arr(b, o + 3, b[o + 1] * 256 + b[o + 2]);
    case 0xdd: return need(b, o, 5) && arr(b, o + 5, u32at(b, o + 1));
    case 0xde: return need(b, o, 3) && map(b, o + 3, b[o + 1] * 256 + b[o + 2]);
    case 0xdf: return need(b, o, 5) && map(b, o + 5, u32at(b, o + 1));
    case 0xd4: return need(b, o, 2) && ext(b, o + 2, 1, b[o + 1]);
    case 0xd5: return need(b, o, 3) && ext(b, o + 3, 2, b[o + 1]);
    case 0xd6: return need(b, o, 5) && ext(b, o + 5, 4, b[o + 1]);
    case 0xd7: return need(b, o, 9) && ext(b, o + 9, 8, b[o + 1]);
    case 0xd8: return need(b, o, 17) && ext(b, o + 17, 16, b[o + 1]);
    case 0xc7: return need(b, o, 3) && ext(b, o + 3, b[o + 1], b[o + 2]);
    case 0xc8: return need(b, o, 4) && ext(b, o + 4, b[o + 1] * 256 + b[o + 2], b[o + 3]);
    case 0xc9: return need(b, o, 6) && ext(b, o + 6, u32at(b, o + 1), b[o + 5]);
    default: throw new Error("unhandled byte 0x" + c.toString(16));
  }
}
const need = (b, o, n) => (o + n <= b.length ? true : null);
const u32at = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const int8 = (n) => (n > 127 ? n - 256 : n);
const int16 = (a, b) => int8(a) * 256 + b;
function int32(b, o) { return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; }
function u64at(b, o) { let v = 0n; for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(b[o + i]); return Number(v); }
function i64at(b, o) { let v = 0n; for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(b[o + i]); return Number(BigInt.asIntN(64, v)); }
function str(b, o, n) { if (o + n > b.length) return null; return [dec.decode(b.subarray(o, o + n)), o + n]; }
function bin(b, o, n) { if (o + n > b.length) return null; return [b.slice(o, o + n), o + n]; }
function arr(b, o, n) { const a = []; for (let i = 0; i < n; i++) { const r = unpack(b, o); if (!r) return null; a.push(r[0]); o = r[1]; } return [a, o]; }
function ext(b, o, n, t) { if (o + n > b.length) return null; return [{ __ext: t, data: b.slice(o, o + n) }, o + n]; }
function map(b, o, n) { const m = {}; for (let i = 0; i < n; i++) { const k = unpack(b, o); if (!k) return null; o = k[1]; const v = unpack(b, o); if (!v) return null; o = v[1]; m[k[0]] = v[0]; } return [m, o]; }
