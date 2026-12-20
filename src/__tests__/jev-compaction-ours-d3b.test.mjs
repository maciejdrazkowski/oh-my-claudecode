/* global setTimeout */
/**
 * omc-lokalne: tests of OMC_JEV_COMPACT_JEV_STAGES (hooks/jev-compaction.mjs): Jev rates the blocks of the rows before the tail on four levels and the code carries the levels out.
 * Driven the way the host drives the module (register(on), a fake `$`); the only fake of the Jev side is the stub of $.http.fetch (jev() in the harness: the level of a block is the
 * marker LV3, LV2 or LV1 in its text, none is 0). The first describe runs the same inputs as the module had before the change and compares them with the golden file made then.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextEncoder } from 'node:util';
import { describe, expect, it } from 'vitest';

import * as mod from '../../hooks/jev-compaction.mjs';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { ACTIVE_ENV, DIR, HEAD, OFF_VALUES, TAIL, agentRow, apiOf, assistantRow, compactOnce, conversation, fakeDollar, goldenInputs, goldenRun, jev, load, okResponse, ownerRow, para, sha, tag, until, withRows, filler } from './jev-compaction-ours-d3b-harness.mjs';

const { blockTrace, listTokens, ratesFrom, readConfig, splitBlocks } = mod;
const GOLDEN = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'jev-compaction-ours-d3b.golden.json'), 'utf8'));
const ON = { ...ACTIVE_ENV, OMC_JEV_COMPACT_JEV_STAGES: 'active' };
const CASCADE = { OMC_JEV_COMPACT_TARGET_PERCENT: '20' };

const pathOf = (text) => `${DIR}/${sha(text).slice(0, 32)}.txt`;
// The file as a trace names it: the letter and the name; the directory is in the header row of the compaction.
const traceFileOf = (text) => `b/${sha(text).slice(0, 32)}.txt`;
const moved = (r) => [...r.files.entries()].filter(([p]) => p.startsWith(`${DIR}/`) && p.endsWith('.txt'));
const compactRecord = (r) => r.records().find((x) => x.event === 'compact');
const rowWith = (r, text) => r.out.messages.find((m) => typeof m.text === 'string' && m.text.includes(text));
const sentTexts = (r) => r.blockRequests().flatMap((c) => Object.values(c.body.state.blocks).map((b) => b.text));
const run = (rows, options = {}, event, n = 30) => compactOnce(mod, withRows(rows, n), { env: ON, ...options }, event);

describe('JEV_STAGES off: the module does what it did before the change', () => {
  for (const input of goldenInputs()) {
    it(`${input.name}: the same messages, record, requests and files as the golden file, with the switch unset or of any value but active`, async () => {
      for (const value of OFF_VALUES) expect(await goldenRun(mod, input, value === undefined ? {} : { OMC_JEV_COMPACT_JEV_STAGES: value }), `value ${JSON.stringify(value)}`).toEqual(GOLDEN[input.name]);
    });
  }
  it('a point in shadow mode ignores the switch: the same as the golden file of shadow mode', async () => {
    const input = goldenInputs().find((i) => i.name === 'shadow-all-stages');
    // With the blocks stage of upstream off the run is the golden file as it is: the record gains nothing.
    expect(await goldenRun(mod, input, { OMC_JEV_COMPACT_JEV_STAGES: 'active', OMC_JEV_COMPACT_BLOCKS: 'off' })).toEqual(GOLDEN[input.name]);
    const run = await goldenRun(mod, input, { OMC_JEV_COMPACT_JEV_STAGES: 'active' });
    // With the blocks stage on (the harness sets it beside the stages switch) the messages, the requests and the files are those of the golden file; the record only gains the
    // fields of the blocks stage in shadow (blocks, f2: nothing moved, nothing written, the candidates are counted) and of the stages switch (jev_stages: set, not applied).
    expect(run.record.jev_stages).toEqual({ applied: false });
    expect(run.record.blocks).toMatchObject({ mode: 'shadow', installed: false, moved: 0, written: 0, levels: [0, 0, 0, 0], verdicts: { known: 0 } });
    expect(run.record.f2).toEqual({ mode: 'shadow', candidates: { result: 28, block: 0, series: 0 } });
    for (const field of ['blocks', 'f2', 'jev_stages']) delete run.record[field];
    expect(run).toEqual(GOLDEN[input.name]);
  });
  it('is read as a boolean whatever the point and applies only with an active point; with it the stage traces count as no words of the user', async () => {
    const get = async (env, settingsEnv) => (await readConfig(fakeDollar({ env, settingsEnv }).$)).jevStages;
    expect(await get(ACTIVE_ENV)).toBe(false);
    expect(await get(ON)).toBe(true);
    // The configuration only says the switch is set; an active point is needed for it to apply (the record of the compaction says whether it did).
    expect(await get({ ...ON, OMC_JEV: 'compaction' })).toBe(true);
    expect(compactRecord(await compactOnce(mod, withRows([]), { env: { ...ON, OMC_JEV: 'compaction' } })).jev_stages).toEqual({ applied: false });
    expect(compactRecord(await compactOnce(mod, withRows([]), { env: ON })).jev_stages).toEqual({ applied: true });
    expect(await get({ ...ON, OMC_JEV_COMPACT_JEV_STAGES: 'Active' })).toBe(false);
    expect(await get(ACTIVE_ENV, { OMC_JEV_COMPACT_JEV_STAGES: 'active' })).toBe(true);
    expect((await readConfig(fakeDollar({ env: ON }).$)).notUserPrefixes).toContain('[agent message moved at compaction');
    expect((await readConfig(fakeDollar({ env: ACTIVE_ENV }).$)).notUserPrefixes).not.toContain('[agent message moved at compaction');
  });
});

describe('JEV_STAGES: the blocks of a text', () => {
  const cut = (text) => splitBlocks(text).map((b) => `${b.kind}:${text.slice(b.start, b.end)}`);
  it('a paragraph ends at a blank line, a trailing line break is not part of the block, blank space is no block', () => {
    expect(cut('one\ntwo\n\n\n  \nthree\n')).toEqual(['text:one\ntwo', 'text:three']);
    expect(cut('one\r\n\r\ntwo')).toEqual(['text:one', 'text:two']);
    expect(cut('  \n\n')).toEqual([]);
  });
  it('a closed fenced code block is one block with its blank lines; an unclosed fence is read as a paragraph', () => {
    expect(cut('intro\n\n```js\na\n\nb\n```\n\nafter')).toEqual(['text:intro', 'text:```js\na\n\nb\n```', 'text:after']);
    expect(cut('~~~\nx\n\ny\n~~~')).toEqual(['text:~~~\nx\n\ny\n~~~']);
    expect(cut('```\nno end\n\nnext')).toEqual(['text:```\nno end', 'text:next']);
    expect(cut('```\none\n~~~\nnot a closer\n```')).toEqual(['text:```\none\n~~~\nnot a closer\n```']);
  });
  it('a closed <pasted_content> tag is one block (also inside a line); the text around it is read in its own paragraphs', () => {
    const t = tag('line 1\n\nline 2');
    expect(cut(`before ${t} after`)).toEqual(['text:before ', `tag:${t}`, 'text: after']);
    expect(cut(`${t}\n\nnext`)).toEqual([`tag:${t}`, 'text:next']);
    expect(cut('<pasted_content id="1">never closed')).toEqual(['text:<pasted_content id="1">never closed']);
  });
  it('a paragraph that holds a trace line of any stage is no block, whole; with blank lines around the trace line the text beside it stays a block', () => {
    const lines = ['[compacted] Bash(ls) - result of 5 chars removed', '[reply moved at compaction: 9 chars, full text in /p; start: "a"; end: "b"]', blockTrace(900, '', 'b/x.txt'), '[agent message moved at compaction, not from the user: /p/y.txt (9 chars)]'];
    for (const line of lines) {
      expect(cut(`words\n${line}\nmore words`), line).toEqual([]);
      expect(cut(`words\n\n${line}\n\nmore words`), line).toEqual(['text:words', 'text:more words']);
    }
  });
});

describe('JEV_STAGES: the trace of a block', () => {
  it('level 0 is the length and the file; level 1 adds the first 60 characters, quoted; a direct reply the first and the last 120', () => {
    const text = `<b>${'a'.repeat(100)}</b>${'z'.repeat(200)}`;
    expect(blockTrace(305, text, 'b/x.txt')).toBe('[block moved at compaction: 305 chars in b/x.txt]');
    expect(blockTrace(305, text, 'b/x.txt', 'start')).toBe(`[block moved at compaction: 305 chars in b/x.txt; start: ${JSON.stringify(text.slice(0, 60)).replace(/</g, '\\u003c')}]`);
    expect(blockTrace(305, text, 'b/x.txt', 'floor')).toBe(`[block moved at compaction: 305 chars in b/x.txt; start: ${JSON.stringify(text.slice(0, 120)).replace(/</g, '\\u003c')}; end: ${JSON.stringify(text.slice(-120))}]`);
  });
  it('a block of an agent opens as the trace of an agent message, which is no message of the user', () => {
    expect(blockTrace(305, 'text', 'b/x.txt', 'bare', true)).toBe('[agent message moved at compaction, not from the user: b/x.txt (305 chars)]');
    expect(blockTrace(305, 'text', 'b/x.txt', 'start', true)).toBe('[agent message moved at compaction, not from the user: b/x.txt (305 chars); start: "text"]');
  });
  it('the estimate prices a block trace at the trace rate, as the other traces of the module', () => {
    const trace = blockTrace(900, 'x', 'b/x.txt', 'start');
    const acting = { ...ratesFrom('{}'), blockTraces: true }; // the blocks act: a moved block is a trace of the module (with the switch off it is plain text)
    expect(listTokens([{ role: 'user', content: trace }], acting)).toBeCloseTo(0.58 * trace.length + 45.4 - 40.5, 6);
    expect(listTokens([{ role: 'assistant', content: `text\n${trace}` }], acting)).toBeCloseTo(0.315 * 4 + 0.58 * (trace.length + 1) + 45.4 - 40.5, 6);
  });
});

describe('JEV_STAGES: the levels of Jev carried out', () => {
  const P3 = para('alpha', 700, 'LV3');
  const P1 = para('beta', 700, 'LV1');
  const P2 = para('gamma', 700, 'LV2');
  const P0 = para('delta', 700);
  const ROW = [P3, P1, P2, P0].join('\n\n');

  it('level 3 and 2 stay word for word, level 1 goes to a file with its start, level 0 with its length only', async () => {
    const r = await run([ownerRow(ROW)]);
    const row = rowWith(r, P3);
    expect(row.text).toBe([P3, blockTrace(P1.length, P1, traceFileOf(P1), 'start'), P2, blockTrace(P0.length, P0, traceFileOf(P0), 'bare')].join('\n\n'));
    expect(Object.fromEntries(moved(r))).toEqual({ [pathOf(P1)]: P1, [pathOf(P0)]: P0 });
    const record = compactRecord(r);
    expect(record.result).toBe('jev');
    expect(record.blocks).toMatchObject({ levels: [1, 1, 1, 1], runs: 2, moved: 2, moved_chars: P1.length + P0.length, written: 2, installed: true });
    expect(record.blocks.verdicts).toMatchObject({ eligible: 4, asked: 4, ask: { answered: 4, requests: 1 } });
  });

  it('Jev gets the whole block and its signals in one request, the question names the block, the levels describe the effect', async () => {
    const r = await run([ownerRow(ROW)]);
    expect(r.blockRequests()).toHaveLength(1);
    const body = r.blockRequests()[0].body;
    expect(Object.keys(body.state.blocks).sort()).toEqual(['b1', 'b2', 'b3', 'b4']);
    const [name, block] = Object.entries(body.state.blocks).find(([, b]) => b.text === P3);
    expect(block).toMatchObject({ kind: 'owner_message', author: 'owner', length: P3.length, pasted: false, first_message: false, has_file: true, repeated: false, part: null, current_turn: false, age_turns: 1 });
    expect(body.state.task.join('\n')).toContain('Good, now sum up the results.');
    expect(typeof body.state.block_rules).toBe('string');
    const q = body.questions[name];
    expect(q.type).toBe('score');
    expect(q.instructions.question).toContain(`\`blocks.${name}\``);
    expect(q.instructions.compare).toEqual([`\`blocks.${name}\``, '`task`']);
    expect(q.criteria).toHaveLength(4);
    expect(q.criteria.map((c) => c.what.slice(0, 12))).toEqual(['Not needed: ', 'Probably not', 'May be usefu', 'Needed word ']);
  });

  it('a verdict is a file; a second compaction reads it and asks nothing, with the same result; one made under another question is none', async () => {
    const first = await run([ownerRow(ROW)]);
    expect(first.verdictFiles()).toHaveLength(4);
    const [path] = first.verdictFiles();
    expect(path).toMatch(new RegExp(`^${DIR}/verdict-block-w-[0-9a-f]{16}\\.json$`));
    expect(JSON.parse(first.files.get(path))).toMatchObject({ kind: 'block', question_version: expect.stringMatching(/^[0-9a-f]{8}$/), parts: 1, chars: expect.any(Number) });
    const second = await run([ownerRow(ROW)], { files: first.files });
    expect(second.blockRequests()).toHaveLength(0);
    expect(second.out).toEqual(first.out);
    for (const p of first.verdictFiles()) first.files.set(p, first.files.get(p).replace(/"question_version":"[0-9a-f]{8}"/, '"question_version":"00000000"'));
    const third = await run([ownerRow(ROW)], { files: first.files });
    expect(third.blockRequests()).toHaveLength(1);
    expect(third.out).toEqual(first.out);
    // The same for the private paths: a verdict made under other ones is none, so the blocks are checked and asked again.
    const fourth = await run([ownerRow(ROW)], { files: third.files, env: { ...ON, OMC_JEV_COMPACT_PRIVATE_PATHS: '/srv/elsewhere' } });
    expect(fourth.blockRequests()).toHaveLength(1);
    expect(JSON.parse(fourth.files.get(fourth.verdictFiles()[0]))).toHaveProperty('settings');
    // The same in one process: the verdicts that the session holds in memory are none either once the private paths change between two compactions.
    const fifth = await run([ownerRow(ROW)], { handlers: first.handlers, files: first.files, env: { ...ON, OMC_JEV_COMPACT_PRIVATE_PATHS: '/srv/elsewhere-too' } });
    expect(fifth.blockRequests()).toHaveLength(1);
  });

  it('a block that two rows hold is asked once and goes to one file', async () => {
    const r = await run([ownerRow(`${P0}\n\n${P3}`), assistantRow('Noted.'), ownerRow(`${P0}\n\nSecond message.`)]);
    expect(r.blockRequests().flatMap((c) => Object.values(c.body.state.blocks)).filter((b) => b.text === P0)).toHaveLength(1);
    const traces = r.out.messages.filter((m) => m.text?.includes(blockTrace(P0.length, P0, traceFileOf(P0), 'bare')));
    expect(traces).toHaveLength(2);
    expect(moved(r)).toHaveLength(1);
  });

  it('neighbouring blocks that go the same way are one trace; one that stays between them splits it', async () => {
    const A = para('one', 600);
    const B = para('two', 650);
    const r = await run([ownerRow([A, B, P2, A].join('\n\n'))]);
    const both = `${A}\n\n${B}`;
    expect(rowWith(r, P2).text).toBe([blockTrace(both.length, both, traceFileOf(both), 'bare'), P2, blockTrace(A.length, A, traceFileOf(A), 'bare')].join('\n\n'));
    expect(Object.fromEntries(moved(r))).toEqual({ [pathOf(both)]: both, [pathOf(A)]: A });
  });

  it('a block with no verdict stays word for word, whatever its length: Jev refusing the request leaves the conversation as it was', async () => {
    const r = await run([ownerRow(ROW)], { respond: (body) => (body.state.blocks ? { ok: false, status: 500, headers: {}, text: '' } : jev(body)) });
    expect(rowWith(r, P3).text).toBe(ROW);
    expect(moved(r)).toHaveLength(0);
    expect(r.verdictFiles()).toHaveLength(0);
    expect(compactRecord(r)).toMatchObject({ result: 'jev', blocks: { levels: [0, 0, 0, 0], moved: 0, installed: false } });
    expect(compactRecord(r).blocks.no_verdict).toBeGreaterThan(3);
  });

  it('the process request limit is shared with the scoring requests: with none left for the blocks they stay', async () => {
    const r = await run([ownerRow(ROW)], { env: { ...ON, OMC_JEV_MAX_REQUESTS: '1' } });
    expect(r.blockRequests()).toHaveLength(0);
    expect(rowWith(r, P3).text).toBe(ROW);
  });

  it('a file that cannot be written leaves its block in the conversation', async () => {
    const r = await run([ownerRow(ROW)], { failWrite: (p) => p.startsWith(`${DIR}/`) && p.endsWith('.txt') });
    expect(rowWith(r, P3).text).toBe(ROW);
    expect(compactRecord(r).blocks).toMatchObject({ moved: 0, write_failed: 2 });
  });

  it('a block that names a secret path or that masking changes stays and is never sent; the others of its row go on', async () => {
    const withSecret = `LV0 note ${filler('epsilon', 500)} password: hunter2secretvalue99 ${filler('epsilon', 100)}`;
    const withPath = `LV0 note ${filler('zeta', 500)} cat ~/.ssh/id_rsa ${filler('zeta', 100)}`;
    expect(maskSecrets(withSecret)).not.toBe(withSecret);
    const text = [withSecret, withPath, P0].join('\n\n');
    const r = await run([ownerRow(text)], { env: { ...ON, OMC_JEV_COMPACT_PRIVATE_PATHS: '~/.ssh' } });
    expect(rowWith(r, 'hunter2secretvalue99').text).toBe([withSecret, withPath, blockTrace(P0.length, P0, traceFileOf(P0), 'bare')].join('\n\n'));
    expect(sentTexts(r).join('\n')).not.toContain('hunter2secretvalue99');
    expect(sentTexts(r).join('\n')).not.toContain('id_rsa');
    expect(compactRecord(r).blocks.verdicts.secret).toBe(2);
  });

  it('a secret at the joint of two neighbouring blocks keeps the pair in the conversation', async () => {
    const A = `${para('eta', 600)} and the password:`;
    const B = `hunter2secretvalue99 for the server ${para('eta', 600)}`;
    // Neither block alone is changed by masking, the text across the joint is: the module reads it before it moves a run of blocks.
    expect(maskSecrets(A)).toBe(A);
    expect(maskSecrets(B)).toBe(B);
    expect(maskSecrets(`${A}\n\n${B}`)).not.toBe(`${A}\n\n${B}`);
    const r = await run([ownerRow(`${A}\n\n${B}`)]);
    expect(r.blockRequests()).toHaveLength(1);
    expect(rowWith(r, 'and the password:').text).toBe(`${A}\n\n${B}`);
    expect(moved(r)).toHaveLength(0);
    expect(compactRecord(r).blocks).toMatchObject({ runs: 1, secret: 1, moved: 0 });
  });

  it('only the rows before the tail are touched: a long request in the last user message is never sent', async () => {
    const LONG = para('theta', 800);
    const r = await compactOnce(mod, withRows([ownerRow(ROW)], 30, { last: LONG }), { env: ON });
    expect(sentTexts(r)).not.toContain(LONG);
    expect(rowWith(r, LONG).text).toBe(LONG);
  });

  it('a row that holds a host block stays whole, and so does one that an image is attached to', async () => {
    const hostBlock = `${P0}\n\n<system-reminder>\nRemember the rules of this repository.\n</system-reminder>`;
    const host = await run([ownerRow(hostBlock)]);
    expect(sentTexts(host)).toEqual([]);
    expect(rowWith(host, P0).text).toBe(hostBlock);
    const imageRow = para('iota', 800);
    const messages = withRows([ownerRow(imageRow)]);
    const api = apiOf(messages);
    api.find((a) => a.role === 'user' && a.content.some((b) => b.text === imageRow)).content.push({ type: 'image', source: {} });
    const image = await compactOnce(mod, messages, { env: ON, api });
    expect(sentTexts(image)).toEqual([]);
    expect(rowWith(image, imageRow).text).toBe(imageRow);
  });

  it('a subagent compaction rates its blocks like the main one (the blocks stage of upstream)', async () => {
    const r = await run([ownerRow(ROW)], {}, { agentId: 'agent-1' });
    expect(r.blockRequests()).toHaveLength(1);
    expect(compactRecord(r)).toHaveProperty('blocks');
  });
});

describe('JEV_STAGES: assistant replies, pasted text and agents', () => {
  it('a reply that answers the owner directly goes to a file with its first and last 120 characters whatever the level; another reply by its level', async () => {
    const R1 = para('kappa', 900);
    const R2 = para('lambda', 900);
    const R3 = para('mu', 900);
    const r = await run([ownerRow('Please explain how the cache works.'), assistantRow(R1), assistantRow(R2), assistantRow(R3), ownerRow('And what about the queue?'), assistantRow('Short.')]);
    expect(rowWith(r, 'Please explain').text).toBe('Please explain how the cache works.');
    const traces = r.out.messages.filter((m) => m.role === 'assistant' && m.text.startsWith('[block moved at compaction: '));
    // The three rows of the assistant join into one message of the host, one trace to a line.
    expect(traces.map((m) => m.text).join('\n')).toBe([blockTrace(R1.length, R1, traceFileOf(R1), 'floor'), blockTrace(R2.length, R2, traceFileOf(R2), 'bare'), blockTrace(R3.length, R3, traceFileOf(R3), 'floor')].join('\n'));
  });

  it('the paste stage and the reply stage do not run: no question about a pasted tag, no record of them; the tag is a block rated like any other', async () => {
    const T = tag(`LV0 ${filler('alpha', 2500)}`);
    const env = { ...ON, OMC_JEV_COMPACT_PASTES: 'active', OMC_JEV_COMPACT_PASTE_MIN_CHARS: '400', OMC_JEV_COMPACT_LONG_REPLIES: 'active' };
    const r = await run([ownerRow(`Look at this:\n\n${T}\n\nThanks.`), assistantRow(para('nu', 900)), assistantRow(para('xi', 900)), assistantRow(para('omicron', 900))], { env });
    expect(r.calls.fetch.filter((c) => c.body.questions.pasted)).toHaveLength(0);
    const record = compactRecord(r);
    expect(record).not.toHaveProperty('pastes');
    expect(record).not.toHaveProperty('replies');
    const asked = r.blockRequests().flatMap((c) => Object.values(c.body.state.blocks)).find((b) => b.text === T);
    expect(asked).toMatchObject({ pasted: true, kind: 'owner_message' });
    expect(rowWith(r, 'Look at this:').text).toBe(`Look at this:\n\n${blockTrace(T.length, T, traceFileOf(T), 'bare')}\n\nThanks.`);
  });

  it('a whole agent block goes to a file under the trace of an agent message, inside the host frame; one that Jev keeps stays', async () => {
    const REPORT = `LV0 ${filler('Report of the work, tests passed, commit abc1234.', 1500)}`;
    const KEPT = `LV3 ${filler('Report of the work, tests passed, commit def5678.', 1500)}`;
    const block = (text, who) => `<teammate-message teammate_id="${who}" color="green" summary="report">\n${text}\n</teammate-message>`;
    const gone = block(REPORT, 'worker-1');
    const r = await run([ownerRow(agentRow('worker-1', REPORT)), ownerRow(agentRow('worker-2', KEPT))]);
    expect(rowWith(r, '[agent message moved at compaction, not from the user: ').text).toBe(`${HEAD}${blockTrace(gone.length, gone, traceFileOf(gone), 'bare', true)}${TAIL}`);
    expect(moved(r).map(([, t]) => t)).toEqual([gone]);
    expect(rowWith(r, KEPT).text).toBe(agentRow('worker-2', KEPT));
    const sent = r.blockRequests().flatMap((c) => Object.values(c.body.state.blocks)).filter((b) => b.kind === 'agent_report');
    expect(sent.map((b) => b.author)).toEqual(['agent', 'agent']);
    expect(compactRecord(r)).not.toHaveProperty('agent_messages');
  });

  it('with the switch on and Jev not answering, nothing moves by length: the older agent reports and replies stay', async () => {
    const rows = [ownerRow('Start.')];
    for (let k = 0; k < 9; k++) rows.push(ownerRow(agentRow(`worker-${k % 3}`, `Report ${k}: ${filler('Report of the work, tests passed, commit abc1234.', 1500)}`)));
    const r = await run(rows, { env: { ...ON, OMC_JEV_COMPACT_AGENT_TRIM: '1' }, respond: (body) => (body.state.blocks ? { ok: false, status: 500, headers: {}, text: '' } : jev(body)) });
    expect(moved(r)).toHaveLength(0);
    for (let k = 0; k < 9; k++) expect(JSON.stringify(r.out.messages)).toContain(`Report ${k}:`);
  });
});

describe('JEV_STAGES: the window of Jev', () => {
  const BIG = (marker) => para('sigma', 20000, marker);
  const small = { ...ON, OMC_JEV_COMPACT_WINDOW_CHARS: '8000' };

  it('a block above the window goes in consecutive parts of one item, every request within the window; its level is the highest of its parts', async () => {
    const B = BIG('');
    const text = `${B.slice(0, 15000)} LV3 ${B.slice(15000)}`;
    const r = await run([ownerRow(text)], { env: small });
    const parts = r.blockRequests().flatMap((c) => Object.values(c.body.state.blocks)).filter((b) => b.length === text.length).sort((a, b) => a.part.nr - b.part.nr);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.map((b) => b.part.nr)).toEqual(parts.map((_, k) => k + 1));
    expect(parts.every((b) => b.part.of === parts.length)).toBe(true);
    expect(parts.map((b) => b.text).join('')).toBe(text);
    for (const c of r.blockRequests()) expect(new TextEncoder().encode(c.init.body).length).toBeLessThanOrEqual(8000);
    expect(rowWith(r, 'sigma').text).toBe(text);
    expect(JSON.parse(r.files.get(r.verdictFiles()[0]))).toMatchObject({ level: 3, parts: parts.length });
  });

  it('a block above the window with no marker in any part is level 0 and moves whole', async () => {
    const text = BIG('');
    const r = await run([ownerRow(text)], { env: small });
    expect(rowWith(r, 'Good, now sum').text).toBeTruthy();
    expect(moved(r)).toEqual([[pathOf(text), text]]);
  });

  it('a request that the endpoint refuses as too large (400) is asked again in half the window', async () => {
    const text = para('sigma', 28000, 'LV3');
    const respond = (body) => (body.state.blocks && JSON.stringify(body).length > 29000 ? { ok: false, status: 400, headers: {}, text: '' } : jev(body));
    const r = await run([ownerRow(text)], { env: ON, respond });
    expect(r.blockRequests().length).toBeGreaterThan(2);
    expect(JSON.parse(r.files.get(r.verdictFiles()[0]))).toMatchObject({ level: 3 });
    expect(compactRecord(r).blocks.verdicts.ask).toMatchObject({ reduced: 1, answered: 1 });
    expect(rowWith(r, 'sigma').text).toBe(text);
  });
});

describe('JEV_STAGES: the plan of the cascade counts the blocks', () => {
  const paragraphs = (marker, n = 10) => Array.from({ length: n }, (_, k) => para(`word${k}`, 3000, marker)).join('\n\n');
  const small = (rows) => withRows(rows, 30, { chars: 150 });
  const CASCADE_ENV = { ...ACTIVE_ENV, ...CASCADE };
  const usage30k = () => ({ context: { tokens: 30000, window: 200000 } });

  it('a session whose results are small but whose blocks are large goes to Jev with the switch on and to the summary of the host without it', async () => {
    const rows = [ownerRow(paragraphs(''))];
    const off = await compactOnce(mod, small(rows), { env: CASCADE_ENV, usage: usage30k }, { trigger: 'manual' });
    const on = await compactOnce(mod, small(rows), { env: { ...CASCADE_ENV, OMC_JEV_COMPACT_JEV_STAGES: 'active' }, usage: usage30k }, { trigger: 'manual' });
    expect(compactRecord(off)).toMatchObject({ result: 'fallback', reason: 'too_few_results' });
    expect(compactRecord(on)).toMatchObject({ result: 'jev' });
    expect(compactRecord(on).blocks).toMatchObject({ moved: 1, installed: true });
  });

  it('the text of the blocks that moved comes off the prediction: the same session with every block at level 3 predicts more tokens', async () => {
    const env = { ...CASCADE_ENV, OMC_JEV_COMPACT_JEV_STAGES: 'active' };
    const low = await compactOnce(mod, small([ownerRow(paragraphs(''))]), { env, usage: usage30k }, { trigger: 'manual' });
    const high = await compactOnce(mod, small([ownerRow(paragraphs('LV3'))]), { env, usage: usage30k }, { trigger: 'manual' });
    expect(compactRecord(low).tokens_after_pred).toBeLessThan(compactRecord(high).tokens_after_pred - 5000);
    expect(compactRecord(high).blocks.levels[3]).toBe(10);
    expect(compactRecord(low).blocks.installed).toBe(true);
    expect(compactRecord(high).blocks.installed).toBe(false);
  });

  it('the token accounting of the record counts the text of the blocks that were installed: tokens_after is lower with every block moved than with every block kept', async () => {
    const env = { ...CASCADE_ENV, OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1', OMC_JEV_COMPACT_JEV_STAGES: 'active' };
    const low = await compactOnce(mod, small([ownerRow(paragraphs(''))]), { env, usage: usage30k }, { trigger: 'manual' });
    const high = await compactOnce(mod, small([ownerRow(paragraphs('LV3'))]), { env, usage: usage30k }, { trigger: 'manual' });
    expect(compactRecord(low).blocks.installed).toBe(true);
    expect(compactRecord(low).tokens_after).toBeLessThan(compactRecord(high).tokens_after - 5000);
  });

  it('an automatic compaction counts the blocks in the floor: a session the summary of the host would take stays with Jev, and the record says how much the blocks gave', async () => {
    const usage = (o) => ({ context: { tokens: 190000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });
    const messages = () => withRows([ownerRow(paragraphs('', 20))], 30, { chars: 4000 });
    const off = await compactOnce(mod, messages(), { env: CASCADE_ENV, usage });
    const on = await compactOnce(mod, messages(), { env: { ...CASCADE_ENV, OMC_JEV_COMPACT_JEV_STAGES: 'active' }, usage });
    expect(compactRecord(off)).toMatchObject({ result: 'fallback', reason: 'floor_above_threshold' });
    expect(compactRecord(on).floor_blocks_tokens).toBeGreaterThan(10000);
    expect(compactRecord(on)).toMatchObject({ result: 'jev', blocks: { installed: true } });
  });
});

describe('JEV_STAGES: the verdicts before the compaction', () => {
  const rows = [ownerRow([para('pi', 700, 'LV1'), para('tau', 700, 'LV3'), para('rho', 700)].join('\n\n'))];
  const messages = () => withRows(rows, 30, { chars: 4000 });
  const usage = (o) => ({ context: { tokens: 150000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });

  it('the pass at the end of a turn runs in the background, asks what lived at least one turn, and a compaction after it asks nothing', async () => {
    const handlers = load(mod);
    const fake = fakeDollar({ env: ON, messages: messages() });
    // The first turn reads the configuration; the pass runs from the second turn on (it uses the configuration an earlier turn read).
    await handlers['turn.complete'](fake.$, Object.freeze({}), async () => ({}));
    const result = await handlers['turn.complete'](fake.$, Object.freeze({}), async () => ({ done: true }));
    expect(result).toEqual({ done: true });
    expect(await until(() => fake.verdictFiles().length === 3)).toBe(true);
    expect(fake.calls.compact).toBe(0);
    const asked = fake.blockRequests().length;
    await handlers['turn.complete'](fake.$, Object.freeze({}), async () => ({}));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.blockRequests()).toHaveLength(asked);
    const compaction = await compactOnce(mod, messages(), { env: ON, files: fake.files });
    expect(compaction.blockRequests()).toHaveLength(0);
    expect(moved(compaction)).toHaveLength(2);
  });

  it('with the switch off the turn end does nothing for blocks', async () => {
    const handlers = load(mod);
    const fake = fakeDollar({ env: ACTIVE_ENV, messages: messages() });
    await handlers['turn.complete'](fake.$, Object.freeze({}), async () => ({}));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.calls.fetch).toHaveLength(0);
    expect(fake.calls.messages).toBe(0);
  });

  it('a subagent turn end starts no pass', async () => {
    const handlers = load(mod);
    const fake = fakeDollar({ env: ON, messages: messages() });
    await handlers['turn.complete'](fake.$, Object.freeze({ agentId: 'agent-1' }), async () => ({}));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fake.calls.fetch).toHaveLength(0);
  });

  it('the module\'s own request to compact waits for the verdicts of all the blocks, and one record says what came of it', async () => {
    const handlers = load(mod);
    const env = { ...ON, OMC_JEV_COMPACT_AT_PERCENT: '50', ...CASCADE };
    const fake = fakeDollar({ env, messages: messages(), usage });
    await handlers['turn.complete'](fake.$, Object.freeze({}), async () => ({}));
    expect(fake.calls.compact).toBe(1);
    expect(fake.timeline.indexOf('block-request')).toBeGreaterThanOrEqual(0);
    expect(fake.timeline.lastIndexOf('block-request')).toBeLessThan(fake.timeline.indexOf('compact'));
    expect(fake.verdictFiles()).toHaveLength(3);
    expect(fake.records().find((x) => x.event === 'verdicts_fill')).toMatchObject({ point: 'compaction', eligible: 3, known: expect.any(Number) });
  });

  it('a session whose results are small but whose blocks are large is asked to compact only with the switch on', async () => {
    const small = () => withRows([ownerRow(Array.from({ length: 16 }, (_, k) => para(`w${k}`, 3000)).join('\n\n'))], 30, { chars: 150 });
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_AT_PERCENT: '50', OMC_JEV_COMPACT_OWN_THRESHOLD: '1', ...CASCADE };
    const usage = () => ({ context: { tokens: 75000, window: 100000 } });
    const off = fakeDollar({ env, messages: small(), usage });
    await load(mod)['turn.complete'](off.$, Object.freeze({}), async () => ({}));
    const on = fakeDollar({ env: { ...env, OMC_JEV_COMPACT_JEV_STAGES: 'active' }, messages: small(), usage });
    await load(mod)['turn.complete'](on.$, Object.freeze({}), async () => ({}));
    expect(off.calls.compact).toBe(0);
    expect(on.calls.compact).toBe(1);
  });
});

describe('omc-lokalne: TAIL_BY_LOOP in the own threshold', () => {
  it('the results of the last rows count as removable only with the switch on: a closed loop is no tail', async () => {
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_AT_PERCENT: '50', OMC_JEV_COMPACT_OWN_THRESHOLD: '1' };
    const usage = () => ({ context: { tokens: 75000, window: 100000 } });
    const messages = () => withRows([], 3, { chars: 30000 });
    const off = fakeDollar({ env, messages: messages(), usage });
    await load(mod)['turn.complete'](off.$, Object.freeze({}), async () => ({}));
    const on = fakeDollar({ env: { ...env, OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active' }, messages: messages(), usage });
    await load(mod)['turn.complete'](on.$, Object.freeze({}), async () => ({}));
    expect(off.calls.compact).toBe(0);
    expect(on.calls.compact).toBe(1);
  });
});

describe('omc-lokalne: TAIL_BY_LOOP in the agent trim', () => {
  // A closed loop: an agent report stands among the last six rows, behind the last result.
  const build = () => {
    const base = conversation(30, { chars: 4000 });
    const report = { role: 'user', text: agentRow('worker-1', `Report 1: ${filler('Report of the work, tests passed, commit abc1234.', 600)}`, 'report 1'), toolUses: [] };
    return [...base.slice(0, -2), report, ...base.slice(-2)].map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
  };
  it('a report among the last rows is trimmed (the frame of the host goes, the block stays) when the tail is the open loop, and left whole when the tail is the last six rows', async () => {
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_AGENT_TRIM: '1' };
    const fixed = await compactOnce(mod, build(), { env });
    expect(compactRecord(fixed).agent_trim).toMatchObject({ rows: 0, chars: 0 });
    expect(rowWith(fixed, 'Report 1:').text.startsWith(HEAD)).toBe(true);
    const byLoop = await compactOnce(mod, build(), { env: { ...env, OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active' } });
    expect(compactRecord(byLoop).agent_trim).toMatchObject({ rows: 1, pre: 1, note: 1 });
    const row = rowWith(byLoop, 'Report 1:').text;
    expect(row.startsWith('<teammate-message')).toBe(true);
    expect(row).toContain(`Report 1: ${filler('Report of the work, tests passed, commit abc1234.', 600)}`);
  });
});

describe('omc-lokalne: the checkpoint and the own request of the module', () => {
  it('the own request (the host runs the compaction through the module, trigger plugin) leaves one checkpoint, written before it; a compaction that is not the module\'s own request writes its own', async () => {
    const handlers = load(mod);
    const messages = conversation(40, { chars: 4000 });
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_AT_PERCENT: '60', OMC_JEV_CHECKPOINT: 'active' };
    const fake = fakeDollar({ env, messages, usage: () => ({ context: { tokens: 130000, window: 200000 } }) });
    const writes = [];
    const write = fake.$.fs.write;
    fake.$.fs.write = async (p, text) => { if (p.includes('checkpoint-jev-')) writes.push(fake.calls.compact === 0 ? 'before' : 'during'); return write(p, text); };
    fake.$.session.compact = async () => {
      fake.calls.compact++;
      await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'plugin', messages }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
      return {};
    };
    await handlers['turn.complete'](fake.$, { isAborted: false }, async () => 'ok');
    expect(fake.calls.compact).toBe(1);
    expect(compactRecord(fake)).toMatchObject({ trigger: 'plugin', result: 'jev' });
    expect(writes).toEqual(['before']);
    const manual = await compactOnce(mod, messages, { env }, { trigger: 'manual' });
    expect([...manual.files.keys()].filter((p) => p.includes('checkpoint-jev-'))).toHaveLength(1);
  });
});

describe('omc-lokalne: JEV_USAGE counts every request to Jev, not the scoring of the results alone', () => {
  const USAGE = { OMC_JEV_COMPACT_JEV_USAGE: '1' };
  // Jev's double with a model and a usage on every answer; `cost(body)` adds a cost to the usage of an answer, `fail(body)` refuses a request. The questions about a tie are
  // answered with 0.5, the scoring of the results with 0.6 (a tie of equal levels needs results kept at a middling score), the blocks and the pasted text as in the harness.
  const metered = ({ cost, fail } = {}) => {
    let n = 0;
    return (body) => {
      if (fail?.(body)) return { ok: false, status: 500, headers: {}, text: JSON.stringify({ error: 'refused' }) };
      const scored = (score) => ({ answers: Object.fromEntries(Object.keys(body.questions).map((q) => [q, { type: 'score', score, confidence: 0.9 }])) });
      const json = body.state?.items ? scored(0.5) : body.state?.blocks || body.questions.pasted ? JSON.parse(jev(body).text) : scored(0.6);
      const paid = cost?.(body);
      return okResponse({ ...json, usage: { input_tokens: 100 + ++n, output_tokens: 7, ...(paid === undefined ? {} : { cost_usd: paid }) }, model: 'jev-x' });
    };
  };
  // Forty steps with a block of level 1, 2 or 3 in the text of each (a tie among the blocks of level 2) and an owner's request of level 2 before every eighth step.
  const session = () => {
    const rows = [{ role: 'user', text: 'Task: look at the notes and report.', toolUses: [] }];
    for (let i = 1; i <= 40; i++) {
      if (i % 8 === 0) rows.push({ role: 'user', text: `Owner request ${i} (LV2) ${filler(`ask${i}`, 900)}`, toolUses: [] }, { role: 'assistant', text: `Answer to the message ${i}.`, toolUses: [] });
      rows.push({ role: 'assistant', text: `Step ${i} note (${['', 'LV1', 'LV2', 'LV3'][i % 4]}) ${filler(`detail${i}`, 900)}`, toolUses: [{ tool_use_id: `t${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
      rows.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} ${'x'.repeat(5000)}`, isError: false }] });
    }
    rows.push({ role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] });
    return rows.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
  };
  const high = (o) => ({ context: { tokens: 190000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });
  const SECOND_ROUND = { ...ACTIVE_ENV, OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_TARGET_PERCENT: '55' };

  it('the entries of the scoring requests come first (parallel to jev_ms, no purpose), then one for every question about blocks and every question about a tie, each with its purpose', async () => {
    const run = await compactOnce(mod, session(), { env: { ...SECOND_ROUND, ...USAGE }, respond: metered(), usage: high });
    const record = compactRecord(run);
    const ties = run.calls.fetch.filter((c) => c.body.state?.items).length;
    expect(ties).toBeGreaterThan(0);
    expect(run.blockRequests().length).toBeGreaterThan(0);
    expect(record.jev_usage).toHaveLength(run.calls.fetch.length);
    expect(record.jev_ms.length).toBeGreaterThan(0);
    for (const entry of record.jev_usage.slice(0, record.jev_ms.length)) expect(entry).not.toHaveProperty('purpose');
    const purposes = record.jev_usage.slice(record.jev_ms.length).map((entry) => entry.purpose);
    expect(purposes.filter((p) => p === 'blocks')).toHaveLength(run.blockRequests().length);
    expect(purposes.filter((p) => p === 'second_round')).toHaveLength(ties);
    expect(purposes).toHaveLength(run.blockRequests().length + ties);
    for (const entry of record.jev_usage) expect(entry).toMatchObject({ model: 'jev-x', output_tokens: 7, cost_usd: null });
    expect(new Set(record.jev_usage.map((entry) => entry.input_tokens)).size).toBe(record.jev_usage.length);
    expect(record.cost_basis).toBe('unknown');
    const off = compactRecord(await compactOnce(mod, session(), { env: SECOND_ROUND, respond: metered(), usage: high }));
    // Upstream: the entries stay with the switch off (the model and the purposes); the tokens and the cost basis are read only behind it.
    expect(off.jev_usage.map((entry) => entry.purpose)).toEqual(record.jev_usage.map((entry) => entry.purpose));
    expect(off.jev_usage.every((entry) => entry.input_tokens === null && entry.output_tokens === null && entry.cost_usd === null)).toBe(true);
    expect(off).not.toHaveProperty('cost_basis');
  });

  it('an answer with a cost makes the cost basis reported, also when only a question about blocks carries it', async () => {
    const run = await compactOnce(mod, session(), { env: { ...SECOND_ROUND, ...USAGE }, respond: metered({ cost: (body) => (body.state?.blocks ? 0.002 : undefined) }), usage: high });
    expect(compactRecord(run).cost_basis).toBe('reported');
  });

  it('a question that failed counts too: its entry has no data (null), never 0', async () => {
    const run = await compactOnce(mod, session(), { env: { ...SECOND_ROUND, ...USAGE }, respond: metered({ fail: (body) => Boolean(body.state?.blocks) }), usage: high });
    const asked = run.blockRequests().length;
    expect(asked).toBeGreaterThan(0);
    const failed = compactRecord(run).jev_usage.filter((entry) => entry.purpose === 'blocks');
    expect(failed).toHaveLength(asked);
    for (const entry of failed) expect(entry).toEqual({ model: null, input_tokens: null, output_tokens: null, cost_usd: null, purpose: 'blocks' });
  });

  it('the question about a pasted tag adds its entry with the purpose pastes', async () => {
    const input = goldenInputs().find((i) => i.name === 'all-stages');
    const run = await compactOnce(mod, input.messages, { env: { ...input.env, ...USAGE }, respond: metered() });
    expect(run.calls.fetch.filter((c) => c.body.questions.pasted)).toHaveLength(1);
    expect(compactRecord(run).jev_usage.map((entry) => entry.purpose)).toEqual([undefined, 'pastes']);
  });

  describe('the model name is text of the server', () => {
    const modelOf = async (model) => {
      const respond = (body) => okResponse({ ...JSON.parse(jev(body).text), usage: { input_tokens: 1, output_tokens: 1 }, model });
      const run = await compactOnce(mod, withRows([]), { env: { ...ACTIVE_ENV, ...USAGE }, respond });
      return compactRecord(run).jev_usage[0].model;
    };

    it('is put on one line and cut to 100 characters', async () => {
      const model = await modelOf(`jev\n\t${'m '.repeat(500)}`);
      expect(model).toHaveLength(100);
      expect(model.startsWith('jev m m')).toBe(true);
      expect(model).not.toMatch(/[\n\r\t]/);
    });

    it('goes through the mask before it is cut, a secret across the cut included', async () => {
      const token = `ghp_${'A1b2C3d4'.repeat(5)}`;
      const short = await modelOf(`jev ${token}`);
      expect(short.startsWith('jev ')).toBe(true);
      expect(short).not.toContain('A1b2C3d4');
      // The cut falls a few characters into the secret: what a cut before the mask would leave is too short for the mask to know it.
      const across = await modelOf(`${'x '.repeat(46)}${token} tail`);
      expect(across.length).toBeLessThanOrEqual(100);
      expect(across).not.toContain('ghp_A');
    });

    it('the mask reads only a bounded start of the name', async () => {
      // What stands past the first 600 characters, behind blanks that the one line would collapse, is dropped before the mask reads the name.
      const model = await modelOf(`jev${' '.repeat(700)}tail`);
      expect(model).toBe('jev');
    });

    it('a word that the read of the mask cuts does not stay in the record', async () => {
      const secret = `ghp_${'A1b2C3d4'.repeat(5)}`;
      // Only the first characters of the secret are inside the read: too few for the mask to know it.
      expect(await modelOf(`${' '.repeat(600 - 13)}${secret}`)).toBe('');
      expect(await modelOf(`jev${' '.repeat(590)}abcdefghij-tail`)).toBe('jev');
      // A word that ends where the read ends is whole and stays, as does the last word of a name that is no longer than the read.
      expect(await modelOf(`jev${' '.repeat(593)}last more`)).toBe('jev last');
      expect(await modelOf(`jev${' '.repeat(593)}last`)).toBe('jev last');
    });

    it('the cut to 100 characters leaves no half of a surrogate pair', async () => {
      const model = await modelOf(`${'a'.repeat(99)}\u{1F600}`);
      expect(model).toBe(`${'a'.repeat(99)}\uFFFD`);
      expect(await modelOf(`${'a'.repeat(98)}\u{1F600}b`)).toBe(`${'a'.repeat(98)}\u{1F600}`);
    });

    it('a name of the usual length stays as it is, a name that is no text is null', async () => {
      expect(await modelOf('jev-x')).toBe('jev-x');
      expect(await modelOf(42)).toBeNull();
      expect(await modelOf(undefined)).toBeNull();
    });
  });

  describe('the passes that fill the verdicts', () => {
    const blocks = [para('pi', 700, 'LV1'), para('tau', 700, 'LV3'), para('rho', 700)].join('\n\n');
    const messages = () => withRows([ownerRow(blocks)], 30, { chars: 4000 });
    const usage = (o) => ({ context: { tokens: 150000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });

    it('the pass before the own request says what its questions cost in its record', async () => {
      const fake = fakeDollar({ env: { ...ON, ...USAGE, OMC_JEV_COMPACT_AT_PERCENT: '50', ...CASCADE }, messages: messages(), usage, respond: metered() });
      await load(mod)['turn.complete'](fake.$, Object.freeze({}), async () => ({}));
      const fill = fake.records().find((x) => x.event === 'verdicts_fill');
      expect(fake.blockRequests().length).toBeGreaterThan(0);
      expect(fill.jev_usage).toEqual(fake.blockRequests().map(() => ({ model: 'jev-x', input_tokens: expect.any(Number), output_tokens: 7, cost_usd: null, purpose: 'blocks' })));
      expect(fill.cost_basis).toBe('unknown');
    });

    it('the pass in the background writes a record of its own for them; with the switch off the record keeps the entries without the tokens, as upstream', async () => {
      const on = fakeDollar({ env: { ...ON, ...USAGE }, messages: messages(), respond: metered() });
      const handlers = load(mod);
      await handlers['turn.complete'](on.$, Object.freeze({}), async () => ({}));
      await handlers['turn.complete'](on.$, Object.freeze({}), async () => ({}));
      expect(await until(() => on.records().some((x) => x.event === 'verdicts_fill'))).toBe(true);
      const fill = on.records().find((x) => x.event === 'verdicts_fill');
      expect(fill).toMatchObject({ point: 'compaction', background: true, session_id: 'sess-1', asked: 3 });
      expect(fill.jev_usage).toHaveLength(on.blockRequests().length);
      expect(fill.jev_usage[0]).toMatchObject({ model: 'jev-x', purpose: 'blocks' });
      const off = fakeDollar({ env: ON, messages: messages(), respond: metered() });
      const handlersOff = load(mod);
      await handlersOff['turn.complete'](off.$, Object.freeze({}), async () => ({}));
      await handlersOff['turn.complete'](off.$, Object.freeze({}), async () => ({}));
      expect(await until(() => off.verdictFiles().length === 3)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Upstream: the record of the pass is written with the switch off too; only the tokens wait for the switch.
      expect(off.records().map((x) => x.event)).toEqual(['verdicts_fill']);
      expect(off.records()[0].jev_usage).toEqual([expect.objectContaining({ model: 'jev-x', purpose: 'blocks', input_tokens: null, output_tokens: null, cost_usd: null })]);
    });
  });
});
