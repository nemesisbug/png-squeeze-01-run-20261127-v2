// SqueezeShot v2 — Adaptive PNG Re-encoder with optimal (zopfli-style) DEFLATE.
//
// Entry for make.fun "Squeeze screenshots into the smallest PNG, 27 November 2026"
// (png-squeeze-01-run-20261127). Reads /input/<id>/image.png, writes a lossless
// re-encoded PNG to /output/<id>/image.png. One run handles all 8 instances
// (1280x720 RGBA) inside the 60 s wall, deterministically (no clock, no randomness).
//
// Pipeline per instance:
//   1. Decode the input PNG to RGBA (any accepted colour type).
//   2. Screen the forms the kit's scale compressor tries (palette by count and by
//      luminance; grey / grey+alpha / RGB / RGBA, with a tRNS key when the image
//      has exactly one fully transparent value) and their filter choices
//      (fixed 0/1/2/4, minsum, pairs, brute force) at zlib level 6 — first on a tie.
//   3. Recompress the winner's filtered data with an optimal DEFLATE: hash-chain
//      LZ77 match finder (longest + best-scoring match per position), DP optimal
//      parse over length-code boundaries, and iteratively refined dynamic Huffman
//      tables. Falls back to zlib-9 / the screen's zlib-6 stream when either is
//      smaller, so no instance ever does worse than plain zlib.
//   4. Write the PNG: IHDR, PLTE, tRNS (when the form has them), one IDAT with
//      the chosen zlib stream, IEND. No other chunks.
//
// Node 22; run as `node /bot/main.ts` (plain JavaScript in a .ts file).
// Env: MAKEFUN_INPUT_DIR (default /input), MAKEFUN_OUTPUT_DIR (default /output).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG codec (bit depth 8, colour types 0/2/3/4/6, non-interlaced only)
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNK_TYPES = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Decode a PNG (accepted colour types only) to RGBA. Throws on anything unread.
function decodePng(bytes) {
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!CHUNK_TYPES.includes(type)) throw new Error('unsupported chunk ' + type);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC mismatch');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (header === null && type !== 'IHDR') throw new Error('first chunk is not IHDR');
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.width === 0 || header.height === 0) throw new Error('zero size');
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('bad colour type');
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3 || idat.length > 0) throw new Error('bad PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE size');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) throw new Error('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) throw new Error('bad palette tRNS');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad key tRNS size');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) throw new Error('tRNS sample over 255');
      } else throw new Error('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (header.colourType === 3 && palette === null) throw new Error('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('IEND not empty');
      ended = true;
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis, forms, filters, screen (same choices as the kit's scale screen)
// ---------------------------------------------------------------------------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => { const row = new Uint8Array(stride + 1); row[0] = t; return row; });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen: each form x filter choice weighed by zlib level 6 + PLTE/tRNS bytes.
// Returns the winner {form, choice, data, zlib, bytes} (first on a tie).
function screen(rgba, width, height) {
  let best = null, spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Optimal DEFLATE (zopfli-style): hash-chain LZ77 + DP optimal parse +
// iteratively refined dynamic Huffman. Deterministic; no clock or randomness.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// NB: length codes run 257..285, so this table must be Uint16Array (a Uint8Array
// wraps them to 1..29 and silently kills every match).
const LEN_CODE = (() => { const t = new Uint16Array(259); for (let i = 0; i < 29; i++) for (let L = LEN_BASE[i]; L < (i + 1 < 29 ? LEN_BASE[i + 1] : 259); L++) t[L] = 257 + i; return t; })();
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DIST_CODE = (() => { const t = new Uint8Array(32769); for (let i = 0; i < 30; i++) for (let d = DIST_BASE[i]; d < (i + 1 < 30 ? DIST_BASE[i + 1] : 32769); d++) t[d] = i; return t; })();
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);
const FIXED_LEN_COST = new Float64Array(259);
for (let L = 3; L <= 258; L++) { const c = LEN_CODE[L]; FIXED_LEN_COST[L] = FIXED_LIT_LEN[c] + LEN_EXTRA[c - 257]; }
const FIXED_DIST_COST = new Float64Array(32769);
for (let dd = 1; dd <= 32768; dd++) FIXED_DIST_COST[dd] = FIXED_DIST_LEN[DIST_CODE[dd]] + DIST_EXTRA[DIST_CODE[dd]];
// Per match length, the candidate lengths the DP tries: the first length of each
// length-code range, plus the longest length itself.
const CAND = (() => {
  const out = [];
  for (let ml = 0; ml <= 258; ml++) {
    const list = [];
    for (let c = 0; c < 29; c++) { const L = LEN_BASE[c]; if (L >= 3 && L <= ml) list.push(L); }
    if (ml >= 3 && list[list.length - 1] !== ml) list.push(ml);
    out.push(list);
  }
  return out;
})();

class BitW {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  put(v, n) {
    if (n === 0) return;
    this.acc |= (v & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; }
  }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.nbits = 0; } }
  finish() { this.align(); return Uint8Array.from(this.bytes); }
}

function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

function treeLengths(freq, n) {
  const len = new Uint8Array(n);
  const parent = new Int32Array(2 * n).fill(-1);
  const depth = new Uint8Array(2 * n);
  const fr = new Float64Array(2 * n);
  for (let s = 0; s < n; s++) fr[s] = freq[s];
  const heap = [];
  const less = (a, b) => fr[a] < fr[b] || (fr[a] === fr[b] && depth[a] < depth[b]);
  const push = (id) => { heap.push(id); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p; } };
  const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let m = i; if (l < heap.length && less(heap[l], heap[m])) m = l; if (r < heap.length && less(heap[r], heap[m])) m = r; if (m === i) break; const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m; } } return top; };
  for (let s = 0; s < n; s++) if (freq[s] > 0) push(s);
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    fr[next] = fr[a] + fr[b];
    depth[next] = Math.max(depth[a], depth[b]) + 1;
    parent[a] = next; parent[b] = next;
    push(next++);
  }
  for (let s = 0; s < n; s++) {
    if (freq[s] === 0) continue;
    let d = 0, p = s;
    while (parent[p] !== -1) { d++; p = parent[p]; }
    len[s] = d;
  }
  return len;
}

// Huffman code lengths for `freq` (0 for unused symbols), limited to maxLen.
// Smoothing touches only symbols that are actually present: zero-frequency
// symbols must stay length 0, or lit 286/287 and dist 30/31 (illegal in
// DEFLATE) would go active and push nLit/nDist past the header limits.
function buildLengths(freq, maxLen) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let active = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) active++;
  if (active === 0) return len;
  if (active === 1) { for (let s = 0; s < n; s++) if (freq[s] > 0) len[s] = 1; return len; }
  let add = 0;
  for (let attempt = 0; attempt < 16; attempt++) {
    const f = new Float64Array(n);
    for (let s = 0; s < n; s++) f[s] = freq[s] > 0 ? freq[s] + add : 0;
    const L = treeLengths(f, n);
    let mx = 0;
    for (let s = 0; s < n; s++) if (L[s] > mx) mx = L[s];
    if (mx <= maxLen) return L;
    add = add === 0 ? 1 : add * 4;
  }
  return null;
}

function codesFromLengths(len) {
  const n = len.length;
  const bl = new Int32Array(16);
  for (let s = 0; s < n; s++) if (len[s] > 0) bl[len[s]]++;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const codes = new Int32Array(n);
  for (let s = 0; s < n; s++) if (len[s] > 0) codes[s] = revBits(next[len[s]]++, len[s]);
  return codes;
}

// Match finder: 3-byte hash chains. Per position returns the longest match and
// a second, best-scoring match (bits saved under the fixed-cost model, so a
// slightly shorter match at a near distance can win over a long far one).
const HASH_SIZE = 32768, HASH_MASK = HASH_SIZE - 1;
function findMatches(d, maxChain) {
  const n = d.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const mlen = new Uint16Array(n);
  const mdist = new Uint32Array(n);
  const mlenB = new Uint16Array(n);
  const mdistB = new Uint32Array(n);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK;
    let best = 0, bestDist = 0;
    let bestScore = -1, bestScoreLen = 0, bestScoreDist = 0;
    let cand = head[h];
    let chain = 0;
    const limit = Math.max(0, i - 32768);
    const maxL = Math.min(258, n - i);
    while (cand >= limit && cand !== -1 && chain < maxChain) {
      // Quick reject: to beat the current best length a candidate must match
      // at offset `best`; nearer candidates are examined first, so a skipped
      // one cannot be the best-scoring either.
      if (best >= 3 && best < maxL && d[cand + best] !== d[i + best]) { cand = prev[cand]; chain++; continue; }
      let l = 0;
      while (l < maxL && d[cand + l] === d[i + l]) l++;
      if (l >= 3) {
        const dist = i - cand;
        const sc = l * 8 - (FIXED_LEN_COST[l] + FIXED_DIST_COST[dist]);
        if (sc > bestScore) { bestScore = sc; bestScoreLen = l; bestScoreDist = dist; }
      }
      if (l > best) {
        best = l; bestDist = i - cand;
        if (l >= maxL || l >= 128) break;
      }
      cand = prev[cand];
      chain++;
    }
    if (best >= 3) { mlen[i] = best; mdist[i] = bestDist; }
    if (bestScoreLen >= 3 && bestScoreDist !== bestDist) { mlenB[i] = bestScoreLen; mdistB[i] = bestScoreDist; }
    prev[i] = head[h];
    head[h] = i;
  }
  return { len: mlen, dist: mdist, lenB: mlenB, distB: mdistB };
}

// DP optimal parse: cheapest path to every position, literal or either match,
// over the length-code boundary candidates. `choice[i]` says how position i
// was reached (0 = literal, L = match of length L, distance in choiceDist).
function parseOptimal(d, mlen, mdist, litLen, distLen, mlenB, mdistB) {
  const n = d.length;
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) { const c = LEN_CODE[L]; lenCost[L] = litLen[c] + LEN_EXTRA[c - 257]; }
  const distCost = new Float64Array(32769);
  for (let dd = 1; dd <= 32768; dd++) distCost[dd] = distLen[DIST_CODE[dd]] + DIST_EXTRA[DIST_CODE[dd]];
  const relax = (i, c0, ml, dist) => {
    if (ml < 3) return;
    const dc = distCost[dist];
    const cands = CAND[ml];
    for (let k = 0; k < cands.length; k++) {
      const L = cands[k];
      const nc = c0 + lenCost[L] + dc;
      if (nc < cost[i + L]) { cost[i + L] = nc; choice[i + L] = L; choiceDist[i + L] = dist; }
    }
  };
  for (let i = 0; i < n; i++) {
    const c0 = cost[i];
    if (c0 === INF) continue;
    const lc = c0 + litLen[d[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = 0; }
    relax(i, c0, mlen[i], mdist[i]);
    if (mlenB) relax(i, c0, mlenB[i], mdistB[i]);
  }
  const toks = [];
  let i = n;
  while (i > 0) {
    const ch = choice[i];
    if (ch === 0) { toks.push(d[i - 1]); i -= 1; }
    else { toks.push({ len: ch, dist: choiceDist[i] }); i -= ch; }
  }
  toks.reverse();
  return toks;
}

function tokenFreqs(toks) {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(32);
  for (const t of toks) {
    if (typeof t === 'number') lf[t]++;
    else { lf[LEN_CODE[t.len]]++; df[DIST_CODE[t.dist]]++; }
  }
  lf[256]++;
  return { lf, df };
}

// Emit one dynamic-Huffman block. Returns false when the code-length tree
// cannot be built (caller falls back to a fixed-Huffman block).
function emitDynamic(w, toks, litLen, distLen, isLast) {
  // Defensive: lit 286/287 and dist 30/31 are illegal in DEFLATE; force them
  // to 0 so nLit/nDist can never exceed 286/30 (HLIT/HDIST field limits).
  const ll = litLen.slice(); ll[286] = 0; ll[287] = 0;
  const dd = distLen.slice(); dd[30] = 0; dd[31] = 0;
  litLen = ll; distLen = dd;
  const litCode = codesFromLengths(litLen);
  const distCode = codesFromLengths(distLen);
  let nLit = 288; while (nLit > 257 && litLen[nLit - 1] === 0) nLit--;
  let nDist = 32; while (nDist > 1 && distLen[nDist - 1] === 0) nDist--;
  const all = new Uint8Array(nLit + nDist);
  all.set(litLen.subarray(0, nLit), 0);
  all.set(distLen.subarray(0, nDist), nLit);
  const clFreq = new Uint32Array(19);
  const rle = rleLengths(all, clFreq);
  const clLen = buildLengths(clFreq, 7);
  if (clLen === null) return false;
  const clCode = codesFromLengths(clLen);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let nCl = 19;
  while (nCl > 4 && clLen[CL_ORDER[nCl - 1]] === 0) nCl--;
  w.put(isLast ? 1 : 0, 1);
  w.put(2, 2);
  w.put(nLit - 257, 5);
  w.put(nDist - 1, 5);
  w.put(nCl - 4, 4);
  for (let k = 0; k < nCl; k++) w.put(clLen[CL_ORDER[k]], 3);
  for (const [s, ex] of rle) {
    w.put(clCode[s], clLen[s]);
    if (s === 16) w.put(ex - 3, 2);
    else if (s === 17) w.put(ex - 3, 3);
    else if (s === 18) w.put(ex - 11, 7);
  }
  for (const t of toks) {
    if (typeof t === 'number') w.put(litCode[t], litLen[t]);
    else {
      const lc = LEN_CODE[t.len];
      w.put(litCode[lc], litLen[lc]);
      if (LEN_EXTRA[lc - 257] > 0) w.put(t.len - LEN_BASE[lc - 257], LEN_EXTRA[lc - 257]);
      const dc = DIST_CODE[t.dist];
      w.put(distCode[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.put(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.put(litCode[256], litLen[256]);
  return true;
}

// RLE of the concatenated lit/dist code lengths into [symbol, extra] items,
// counting frequencies into clFreq.
function rleLengths(all, clFreq) {
  const items = [];
  let idx = 0;
  while (idx < all.length) {
    const v = all[idx];
    let run = 1;
    while (idx + run < all.length && all[idx + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(138, r); items.push([18, take]); clFreq[18]++; r -= take; }
      if (r >= 3) { items.push([17, r]); clFreq[17]++; r = 0; }
      while (r-- > 0) { items.push([0, 0]); clFreq[0]++; }
    } else {
      items.push([v, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(6, r); items.push([16, take]); clFreq[16]++; r -= take; }
      while (r-- > 0) { items.push([v, 0]); clFreq[v]++; }
    }
    idx += run;
  }
  return items;
}

// Emit one fixed-Huffman block (fallback when a dynamic tree cannot be built).
function emitFixed(w, toks, isLast) {
  const litCode = codesFromLengths(FIXED_LIT_LEN);
  const distCode = codesFromLengths(FIXED_DIST_LEN);
  w.put(isLast ? 1 : 0, 1);
  w.put(1, 2);
  for (const t of toks) {
    if (typeof t === 'number') w.put(litCode[t], FIXED_LIT_LEN[t]);
    else {
      const lc = LEN_CODE[t.len];
      w.put(litCode[lc], FIXED_LIT_LEN[lc]);
      if (LEN_EXTRA[lc - 257] > 0) w.put(t.len - LEN_BASE[lc - 257], LEN_EXTRA[lc - 257]);
      const dc = DIST_CODE[t.dist];
      w.put(distCode[dc], FIXED_DIST_LEN[dc]);
      if (DIST_EXTRA[dc] > 0) w.put(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.put(litCode[256], FIXED_LIT_LEN[256]);
}

// Optimal DEFLATE of `data` -> a complete zlib stream.
// Tuned for 1280x720 screenshots: 3 Huffman-refinement iterations, hash chains
// of 384 (practice set: ~42 s CPU of the 60 s wall for all 8 instances, with
// margin for a slower or contended grader; longer chains gain a few thousand
// points but push the wall dangerously close to 60 s).
function deflateOptimal(data, opts = {}) {
  const iterations = opts.iterations ?? 3;
  const maxChain = opts.maxChain ?? 384;
  const blockTokens = opts.blockTokens ?? 100000;
  const { len: mlen, dist: mdist, lenB: mlenB, distB: mdistB } = findMatches(data, maxChain);
  let litLen = FIXED_LIT_LEN, distLen = FIXED_DIST_LEN;
  let toks = null;
  for (let it = 0; it < iterations; it++) {
    toks = parseOptimal(data, mlen, mdist, litLen, distLen, mlenB, mdistB);
    const { lf, df } = tokenFreqs(toks);
    const nl = buildLengths(lf, 15);
    const nd = buildLengths(df, 15);
    if (nl === null || nd === null) break;
    litLen = nl; distLen = nd;
  }
  toks = parseOptimal(data, mlen, mdist, litLen, distLen, mlenB, mdistB);
  const { lf, df } = tokenFreqs(toks);
  const fl = buildLengths(lf, 15);
  const fd = buildLengths(df, 15);
  if (fl !== null && fd !== null) { litLen = fl; distLen = fd; }
  const w = new BitW();
  let at = 0;
  while (at < toks.length) {
    const chunk = toks.slice(at, at + blockTokens);
    const isLast = at + chunk.length >= toks.length;
    const { lf: clf, df: cdf } = tokenFreqs(chunk);
    const cl = buildLengths(clf, 15);
    const cd = buildLengths(cdf, 15);
    if (cl === null || cd === null || !emitDynamic(w, chunk, cl, cd, isLast)) emitFixed(w, chunk, isLast);
    at += chunk.length;
  }
  const raw = w.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 255; out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255; out[out.length - 1] = ad & 255;
  return out;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  let bytes;
  try { bytes = readFileSync(inPath); } catch { continue; }
  const { width, height, rgba } = decodePng(new Uint8Array(bytes));
  const win = screen(rgba, width, height);
  const opt = deflateOptimal(win.data);
  const z9 = deflateSync(win.data, { level: 9, memLevel: 9 });
  let idat = opt;
  if (z9.length < idat.length) idat = z9;
  if (win.zlib.length < idat.length) idat = win.zlib;
  const png = pngOfForm(width, height, win.form, idat);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
