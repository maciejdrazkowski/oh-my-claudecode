// PNG codec for the image gates, in plain JavaScript on node:zlib (no dependency).
//
// decodePng reads an 8-bit, non-interlaced PNG (gray, gray with alpha, RGB, RGBA or palette) into RGBA pixels. Any other PNG, and any
// file that is not a PNG, decodes to null, so a caller leaves it as it is. encodePng writes RGBA pixels back as an 8-bit PNG.
// resizeRgba shrinks pixels by box averaging, so a downscaled screenshot keeps its text readable.

import { deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Samples per pixel by PNG colour type (the palette index is one sample).
const SAMPLES = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// A decoded image is capped so that a hostile header cannot ask for a huge buffer.
const MAX_PIXELS = 40_000_000;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

/** The CRC-32 of the bytes, as PNG chunks need it. */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The width and height of a PNG from its IHDR chunk, or null when the bytes do not start with one. */
export function pngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(SIGNATURE) || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Undoes the per-row filters of the scanlines (PNG filter types 0 to 4). Returns null for a filter type that does not exist.
function unfilter(raw, width, height, samples) {
  const stride = width * samples;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src + x];
      const a = x >= samples ? out[dst + x - samples] : 0;
      const b = y > 0 ? out[dst - stride + x] : 0;
      const c = x >= samples && y > 0 ? out[dst - stride + x - samples] : 0;
      let v;
      if (filter === 0) v = value;
      else if (filter === 1) v = value + a;
      else if (filter === 2) v = value + b;
      else if (filter === 3) v = value + ((a + b) >> 1);
      else if (filter === 4) v = value + paeth(a, b, c);
      else return null;
      out[dst + x] = v & 0xff;
    }
  }
  return out;
}

/**
 * The RGBA pixels of a PNG: { width, height, data } with data a Uint8Array of width * height * 4 bytes. Null when the bytes are not a PNG
 * this module reads (a bit depth other than 8, an interlaced image, a corrupt stream, or too many pixels). A palette's transparency is not read: every
 * palette entry is opaque.
 */
export function decodePng(bytes) {
  const size = pngSize(bytes);
  if (!size || size.width === 0 || size.height === 0 || size.width * size.height > MAX_PIXELS) return null;
  let header;
  let palette;
  const idat = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(pos);
    const type = bytes.toString('latin1', pos + 4, pos + 8);
    const start = pos + 8;
    const end = start + length;
    if (end + 4 > bytes.length) return null;
    if (type === 'IHDR') {
      header = { bitDepth: bytes[start + 8], colorType: bytes[start + 9], compression: bytes[start + 10], filter: bytes[start + 11], interlace: bytes[start + 12] };
    } else if (type === 'PLTE') palette = bytes.subarray(start, end);
    else if (type === 'IDAT') idat.push(bytes.subarray(start, end));
    else if (type === 'IEND') break;
    pos = end + 4;
  }
  if (!header || header.bitDepth !== 8 || header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) return null;
  const samples = SAMPLES[header.colorType];
  if (!samples || idat.length === 0) return null;
  if (header.colorType === 3 && (!palette || palette.length < 3)) return null;
  const { width, height } = size;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  if (raw.length < height * (width * samples + 1)) return null;
  const plain = unfilter(raw, width, height, samples);
  if (!plain) return null;
  const data = new Uint8Array(width * height * 4);
  for (let p = 0, i = 0; p < width * height; p++, i += samples) {
    const o = p * 4;
    if (header.colorType === 6) {
      data[o] = plain[i]; data[o + 1] = plain[i + 1]; data[o + 2] = plain[i + 2]; data[o + 3] = plain[i + 3];
    } else if (header.colorType === 2) {
      data[o] = plain[i]; data[o + 1] = plain[i + 1]; data[o + 2] = plain[i + 2]; data[o + 3] = 255;
    } else if (header.colorType === 4) {
      data[o] = data[o + 1] = data[o + 2] = plain[i]; data[o + 3] = plain[i + 1];
    } else if (header.colorType === 0) {
      data[o] = data[o + 1] = data[o + 2] = plain[i]; data[o + 3] = 255;
    } else {
      const entry = plain[i] * 3;
      if (entry + 2 >= palette.length) return null;
      data[o] = palette[entry]; data[o + 1] = palette[entry + 1]; data[o + 2] = palette[entry + 2]; data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

/** An 8-bit RGBA PNG of `image` ({ width, height, data }). */
export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * The image shrunk so that its longer side is `maxSide` (the shorter one scales with it, at least 1 pixel). Each output pixel is the average of the
 * source pixels it covers. An image already within the bound is returned as it is.
 */
export function resizeRgba(image, maxSide) {
  const { width: w, height: h, data } = image;
  if (Math.max(w, h) <= maxSide) return image;
  const scale = maxSide / Math.max(w, h);
  const nw = w >= h ? maxSide : Math.max(1, Math.round(w * scale));
  const nh = h >= w ? maxSide : Math.max(1, Math.round(h * scale));
  const out = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor((y * h) / nh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / nh));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor((x * w) / nw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / nw));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * w + sx) * 4;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3];
          n++;
        }
      }
      const o = (y * nw + x) * 4;
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n);
    }
  }
  return { width: nw, height: nh, data: out };
}
