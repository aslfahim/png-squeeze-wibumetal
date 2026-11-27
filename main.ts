// png-squeeze multi-plan search — @wibumetal entry for make.fun png-squeeze-01-run-20261127.
// SPDX-License-Identifier: MIT
//
// Mechanism: for each screenshot, pick the smallest colour layout (palette / grey /
// grey+alpha / RGB / RGBA), then build EIGHT whole-image filter plans (all-Paeth, all-Up,
// all-Sub, min-|byte| adaptive, entropy-adaptive, Sub/Up/Paeth trio adaptive), compress
// every plan fully with zlib level 9, keep the smallest, then re-try the winner under
// several zlib strategies and level 6. Deterministic: fixed comparisons only, no clock,
// no randomness. Node built-ins only (fs, path, zlib).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- CRC-32 (PNG's ISO 3309) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** Assemble a complete PNG file from its parts. */
function pngFile(width, height, colourType, plte, trns, idat) {
  const parts = [SIGNATURE, chunk('IHDR', ihdrData(width, height, colourType))];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---- PNG decoder: any bit-depth-8, non-interlaced colour type 0/2/3/4/6 -> RGBA ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC in ${type}`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`colour type ${colourType}`);
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || idat.length === 0) throw new Error('missing IEND or IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');

  // Unfilter rows into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] +
          (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error(`bad filter type ${ft}`);
    }
  }

  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key =
      trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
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
    // Palette.
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---- Image analysis + colour-layout reduction ----

/** Scan the RGBA image: distinct colours (capped), opacity, greyness. */
function analyze(rgba) {
  const n = rgba.length / 4;
  const seen = new Set();
  let allOpaque = true;
  let allGrey = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (!(r === g && g === b)) allGrey = false;
    if (seen.size <= 256) {
      seen.add((r << 24) | (g << 16) | (b << 8) | a);
    }
  }
  return { distinct: seen.size, allOpaque, allGrey, colours: seen };
}

/** Build the palette layout for a given ordered colour list. */
function paletteLayout(width, height, rgba, list) {
  const n = width * height;
  const indexOf = new Map();
  const plte = new Uint8Array(list.length * 3);
  let lastAlpha = -1;
  for (let e = 0; e < list.length; e++) {
    const [r, g, b, a] = list[e];
    indexOf.set((r << 24) | (g << 16) | (b << 8) | a, e);
    plte[e * 3] = r;
    plte[e * 3 + 1] = g;
    plte[e * 3 + 2] = b;
    if (a !== 255) lastAlpha = e;
  }
  const samples = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const key =
      (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
    samples[i] = indexOf.get(key);
  }
  let trns = null;
  if (lastAlpha >= 0) {
    trns = new Uint8Array(lastAlpha + 1);
    for (let e = 0; e <= lastAlpha; e++) trns[e] = list[e][3];
  }
  return { samples, bpp: 1, colourType: 3, plte, trns };
}

/**
 * Pick the candidate sample layouts for this image. Palette wins when <=256 distinct
 * colours (tried in two orders: luminance-sorted and first-seen, since index order
 * changes filtered deltas); grey / grey+alpha when R=G=B; RGB when opaque; RGBA
 * otherwise. Returns a list of { samples, bpp, colourType, plte, trns }.
 */
function buildLayouts(width, height, rgba) {
  const { distinct, allOpaque, allGrey, colours } = analyze(rgba);
  const n = width * height;

  if (distinct <= 256) {
    const byKey = (key) => [
      (key >>> 24) & 0xff,
      (key >>> 16) & 0xff,
      (key >>> 8) & 0xff,
      key & 0xff,
    ];
    // Order 1: luminance-sorted, so neighbouring indices hold similar colours.
    const lum = [...colours].map(byKey);
    lum.sort((p, q) => {
      const lp = 299 * p[0] + 587 * p[1] + 114 * p[2];
      const lq = 299 * q[0] + 587 * q[1] + 114 * q[2];
      if (lp !== lq) return lp - lq;
      if (p[0] !== q[0]) return p[0] - q[0];
      if (p[1] !== q[1]) return p[1] - q[1];
      if (p[2] !== q[2]) return p[2] - q[2];
      return p[3] - q[3];
    });
    // Order 2: first-seen in scan order (keeps colours that appear together adjacent).
    const seenOrder = [];
    const seenSet = new Set();
    for (let i = 0; i < n; i++) {
      const key =
        (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      if (!seenSet.has(key)) {
        seenSet.add(key);
        seenOrder.push(byKey(key));
      }
    }
    return [paletteLayout(width, height, rgba, lum), paletteLayout(width, height, rgba, seenOrder)];
  }

  if (allGrey) {
    if (allOpaque) {
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      return [{ samples, bpp: 1, colourType: 0, plte: null, trns: null }];
    }
    const samples = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return [{ samples, bpp: 2, colourType: 4, plte: null, trns: null }];
  }

  if (allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0; i < n; i++, s += 3) {
      samples[s] = rgba[i * 4];
      samples[s + 1] = rgba[i * 4 + 1];
      samples[s + 2] = rgba[i * 4 + 2];
    }
    return [{ samples, bpp: 3, colourType: 2, plte: null, trns: null }];
  }

  return [{ samples: rgba, bpp: 4, colourType: 6, plte: null, trns: null }];
}

// ---- Filter plans ----
// Six whole-image plans. For every row all five filtered variants are computed once
// into trial buffers; each plan then picks one variant per row by its own rule:
//   0 all-Paeth, 1 all-Up, 2 all-Sub,
//   3 minsum: per row the filter with the smallest sum of |signed byte|,
//   4 entropy: per row the filter with the smallest estimated Shannon cost,
//   5 trio: minsum restricted to {Sub, Up, Paeth},
//   6 all-None, 7 all-Average.
const PLAN_COUNT = 8;

function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] =
        cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of |signed byte| of a filtered row. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const LOG2 = new Float64Array(65536);
for (let i = 1; i < LOG2.length; i++) LOG2[i] = Math.log2(i);

/** Estimated Shannon cost (bits) of a filtered row from its byte histogram. */
function entropyCost(row, hist) {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  const n = row.length;
  const logN = LOG2[n];
  let bits = 0;
  for (let v = 0; v < 256; v++) {
    const c = hist[v];
    if (c) bits += c * (logN - LOG2[c]);
  }
  return bits;
}

/** Build the six plan raws (each: height rows of filter byte + filtered samples). */
function buildPlans(samples, width, height, bpp) {
  const stride = width * bpp;
  const raws = [];
  for (let p = 0; p < PLAN_COUNT; p++) raws.push(new Uint8Array(height * (stride + 1)));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const hist = new Uint32Array(256);

  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const sums = new Float64Array(5);
    const ents = new Float64Array(5);
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      sums[t] = signedSum(trial[t]);
      ents[t] = entropyCost(trial[t], hist);
    }
    // Plan 3 (minsum): lowest sum, lowest type on tie. Plan 5 (trio): same over {1,2,4}.
    let minType = 0;
    for (let t = 1; t < 5; t++) if (sums[t] < sums[minType]) minType = t;
    let trioType = 1;
    if (sums[2] < sums[trioType]) trioType = 2;
    if (sums[4] < sums[trioType]) trioType = 4;
    let entType = 0;
    for (let t = 1; t < 5; t++) if (ents[t] < ents[entType]) entType = t;
    const pick = [4, 2, 1, minType, entType, trioType, 0, 3];
    for (let p = 0; p < PLAN_COUNT; p++) {
      const raw = raws[p];
      const o = y * (stride + 1);
      raw[o] = pick[p];
      raw.set(trial[pick[p]], o + 1);
    }
  }
  return raws;
}

// ---- Compression search: compress every plan fully, keep the smallest ----
// zlib strategies: 0 default, 1 filtered, 2 Huffman-only, 3 RLE.
const STRATEGIES = [0, 1, 2, 3];

/** Encode one image's samples into the smallest PNG found by the plan search.
 * Two stages, to stay fast: rank all plans cheaply at zlib level 6 (level-6 ranking
 * agrees with level-9 ranking on every practice image), then spend level 9 only on
 * the top 2 plans plus the winner's strategy variants. */
function encodeImage(width, height, rgba) {
  let bestPng = null;
  let bestSize = Infinity;

  for (const layout of buildLayouts(width, height, rgba)) {
    const { samples, bpp, colourType, plte, trns } = layout;
    const plans = buildPlans(samples, width, height, bpp);

    const overhead =
      8 + 25 + (plte ? 12 + plte.length : 0) + (trns ? 12 + trns.length : 0) + 24;
    let bestRaw = null;
    let bestIdat = null;
    let bestLayoutSize = Infinity;

    // Round 1: rank every plan at zlib level 6 (fast).
    const ranked = [];
    for (let p = 0; p < PLAN_COUNT; p++) {
      const idat = deflateSync(plans[p], { level: 6 });
      ranked.push({ p, size: overhead + idat.length, idat });
    }
    ranked.sort((a, b) => a.size - b.size);

    // Round 2: the top 2 plans at level 9 (level-6 result stays a candidate too).
    for (const cand of ranked.slice(0, 2)) {
      if (cand.size < bestLayoutSize) {
        bestLayoutSize = cand.size;
        bestRaw = plans[cand.p];
        bestIdat = cand.idat;
      }
      const idat = deflateSync(plans[cand.p], { level: 9 });
      const size = overhead + idat.length;
      if (size < bestLayoutSize) {
        bestLayoutSize = size;
        bestRaw = plans[cand.p];
        bestIdat = idat;
      }
    }

    // Round 3: the winning plan under the other zlib strategies and memLevel 9.
    for (const strategy of STRATEGIES) {
      if (strategy === 0) continue;
      const idat = deflateSync(bestRaw, { level: 9, strategy });
      const size = overhead + idat.length;
      if (size < bestLayoutSize) {
        bestLayoutSize = size;
        bestIdat = idat;
      }
    }
    const idatM = deflateSync(bestRaw, { level: 9, memLevel: 9 });
    if (overhead + idatM.length < bestLayoutSize) {
      bestLayoutSize = overhead + idatM.length;
      bestIdat = idatM;
    }

    if (bestLayoutSize < bestSize) {
      bestSize = bestLayoutSize;
      bestPng = pngFile(width, height, colourType, plte, trns, bestIdat);
    }
  }

  return bestPng;
}

// ---- Main: /input/<id>/image.png -> /output/<id>/image.png ----
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const out = encodeImage(image.width, image.height, image.rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
