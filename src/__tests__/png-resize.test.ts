import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { crc32, decodePng, encodePng, imageMaxPx, pngSize, resizeRgba } from '../../scripts/lib/png-resize.mjs';

const HOOK_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');

function solid(width: number, height: number, rgba: [number, number, number, number]): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { width, height, data };
}

describe('imageMaxPx (OMC_IMAGE_MAX_PX)', () => {
  it('reads an integer from 64 to 8000 and takes the default (768) for anything else', () => {
    expect(imageMaxPx(undefined)).toBe(768);
    expect(imageMaxPx('512')).toBe(512);
    expect(imageMaxPx(' 1024 ')).toBe(1024);
    expect(imageMaxPx('63')).toBe(768);
    expect(imageMaxPx('8001')).toBe(768);
    expect(imageMaxPx('512px')).toBe(768);
    expect(imageMaxPx('')).toBe(768);
  });
});

describe('PreToolUse downscale of a full Read of a PNG (OMC_IMAGE_DOWNSCALE=1)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-image-downscale-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runRead(toolInput: Record<string, unknown>, env: Record<string, string> = {}): Record<string, unknown> {
    const home = join(dir, '.test-home');
    mkdirSync(home, { recursive: true });
    const stdout = execFileSync(process.execPath, [HOOK_PATH], {
      cwd: dir,
      input: JSON.stringify({ tool_name: 'Read', toolInput, cwd: dir, session_id: 'session-image' }),
      encoding: 'utf-8',
      timeout: 20000,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_STATE_DIR: '',
        CLAUDE_PLUGIN_ROOT: '',
        OMC_QUIET: '',
        OMC_READ_BUDGET: '',
        OMC_IMAGE_DOWNSCALE: '',
        OMC_IMAGE_MAX_PX: '',
        ...env,
      },
    });
    return JSON.parse(stdout);
  }

  function updatedInputOf(output: Record<string, unknown>): Record<string, unknown> | undefined {
    return (output.hookSpecificOutput as { updatedInput?: Record<string, unknown> } | undefined)?.updatedInput;
  }

  function writePng(name: string, width: number, height: number): string {
    const path = join(dir, name);
    writeFileSync(path, encodePng({ width, height, data: new Uint8Array(width * height * 4).fill(180) }));
    return path;
  }

  it('points a full Read of a PNG wider than the bound at a copy whose longer side is the bound', () => {
    const source = writePng('wide.png', 2400, 1600);
    const updated = updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }));
    expect(updated?.file_path).toEqual(expect.stringMatching(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/));
    const copy = decodePng(readFileSync(String(updated?.file_path)));
    expect(copy?.width).toBe(768);
    expect(copy?.height).toBe(512);
  });

  it('honours OMC_IMAGE_MAX_PX', () => {
    const source = writePng('wide-512.png', 2400, 1600);
    const updated = updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_IMAGE_MAX_PX: '512' }));
    expect(decodePng(readFileSync(String(updated?.file_path)))?.width).toBe(512);
  });

  it('leaves a PNG within the bound alone', () => {
    const source = writePng('small.png', 600, 400);
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it('leaves a JPEG alone', () => {
    const source = join(dir, 'photo.jpg');
    writeFileSync(source, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]));
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it('does nothing without the switch and for a targeted read', () => {
    const source = writePng('wide-off.png', 2400, 1600);
    expect(updatedInputOf(runRead({ file_path: source }))).toBeUndefined();
    expect(updatedInputOf(runRead({ file_path: source, limit: 20 }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });
});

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
