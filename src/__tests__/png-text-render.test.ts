import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { renderTextPng, wrapText } from '../../tools/diagnostics/png-text-render.mjs';

/** The IHDR fields and the inflated pixel rows (RGBA, filter byte per row) of a PNG made by renderTextPng. */
function parse(png: Buffer): { width: number; height: number; rows: Buffer } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  let at = 8;
  const idat: Buffer[] = [];
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return { width, height, rows: inflateSync(Buffer.concat(idat)) };
}

/** The RGBA value of the pixel at (x, y) in the inflated rows, read through the filter byte of each row (the encoder writes filter 0). */
function pixel(rows: Buffer, width: number, x: number, y: number): number[] {
  const stride = width * 4 + 1;
  const at = y * stride + 1 + x * 4;
  return [rows[at], rows[at + 1], rows[at + 2], rows[at + 3]];
}

describe('png-text-render', () => {
  it('wraps the text by characters, never into an empty row, with tabs as four spaces', () => {
    expect(wrapText('abcdef\n\ng', 4)).toEqual(['abcd', 'ef', '', 'g']);
    expect(wrapText('a\tb', 10)).toEqual(['a    b']);
    expect(wrapText('', 10)).toEqual(['']);
  });

  it('draws abc three glyph cells wide with a margin, and the first letter leaves ink where it stands', () => {
    const png = renderTextPng('abc');
    const { width, height, rows } = parse(png);
    // Three cells of 12 pixels (a 6-pixel advance at scale 2) plus a margin of 8 pixels on each side; one line of 18 pixels plus the margin.
    expect(width).toBe(2 * 8 + 3 * 12);
    expect(height).toBe(2 * 8 + 18);
    // The margin is white.
    expect(pixel(rows, width, 0, 0)).toEqual([255, 255, 255, 255]);
    // Inside the first cell, where the letter a stands, at least one pixel is ink.
    let ink = 0;
    for (let y = 8; y < 8 + 18; y++) for (let x = 8; x < 8 + 12; x++) if (pixel(rows, width, x, y)[0] !== 255) ink++;
    expect(ink).toBeGreaterThan(0);
  });

  it('draws a character outside the font as a question mark', () => {
    const odd = parse(renderTextPng('\u0105'));
    const question = parse(renderTextPng('?'));
    expect(odd.rows.equals(question.rows)).toBe(true);
  });

  it('wraps a long text into rows of the given width', () => {
    const { width, height } = parse(renderTextPng('x'.repeat(250), { maxCols: 100 }));
    expect(width).toBe(2 * 8 + 100 * 12);
    expect(height).toBe(2 * 8 + 3 * 18);
  });
});
