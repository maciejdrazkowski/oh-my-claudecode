import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pngSize } from '../../scripts/lib/png-resize.mjs';
import { snapcompactGuide, snapcompactTranscript } from '../../scripts/lib/omc-compaction-extras.mjs';
import { renderFrames } from '../../scripts/snapcompact-render.mjs';
import { ACTIVE_ENV, STATE, compactOnce, conversation, hostUsage } from './jev-compaction-tail-harness.mjs';

// The target is a share of the characters (OMC_JEV_COMPACT_TARGET): 10 % of 120 000 characters leaves the short copies over the target, so the plan traces.
const SNAP_ENV = { ...ACTIVE_ENV, OMC_SNAPCOMPACT: '1', OMC_JEV_COMPACT_TARGET: '0.1' };
const FRAMES = [
  { path: `${STATE}/compaction-frames/a-0.png`, data: 'AAAA' },
  { path: `${STATE}/compaction-frames/a-1.png`, data: 'BBBB' },
];
const rendered = (frames) => () => ({ code: 0, stdout: JSON.stringify({ frames }) });
const imageRows = (messages) => messages.filter((m) => Array.isArray(m.images) && m.images.length);

/** A manual compaction: the scores decide what is traced. */
function compactTraced(messages, env, processRun) {
  return compactOnce(messages, { env, usage: hostUsage(150000), processRun }, { trigger: 'manual' });
}

describe('OMC_SNAPCOMPACT: the older turns as frames (E01-18)', () => {
  it('replaces the older turns that the plan traces by one row with the two images and the reading guide; the tail stays', async () => {
    const messages = conversation(40, { chars: 3000 });
    const result = await compactTraced(messages, SNAP_ENV, rendered(FRAMES));
    expect(result.records().find((r) => r.event === 'compact')).toMatchObject({ result: 'jev' });
    expect(result.records().find((r) => r.event === 'compact').traced).toBeGreaterThan(0);
    const framed = imageRows(result.out.messages);
    expect(framed).toHaveLength(1);
    expect(framed[0].images).toHaveLength(2);
    expect(framed[0].images[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
    expect(framed[0].text).toContain('2 images');
    expect(framed[0].text).toContain('Line prefixes');
    expect(result.out.messages.length).toBeLessThan(messages.length);
    expect(result.out.messages.slice(-6).map((m) => m.text)).toEqual(messages.slice(-6).map((m) => m.text));
    expect(result.calls.run).toHaveLength(1);
    expect(result.calls.run[0].command).toBe('node');
    expect(result.calls.run[0].args[0]).toMatch(/snapcompact-render\.mjs$/);
    expect(result.calls.run[0].args[2]).toBe(`${STATE}/compaction-frames`);
  });

  it('keeps the user rows of the older turns word for word, after the frame row', async () => {
    const messages = conversation(40, { chars: 3000 });
    messages.splice(20, 0, { role: 'user', text: 'Keep this exact sentence.', toolUses: [] });
    const result = await compactTraced(messages, SNAP_ENV, rendered(FRAMES));
    const texts = result.out.messages.map((m) => m.text);
    expect(texts).toContain('Keep this exact sentence.');
    expect(texts.indexOf('Keep this exact sentence.')).toBeGreaterThan(texts.findIndex((t) => typeof t === 'string' && t.startsWith('Earlier turns')));
  });

  it('leaves the plain path in place without the switch', async () => {
    const messages = conversation(40, { chars: 3000 });
    const result = await compactTraced(messages, { ...SNAP_ENV, OMC_SNAPCOMPACT: '' }, rendered(FRAMES));
    expect(imageRows(result.out.messages)).toHaveLength(0);
    expect(result.calls.run).toHaveLength(0);
  });

  it('leaves the rows as they are when the render fails or answers no frames', async () => {
    const messages = conversation(40, { chars: 3000 });
    const failed = await compactTraced(messages, SNAP_ENV, () => ({ code: 1, stdout: '' }));
    expect(imageRows(failed.out.messages)).toHaveLength(0);
    const empty = await compactTraced(messages, SNAP_ENV, rendered([]));
    expect(imageRows(empty.out.messages)).toHaveLength(0);
  });
});

describe('snapcompact frames and text', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-snapcompact-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('draws a transcript of 130 lines as frames of 60, 60 and 10 lines, and refuses more than four frames', () => {
    const text = Array.from({ length: 130 }, () => 'x'.repeat(120)).join('\n');
    const { frames } = renderFrames(text, dir);
    expect(frames).toHaveLength(3);
    expect(pngSize(readFileSync(frames[0].path))).toEqual({ width: 2 * 8 + 120 * 12, height: 2 * 8 + 60 * 18 });
    expect(pngSize(readFileSync(frames[2].path))).toEqual({ width: 2 * 8 + 120 * 12, height: 2 * 8 + 10 * 18 });
    expect(Buffer.from(frames[0].data, 'base64').equals(readFileSync(frames[0].path))).toBe(true);
    expect(() => renderFrames(Array.from({ length: 241 }, () => 'y').join('\n'), dir)).toThrow(/more than 4 frames/);
  });

  it('prefixes each row of the transcript by its speaker and each tool call and output', () => {
    const text = snapcompactTranscript([
      { role: 'assistant', text: 'Looking.', toolUses: [{ tool_use_id: 't1', tool: 'Read', input: { file_path: '/a.txt' } }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't1', text: 'alpha' }] },
      { role: 'user', text: 'Thanks.', toolUses: [] },
    ]);
    expect(text).toBe('ai: Looking.\ncall: Read({"file_path":"/a.txt"})\nout: alpha\nuser: Thanks.');
  });

  it('states how many images and rows the guide covers', () => {
    expect(snapcompactGuide(1, 5)).toContain('(5 rows) are in 1 image below');
    expect(snapcompactGuide(2, 9)).toContain('are in 2 images below');
  });
});
