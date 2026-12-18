// Probe of the image context. It is a measuring mod for a live host, loaded with --plugin-dir, that changes no product code:
// `/image-context-probe` (OMC_IMAGE_PROBE=1) measures what an image costs in input tokens and how well the model reads text drawn as an image.
//
// 1. input tokens of a page image at six sizes (256 to 1 568 px on the longer side), as the difference to a text-only request;
// 2. the literal reading of 20 facts drawn in a 3 000 character transcript (text tokens and the text/image ratio);
// 3. the reading of 10 facts at 1 568, 768 and 512 px.
// The result goes to .omc/image-context-probe.json. Whether an image may sit in the `{messages}` a compaction returns is not measured here:
// it needs a compaction on the live host and is reported as `owner`.
//
// The measurement needs the host's model and its usage, so it cannot run in a test: the tests drive runImageContextProbe with a fake `complete`.

import { decodePng, encodePng, resizeRgba } from '../../scripts/lib/png-resize.mjs';
import { renderTextPng } from './png-text-render.mjs';

export const PROBE_SIZES = [256, 512, 768, 1024, 1280, 1568];
export const PROBE_OUTPUT = '.omc/image-context-probe.json';
const FACTS = 20;
const SCREEN_FACTS = 10;
const SCREEN_SIZES = [1568, 768, 512];
// Wide enough for the largest probe size (1 568 px): 16 px margin and 12 px per character.
const PAGE_COLS = 130;
const FILLER = 'the quick note carries on with ordinary words about the work of the day, nothing more than that ';

/**
 * A transcript of `items` lines, each with a code the reader has to copy, and the question and the expected code for each line. Deterministic:
 * the codes are four digits from a multiplier that is coprime with the modulus, so no two of them coincide.
 */
export function probeTranscript(items = FACTS) {
  const lines = [];
  const answers = [];
  for (let k = 1; k <= items; k++) {
    const expected = `ZK-${String(1000 + ((k * 7919) % 9000)).padStart(4, '0')}`;
    lines.push(`item ${k}: code ${expected}. ${FILLER.slice(0, 120)}`);
    answers.push({ question: `What is the code of item ${k}? Answer with the code only.`, expected });
  }
  return { text: lines.join('\n'), answers };
}

/** The table the probe prints: a header and one row per size, `size_px,input_tokens`. */
export function probeTable(rows) {
  return ['size_px,input_tokens', ...rows.map((r) => `${r.size_px},${r.input_tokens}`)].join('\n');
}

/** Share of the answers that carry the expected code (case sensitive). */
function accuracyOf(replies, answers) {
  const hits = answers.filter((a, i) => String(replies[i] ?? '').includes(a.expected)).length;
  return Math.round((hits / answers.length) * 1000) / 1000;
}

/**
 * Runs the probe. `complete({ prompt, images })` answers with `{ text, inputTokens }`, where `images` are PNG buffers, and `write(path, text)` stores the
 * result. Returns `{ exitCode, table, result }`: exitCode 0 when every size was measured and the largest size costs more than the 512 px one.
 */
export async function runImageContextProbe({ complete, write, sizes = PROBE_SIZES }) {
  const transcript = probeTranscript(FACTS);
  const page = decodePng(renderTextPng(transcript.text, { maxCols: PAGE_COLS }));
  if (!page) throw new Error('the probe page does not decode');
  const base = (await complete({ prompt: 'Reply OK.' })).inputTokens;
  const rows = [];
  for (const size of sizes) {
    const image = encodePng(resizeRgba(page, size));
    const reply = await complete({ prompt: 'Reply OK.', images: [image] });
    rows.push({ size_px: size, input_tokens: reply.inputTokens - base });
  }
  const text = await complete({ prompt: `${transcript.text}\n\nReply OK.` });
  const textTokens = text.inputTokens - base;
  const pngs = new Map();
  const imageOf = (size) => {
    if (!pngs.has(size)) pngs.set(size, encodePng(resizeRgba(page, size)));
    return pngs.get(size);
  };
  const literal = [];
  for (const a of transcript.answers) literal.push((await complete({ prompt: a.question, images: [imageOf(1568)] })).text);
  const screen = {};
  for (const size of SCREEN_SIZES) {
    const replies = [];
    for (const a of transcript.answers.slice(0, SCREEN_FACTS)) replies.push((await complete({ prompt: a.question, images: [imageOf(size)] })).text);
    screen[size] = accuracyOf(replies, transcript.answers.slice(0, SCREEN_FACTS));
  }
  const at = (size) => rows.find((r) => r.size_px === size)?.input_tokens;
  const imageTokens = at(1568) ?? rows.at(-1)?.input_tokens;
  const result = {
    sizes: rows,
    text_tokens: textTokens,
    text_image_ratio: imageTokens ? Math.round((textTokens / imageTokens) * 100) / 100 : null,
    literal_accuracy: accuracyOf(literal, transcript.answers),
    screenshot_accuracy: screen,
    messages_image: 'owner',
  };
  await write(PROBE_OUTPUT, `${JSON.stringify(result, null, 2)}\n`);
  const measured = rows.length === sizes.length && at(1568) !== undefined && at(512) !== undefined;
  const exitCode = measured && at(1568) > at(512) ? 0 : 1;
  return { exitCode, table: probeTable(rows), result };
}

/** The host's hooks: the command /image-context-probe, registered at session start when OMC_IMAGE_PROBE is 1. */
export function register(on) {
  const handler = async ($, e) => {
    if (e?.command !== 'image-context-probe') return undefined;
    const complete = async ({ prompt, images = [] }) => {
      const reply = await $.model.complete({
        prompt,
        maxTokens: 64,
        ...(images.length ? { images: images.map((png) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } })) } : {}),
      });
      return { text: String(reply?.text ?? ''), inputTokens: reply?.usage?.input_tokens };
    };
    const { exitCode, table } = await runImageContextProbe({ complete, write: (path, text) => $.fs.write(path, text) });
    return { text: `${table}\nexit ${exitCode}`, isTextDisplayOnly: true };
  };
  on('command.run', { command: 'image-context-probe' }, handler);
  on('session.start', async ($, e, next) => {
    try {
      if ((await $.env.get('OMC_IMAGE_PROBE')) === '1') $.command.register({ name: 'image-context-probe' });
    } catch { /* no command API: the probe stays out */ }
    return next(e);
  });
}
