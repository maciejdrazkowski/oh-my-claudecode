#!/usr/bin/env node
// Draws a transcript as PNG frames for the compaction module (OMC_SNAPCOMPACT=1): node scripts/snapcompact-render.mjs <transcript file> <frame dir>.
// The text is hard-wrapped to 120 characters, and each frame holds up to 60 of those lines. Up to four frames are drawn; a longer
// transcript is an error, and the compaction then goes the plain way.
// It prints one JSON line on stdout: { "frames": [ { "path": "<png file>", "data": "<base64 PNG>" } ] }.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderTextPng, wrapText } from '../tools/diagnostics/png-text-render.mjs';

export const FRAME_COLS = 120;
export const FRAME_LINES = 60;
export const FRAME_MAX = 4;

/** Draws the transcript text as frames in `dir`; returns the frame paths and their PNG bytes. Throws when there are too many frames. */
export function renderFrames(text, dir) {
  const lines = wrapText(text, FRAME_COLS);
  if (lines.length > FRAME_LINES * FRAME_MAX) throw new Error(`the transcript needs more than ${FRAME_MAX} frames`);
  const stem = createHash('sha256').update(text).digest('hex').slice(0, 12);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const frames = [];
  for (let i = 0, n = 0; i < lines.length; i += FRAME_LINES, n++) {
    const png = renderTextPng(lines.slice(i, i + FRAME_LINES).join('\n'), { maxCols: FRAME_COLS });
    const path = join(dir, `${stem}-${n}.png`);
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, png, { mode: 0o600 });
    renameSync(temp, path);
    frames.push({ path, data: png.toString('base64') });
  }
  return { frames };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [input, dir] = process.argv.slice(2);
    if (!input || !dir) throw new Error('usage: snapcompact-render.mjs <transcript file> <frame dir>');
    process.stdout.write(`${JSON.stringify(renderFrames(readFileSync(input, 'utf8'), dir))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
