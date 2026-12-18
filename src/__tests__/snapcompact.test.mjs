import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pngSize } from '../../scripts/lib/png-resize.mjs';
import { snapcompactGuide, snapcompactTranscript } from '../../scripts/lib/omc-compaction-extras.mjs';
import { renderFrames } from '../../scripts/snapcompact-render.mjs';
import { ACTIVE_ENV, STATE, compactOnce, conversation, hostUsage } from './jev-compaction-tail-harness.mjs';

const SNAP_ENV = { ...ACTIVE_ENV, OMC_SNAPCOMPACT: '1', OMC_JEV_COMPACT_TARGET: '0.3' };
const FRAMES = [
  { path: `${STATE}/compaction-frames/a-0.png`, data: 'AAAA' },
  { path: `${STATE}/compaction-frames/a-1.png`, data: 'BBBB' },
];
const rendered = (frames) => () => ({ code: 0, stdout: JSON.stringify({ frames }) });

describe('OMC_SNAPCOMPACT: the older turns as frames (E01-18)', () => {
  it('replaces the older turns that the plan traces by one row with the two images and the reading guide; the tail stays', async () => {
    const messages = conversation(40, { chars: 3000 });
    const run = await compactOnce(messages, { env: SNAP_ENV, usage: hostUsage(150000), processRun: rendered(FRAMES) });
    const framed = run.out.messages.filter((m) => Array.isArray(m.images) && m.images.length);
    expect(framed).toHaveLength(1);
    expect(framed[0].images).toHaveLength(2);
    expect(framed[0].images[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
    expect(framed[0].text).toContain('2 images');
    expect(framed[0].text).toContain('Line prefixes');
    expect(run.out.messages.length).toBeLessThan(messages.length);
    expect(run.out.messages.slice(-6).map((m) => m.text)).toEqual(messages.slice(-6).map((m) => m.text));
    expect(run.calls.run).toHaveLength(1);
    expect(run.calls.run[0].command).toBe('node');
    expect(run.calls.run[0].args[0]).toMatch(/snapcompact-render\.mjs$/);
    expect(run.calls.run[0].args[2]).toBe(`${STATE}/compaction-frames`);
  });

  it('keeps the user rows of the older turns word for word, after the frame row', async () => {
    const messages = conversation(40, { chars: 3000 });
    messages.splice(20, 0, { role: 'user', text: 'Keep this exact sentence.', toolUses: [] });
    const run = await compactOnce(messages, { env: SNAP_ENV, usage: hostUsage(150000), processRun: rendered(FRAMES) });
    const texts = run.out.messages.map((m) => m.text);
    expect(texts).toContain('Keep this exact sentence.');
    expect(texts.indexOf('Keep this exact sentence.')).toBeGreaterThan(texts.findIndex((t) => t?.startsWith('Earlier turns')));
  });

  it('leaves the plain path in place without the switch', async () => {
    const messages = conversation(40, { chars: 3000 });
    const run = await compactOnce(messages, { env: { ...SNAP_ENV, OMC_SNAPCOMPACT: '' }, usage: hostUsage(150000), processRun: rendered(FRAMES) });
    expect(run.out.messages.some((m) => Array.isArray(m.images) && m.images.length)).toBe(false);
    expect(run.calls.run).toHaveLength(0);
  });

  it('leaves the rows as they are when the render fails or answers no frames', async () => {
    const messages = conversation(40, { chars: 3000 });
    const failed = await compactOnce(messages, { env: SNAP_ENV, usage: hostUsage(150000), processRun: () => ({ code: 1, stdout: '' }) });
    expect(failed.out.messages.some((m) => Array.isArray(m.images) && m.images.length)).toBe(false);
    const empty = await compactOnce(messages, { env: SNAP_ENV, usage: hostUsage(150000), processRun: rendered([]) });
    expect(empty.out.messages.some((m) => Array.isArray(m.images) && m.images.length)).toBe(false);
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
    const text = Array.from({ length: 130 }, () => 'x').join('\n');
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
