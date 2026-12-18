/**
 * Pure helpers of the facts saved before a compaction (OMC_MEMORY_FLUSH=active|shadow). The hooks module
 * (hooks/jev-compaction.mjs) asks the model for the facts and writes the answer; SessionStart after the compaction reads it back
 * (scripts/lib/memory-flush-restore.mjs). No imports and no Node APIs: the hooks module imports this file, and a hooks module may
 * import only plain files of its plugin.
 */
/* global TextEncoder */

export const MEMORY_FLUSH_MAX_CHARS = 1200;
export const MEMORY_FLUSH_MAX_BYTES = 1200;
// The flush starts this many tokens before the threshold of the host: the value of the softThresholdTokens default in openclaw (MIT),
// docs/reference/session-management-compaction/housekeeping.md.
export const MEMORY_FLUSH_SOFT_TOKENS = 4000;
export const MEMORY_FLUSH_HEADER = '[OMC: facts saved before the compaction]';
const MAX_POINTS = 8;

/** The mode of OMC_MEMORY_FLUSH: `active` or `shadow` (case and surrounding spaces do not matter); any other value is off. */
export function memoryFlushModeOf(raw) {
  const mode = String(raw ?? '').trim().toLowerCase();
  return mode === 'active' || mode === 'shadow' ? mode : 'off';
}

/** The request for the facts: at most MAX_POINTS points that the files of the session do not hold. */
export function memoryFlushPrompt() {
  return `Before the conversation is compacted, list the facts of this session that the files cannot tell: decisions, constraints, paths and open questions. At most ${MAX_POINTS} points, one line each, no preamble.`;
}

/** Whether `tokens` of the context reach the threshold of the host less MEMORY_FLUSH_SOFT_TOKENS. */
export function memoryFlushDue(tokens, threshold) {
  return Number.isFinite(tokens) && Number.isFinite(threshold) && tokens >= threshold - MEMORY_FLUSH_SOFT_TOKENS;
}

/** The file name of a session: its id with every character outside A-Za-z0-9_- replaced, so the id cannot leave the directory. */
export function memoryFlushFileName(sessionId) {
  return `${String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}.md`;
}

/** The text kept of an answer: trimmed, and cut to MEMORY_FLUSH_MAX_CHARS characters (code points, so no pair is cut). */
export function memoryFlushText(answer) {
  return [...String(answer ?? '').trim()].slice(0, MEMORY_FLUSH_MAX_CHARS).join('');
}

/**
 * The SessionStart block for a saved text: the header and the text, cut to MEMORY_FLUSH_MAX_BYTES bytes in whole characters.
 * Null for an empty text.
 */
export function memoryFlushBlock(text) {
  const head = `${MEMORY_FLUSH_HEADER}\n`;
  const body = [...String(text ?? '').trim()];
  const bytes = (chars) => new TextEncoder().encode(head + chars.join('')).length;
  while (body.length && bytes(body) > MEMORY_FLUSH_MAX_BYTES) body.pop();
  return body.length ? head + body.join('') : null;
}

// Frames of older turns (OMC_SNAPCOMPACT=1). The reading guide follows the snapcompact summary of oh-my-pi, condensed to the frames this module
// draws: packages/snapcompact/src/prompts/snapcompact-summary.md (MIT License, Copyright (c) 2025-2026 Can Bölük and (c) 2026 Stencil Labs, Inc.;
// the MIT notice of the package applies to the wording below).

/** The older rows as the text of the frames: one line per message text, per tool call and per tool output, prefixed user:, ai:, call: and out:. */
export function snapcompactTranscript(rows) {
  const lines = [];
  for (const m of rows) {
    if (m.text) lines.push(`${m.role === 'assistant' ? 'ai' : 'user'}: ${m.text}`);
    for (const u of m.toolUses ?? []) lines.push(`call: ${u.tool}(${JSON.stringify(u.input ?? {})})`);
    for (const r of m.toolResults ?? []) lines.push(`out: ${r.text ?? ''}`);
  }
  return lines.join('\n');
}

/** The text of the one row that replaces older turns: how many images, how many rows they hold, and how to read them. */
export function snapcompactGuide(frames, rows) {
  return [
    `Earlier turns of this conversation (${rows} rows) are in ${frames} image${frames === 1 ? '' : 's'} below, oldest first. Read them fully and continue the live conversation from them.`,
    'Each image is one page of plain text in a fixed-width font: up to 120 characters per line and 60 lines, read left to right and top to bottom. There is no word wrap, so a word may break across two lines.',
    'Line prefixes: user: the user, ai: the assistant, call: a tool call, out: a tool output.',
    'The words are verbatim: rely on them exactly. If an exact earlier detail matters and an image is unclear, re-read the file or re-run the command instead of guessing.',
  ].join('\n');
}
