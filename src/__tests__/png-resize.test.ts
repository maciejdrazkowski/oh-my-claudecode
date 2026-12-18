import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { crc32, decodePng, encodePng, pngSize, resizeRgba } from '../../scripts/lib/png-resize.mjs';

function solid(width: number, height: number, rgba: [number, number, number, number]): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { width, height, data };
}

describe('png-resize codec', () => {
  it('computes the CRC-32 of the standard check string', () => {
    expect(crc32(Buffer.from('123456789', 'latin1'))).toBe(0xcbf43926);
  });

  it('round-trips RGBA pixels through encodePng and decodePng', () => {
    const image = { width: 3, height: 2, data: Uint8Array.from({ length: 24 }, (_, i) => (i * 37) % 256) };
    const png = encodePng(image);
    expect(pngSize(png)).toEqual({ width: 3, height: 2 });
    expect(decodePng(png)).toEqual(image);
  });

  it('reads the size of a PNG from its header and nothing else', () => {
    expect(pngSize(Buffer.from('GIF89a'))).toBeNull();
    expect(pngSize(encodePng(solid(7, 5, [1, 2, 3, 255])))).toEqual({ width: 7, height: 5 });
  });

  it('returns null for bytes that are not a supported PNG', () => {
    expect(decodePng(Buffer.from('not a png at all, just text'))).toBeNull();
    const png = Buffer.from(encodePng(solid(2, 2, [0, 0, 0, 255])));
    png[24] = 16; // a bit depth of 16 is not read
    expect(decodePng(png)).toBeNull();
  });

  it('shrinks the longer side to the bound and keeps the aspect ratio', () => {
    const small = resizeRgba(solid(2400, 1600, [200, 100, 50, 255]), 768);
    expect(small.width).toBe(768);
    expect(small.height).toBe(512);
    const tall = resizeRgba(solid(300, 900, [0, 0, 0, 255]), 300);
    expect(tall.height).toBe(300);
    expect(tall.width).toBe(100);
  });

  it('averages the pixels a downscaled pixel covers', () => {
    const data = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) data.set(x < 2 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * 4 + x) * 4);
    const half = resizeRgba({ width: 4, height: 4, data }, 2);
    expect([...half.data.slice(0, 4)]).toEqual([0, 0, 0, 255]);
    expect([...half.data.slice(4, 8)]).toEqual([255, 255, 255, 255]);
  });

  it('leaves an image within the bound as it is', () => {
    const image = solid(600, 400, [9, 9, 9, 255]);
    expect(resizeRgba(image, 768)).toBe(image);
  });

  it('writes a PNG whose IDAT inflates to the scanlines it was given', () => {
    const png = encodePng(solid(2, 1, [5, 6, 7, 8]));
    let at = 8;
    let idat: Buffer | undefined;
    while (at < png.length) {
      const length = png.readUInt32BE(at);
      if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat = png.subarray(at + 8, at + 8 + length);
      at += 12 + length;
    }
    expect([...inflateSync(idat as Buffer)]).toEqual([0, 5, 6, 7, 8, 5, 6, 7, 8]);
  });
});
