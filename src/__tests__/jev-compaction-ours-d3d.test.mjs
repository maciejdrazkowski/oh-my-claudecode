/* global setTimeout, performance */
/**
 * omc-lokalne: tests of OMC_JEV_COMPACT_OWNER_TAIL (and its CROSS_SESSION, AGENTS and OVERFLOW parameters) of hooks/jev-compaction.mjs: what the owner reads after his newest
 * message (that message and the text of the answers after it) stays word for word in any compaction. Driven the way the host drives the module (register(on), a fake `$`
 * from the harness of the JEV_STAGES tests); the only fake of the Jev side is the stub of $.http.fetch (jev(): the level of a block is the marker LV3, LV2 or LV1 in its text,
 * none is level 0). The first describe runs the inputs of the golden file of the JEV_STAGES tests with every parameter of the owner tail set but not active.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import * as mod from '../../hooks/jev-compaction.mjs';
import { ACTIVE_ENV, DIR, HEAD, OFF_VALUES, agentRow, apiOf, compactOnce, conversation, fakeDollar, filler, goldenInputs, goldenRun, jev, load, okResponse, ownerRow, assistantRow, para, sha, tag, withRows } from './jev-compaction-ours-d3b-harness.mjs';

const RATE_SIG_OF_TEST = 0.2575; // RATE_SIG of the module: the rate of one character of thinking, a signature or redacted data
const { OWNER_TAIL_SKIP, isOwnerTailRow, listTokens, ownerTailProtected, ownerTailTiers, ownerTailViolations, readConfig } = mod;
const GOLDEN = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'jev-compaction-ours-d3b.golden.json'), 'utf8'));
const STAGES = { ...ACTIVE_ENV, OMC_JEV_COMPACT_JEV_STAGES: 'active', OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active' };
const ON = { ...STAGES, OMC_JEV_COMPACT_OWNER_TAIL: 'active' };
const CASCADE = { OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' };
const CROSS = (text) => `<cross-session-message from="track-1">${text}</cross-session-message>`;

const pathOf = (text) => `${DIR}/${sha(text).slice(0, 32)}.txt`;
const compactRecord = (r) => r.records().find((x) => x.event === 'compact');
const movedFiles = (r) => [...r.files.entries()].filter(([p]) => p.startsWith(`${DIR}/`) && p.endsWith('.txt'));
const textOf = (r, part) => r.out.messages.find((m) => typeof m.text === 'string' && m.text.includes(part))?.text;
const frozen = (rows) => rows.map((x, k) => Object.freeze({ toolUses: [], ...x, handle: `h${k}` }));
/** `n` call/result pairs, then `rows` ({role, text}) after the last result: the conversation ends with a closed loop. */
function ending(rows, n = 30, options) {
  const base = conversation(n, options).slice(0, -2);
  return frozen([...base, ...rows]);
}
const cfgOf = (env) => readConfig(fakeDollar({ env }).$);

describe('OWNER_TAIL off: the module does what it did before the change', () => {
  for (const input of goldenInputs()) {
    it(`${input.name}: the same messages, record, requests and files as the golden file, with every parameter of the owner tail set and the switch unset or not active`, async () => {
      const set = { OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'on', OMC_JEV_COMPACT_OWNER_TAIL_AGENTS: 'active', OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'keep' };
      for (const value of OFF_VALUES) expect(await goldenRun(mod, input, { ...set, ...(value === undefined ? {} : { OMC_JEV_COMPACT_OWNER_TAIL: value }) }), `value ${JSON.stringify(value)}`).toEqual(GOLDEN[input.name]);
    });
  }
  it('the record has no owner tail fields and the host reads stay where they were when the switch is off', async () => {
    const r = await compactOnce(mod, withRows([]), { env: { ...ACTIVE_ENV, ...CASCADE } });
    expect(compactRecord(r)).not.toHaveProperty('owner_tail');
    expect(compactRecord(r)).not.toHaveProperty('owner_tail_applied');
  });
});

describe('OWNER_TAIL: configuration', () => {
  it('only `active` turns the switch on; cross-session is `fallback` unless `on` or `off` (any case); agents only with `active`; overflow `keep` or the old boundary', async () => {
    const get = async (extra) => { const c = await cfgOf({ ...ACTIVE_ENV, ...extra }); return [c.ownerTail, c.ownerTailCrossSession, c.ownerTailAgents, c.ownerTailOverflow]; };
    expect(await get({})).toEqual([false, 'fallback', false, 'revert']);
    expect(await get({ OMC_JEV_COMPACT_OWNER_TAIL: 'active', OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'ON', OMC_JEV_COMPACT_OWNER_TAIL_AGENTS: 'active', OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'keep' })).toEqual([true, 'on', true, 'keep']);
    expect(await get({ OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: ' Off ' })).toEqual([false, 'off', false, 'revert']);
    for (const value of ['1', 'true', 'on', 'Active', 'activ', '']) expect((await get({ OMC_JEV_COMPACT_OWNER_TAIL: value }))[0], value).toBe(false);
    expect(await get({ OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'maybe', OMC_JEV_COMPACT_OWNER_TAIL_AGENTS: 'on', OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'yes' })).toEqual([false, 'fallback', false, 'revert']);
  });
  it('the options are read from the settings too', async () => {
    const fake = fakeDollar({ env: ACTIVE_ENV, settingsEnv: { OMC_JEV_COMPACT_OWNER_TAIL: 'active', OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'keep' } });
    const c = await readConfig(fake.$);
    expect([c.ownerTail, c.ownerTailOverflow]).toEqual([true, 'keep']);
  });
});


describe('OWNER_TAIL: what is protected', () => {
  // A closed loop (a Stop): after the owner's newest message the model answered; the older conversation holds blocks too. An answer's blocks are long enough for the
  // trace of a direct reply (its first and last 120 characters) to be shorter than the text.
  const P = (word, n = 700) => para(word, n);
  const QUESTION = [P('alpha'), P('beta')].join('\n\n');
  const ANSWER = [P('gamma', 1500), P('delta', 1500)].join('\n\n');
  const OLD = [P('epsilon'), P('zeta')].join('\n\n');
  const joined = (r) => r.out.messages.map((x) => x.text ?? '').join('\n');
  const withOld = () => frozen([...conversation(30).slice(0, 1), ownerRow(OLD), assistantRow('Noted.'), ...conversation(30).slice(1, -2), ownerRow(QUESTION), assistantRow(ANSWER)]);

  it('with the switch off the blocks of the newest message and of the answer go to files (the case the switch is for); with it they stay word for word, the older rows still go', async () => {
    const off = await compactOnce(mod, withOld(), { env: STAGES });
    expect(joined(off)).not.toContain(P('alpha'));
    expect(joined(off)).not.toContain(P('gamma', 1500));
    const on = await compactOnce(mod, withOld(), { env: ON });
    expect(textOf(on, 'alpha')).toBe(QUESTION);
    expect(textOf(on, 'gamma')).toBe(ANSWER);
    expect(joined(on)).not.toContain(P('epsilon'));
    expect(movedFiles(on).map(([p]) => p)).toEqual([pathOf(OLD)]); // neighbouring blocks of one verdict are one trace and one file
    const record = compactRecord(on);
    expect(record).toMatchObject({ result: 'jev', owner_tail_applied: true, owner_tail_tier: 0, owner_tail: { boundary: 'owner', overflow: false, violations: 0, protected_rows: 2, goal_yielded: false } });
    expect(record.owner_tail.from_idx).toBe(withOld().length - 2);
  });

  it('the text of the answers stays too when the answer is several rows around calls; the calls and results after the message are compacted like the rest', async () => {
    const a1 = P('eta', 1500);
    const a2 = P('theta', 1500);
    const m = frozen([
      ...conversation(30).slice(0, -2),
      ownerRow('Please do the work.'),
      { role: 'assistant', text: a1, toolUses: [{ tool_use_id: 'z1', tool: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'z1', text: `RESULT-Z ${'x'.repeat(3000)}`, isError: false }] },
      assistantRow(a2),
    ]);
    const on = await compactOnce(mod, m, { env: { ...ON, ...CASCADE } });
    expect(joined(on)).toContain(a1);
    expect(joined(on)).toContain(a2);
    expect(joined(on)).not.toContain('RESULT-Z');
    expect(compactRecord(on).owner_tail).toMatchObject({ protected_rows: 3, boundary: 'owner' });
    const off = await compactOnce(mod, m, { env: STAGES });
    expect(joined(off)).not.toContain(a1);
    expect(joined(off)).not.toContain(a2);
  });

  it('the middle of a tool loop: the open loop keeps its handles, the text of the turn before it stays, the results before the turn are lowered', async () => {
    const a1 = P('iota', 1500);
    const m = frozen([
      ...conversation(30).slice(0, -2),
      ownerRow('Work on it.'),
      { role: 'assistant', text: a1, toolUses: [{ tool_use_id: 'z1', tool: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'z1', text: `RESULT-Z ${'x'.repeat(3000)}`, isError: false }] },
      { role: 'assistant', text: 'Now the call.', toolUses: [{ tool_use_id: 'open', tool: 'Bash', input: { command: 'ls' } }] },
    ]);
    const on = await compactOnce(mod, m, { env: ON });
    expect(joined(on)).toContain(a1);
    expect(compactRecord(on)).toMatchObject({ result: 'jev', kept_from: 1, owner_tail_applied: true });
    expect(on.out.messages.at(-1).handle).toBe(`h${m.length - 1}`);
    expect(joined(on)).not.toContain(`RESULT-1 ${'x'.repeat(100)}`);
    expect(joined(await compactOnce(mod, m, { env: STAGES }))).not.toContain(a1);
  });
});

describe('OWNER_TAIL: the goal, the overflow and the boundaries', () => {
  const usage = (tokens) => () => ({ context: { tokens, window: 200000 } });
  const big = (chars) => para('omega', chars);
  const go = (rows, env, tokens, event, n = 30, chars = 3000) => compactOnce(mod, frozen([...conversation(n, { chars }).slice(0, -2), ...rows]), { env: { ...ON, ...CASCADE, ...env }, usage: usage(tokens) }, event);
  const joined = (r) => r.out.messages.map((x) => x.text ?? '').join('\n');
  const CR = CROSS;

  it('protected text larger than the goal: the goal goes up to the prefix and the text (goal_yielded), the text stays whole; text that fits the goal leaves it as it is', async () => {
    const q = `Q ${big(120000)}`;
    const yielded = await go([ownerRow(q), assistantRow('ok')], {}, 150000, { trigger: 'manual' }, 30, 12000);
    const record = compactRecord(yielded);
    expect(record).toMatchObject({ result: 'jev', owner_tail: { goal_yielded: true, overflow: false } });
    expect(record.cascade_target_tokens).toBe(record.owner_tail.tokens);
    expect(joined(yielded)).toContain(q);
    const off = compactRecord(await go([ownerRow(q), assistantRow('ok')], { OMC_JEV_COMPACT_OWNER_TAIL: undefined }, 150000, { trigger: 'manual' }, 30, 12000));
    expect(off.cascade_target_tokens).toBeLessThan(record.cascade_target_tokens);
    const fits = compactRecord(await go([ownerRow('Q small'), assistantRow('ok')], {}, 150000, { trigger: 'manual' }, 30, 12000));
    expect(fits.owner_tail.goal_yielded).toBe(false);
    expect(fits.cascade_target_tokens).toBe(off.cascade_target_tokens);
  });

  it('overflow, default: protected text that alone is over the floor bound is not protected (the compaction of off), the record says so', async () => {
    const r = await go([ownerRow('Q small'), assistantRow(big(420000))], {}, 200000, undefined, 40, 4000);
    expect(compactRecord(r)).toMatchObject({ result: 'jev', owner_tail_applied: false, owner_tail: { overflow: true, boundary: 'old', goal_yielded: false } });
    expect(compactRecord(r)).not.toHaveProperty('owner_tail_tier');
  });

  it('overflow, keep: the protected text stays whole anyway, with the goal up to it, and the gates that hand a floor over the bound to the host\'s summary are off for this compaction', async () => {
    const rows = [ownerRow('Q small'), assistantRow(big(420000))];
    const kept = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'keep' }, 200000, undefined, 40, 4000);
    expect(compactRecord(kept)).toMatchObject({ result: 'jev', owner_tail_applied: true, owner_tail_tier: 0, owner_tail: { overflow: true, boundary: 'owner', goal_yielded: true } });
    expect(joined(kept)).toContain(big(420000));
    // The floor is over the bound (205000 tokens less what the results give): the default leaves the compaction to the summary, keep does not.
    const dflt = await go(rows, {}, 205000, undefined, 40, 4000);
    expect(compactRecord(dflt)).toMatchObject({ result: 'fallback', reason: 'floor_above_threshold', owner_tail: { overflow: true } });
    const keep = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'keep' }, 205000, undefined, 40, 4000);
    expect(compactRecord(keep)).toMatchObject({ result: 'jev', owner_tail_applied: true });
  });

  it('overflow, keep, with blocks to move: the gate after the plan that hands a plan over the bound to the host\'s summary is off too', async () => {
    const old = Array.from({ length: 20 }, (_, k) => para(`old${k}`, 3000)).join('\n\n');
    const rows = [ownerRow(old), assistantRow('Noted.'), ownerRow('Q small'), assistantRow(big(420000))];
    const keep = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'keep' }, 205000, undefined, 40, 4000);
    expect(compactRecord(keep).floor_blocks_tokens).toBeGreaterThan(0);
    expect(compactRecord(keep)).toMatchObject({ result: 'jev', owner_tail_applied: true });
    expect(compactRecord(keep)).not.toHaveProperty('floor_after_agents');
  });

  it('cascade of boundaries: the text from the owner overflows, from the newest message of another session it fits: that boundary is used, the record says which', async () => {
    const rows = [ownerRow('Q small'), assistantRow(big(420000)), ownerRow(CR('done')), assistantRow('ok')];
    const r = await go(rows, {}, 150000, { trigger: 'manual' });
    expect(compactRecord(r)).toMatchObject({ owner_tail_applied: true, owner_tail_tier: 1, owner_tail: { boundary: 'cross_session', overflow: false, protected_rows: 2, rows: 2 } });
    const on = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'on' }, 150000, { trigger: 'manual' });
    expect(compactRecord(on)).toMatchObject({ owner_tail_applied: true, owner_tail_tier: 0, owner_tail: { boundary: 'cross_session', overflow: false } });
    const off = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'off' }, 150000, { trigger: 'manual' });
    expect(compactRecord(off)).toMatchObject({ owner_tail_applied: false, owner_tail: { boundary: 'old', overflow: true, protected_rows: 3 } });
  });

  it('cascade of boundaries: both overflow: no protection; with keep the last boundary stays', async () => {
    const rows = [ownerRow('Q small'), assistantRow(big(420000)), ownerRow(CR('done')), assistantRow(big(420000))];
    const dflt = await go(rows, {}, 150000, { trigger: 'manual' });
    expect(compactRecord(dflt)).toMatchObject({ owner_tail_applied: false, owner_tail: { boundary: 'old', overflow: true } });
    const keep = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_OVERFLOW: 'keep' }, 150000, { trigger: 'manual' });
    expect(compactRecord(keep)).toMatchObject({ owner_tail_applied: true, owner_tail_tier: 1, owner_tail: { boundary: 'cross_session', overflow: true } });
  });

  it('overflow by the floor: the text from the owner fits the bound but the floor with it is over it: the next boundary is tried (decide runs again), not the host\'s summary', async () => {
    const blocks = Array.from({ length: 24 }, (_, k) => para(`blk${k}`, 2500)).join('\n\n');
    const rows = [ownerRow('Q small'), assistantRow(blocks), ownerRow(CR('done')), assistantRow('ok')];
    const r = await go(rows, {}, 175000, { trigger: 'manual' });
    expect(compactRecord(r)).toMatchObject({ result: 'jev', owner_tail_applied: true, owner_tail_tier: 1, owner_tail: { boundary: 'cross_session', overflow: false } });
    expect(joined(r)).not.toContain(blocks); // the blocks of the answer are no longer protected: they were what brought the floor under the bound
    expect(joined(r)).toContain('ok');
    // Without a message of another session to fall back on there is no protection: the same way out, the record says overflow.
    const alone = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'off' }, 175000, { trigger: 'manual' });
    expect(compactRecord(alone)).toMatchObject({ result: 'jev', owner_tail_applied: false, owner_tail: { overflow: true, boundary: 'old' } });
    // Only the floor stands in the way here: with the text under the bound and the floor under it too, nothing is tried twice.
    const fits = await go(rows, {}, 165000, { trigger: 'manual' });
    expect(compactRecord(fits)).toMatchObject({ result: 'jev', owner_tail_tier: 0, owner_tail: { boundary: 'owner' } });
  });

  it('a coordinator\'s session: the answer to the owner stays after the messages of the tracks (default fallback and off); with `on` the boundary moves behind it and the answer is lowered', async () => {
    const answer = [para('sigma', 1500), para('tau', 1500)].join('\n\n');
    const rows = [ownerRow('Question for the coordinator.'), assistantRow(answer), ownerRow(CR('track report one')), assistantRow('Noted.')];
    for (const value of [undefined, 'off']) {
      const r = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: value }, 130000);
      expect(joined(r), String(value)).toContain(answer);
      expect(compactRecord(r).owner_tail).toMatchObject({ boundary: 'owner', protected_rows: 3 });
    }
    const on = await go(rows, { OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'on' }, 130000);
    expect(joined(on)).not.toContain(answer);
    expect(compactRecord(on).owner_tail).toMatchObject({ boundary: 'cross_session', protected_rows: 2 });
  });

  it('the host is read as often as with the switch off (the reads for the window are made once, before the stages)', async () => {
    const count = async (extra) => {
      const calls = { summary: 0, plain: 0 };
      const messages = ending([ownerRow('Q small'), assistantRow('ok')]);
      const fake = fakeDollar({ env: { ...ON, ...CASCADE, ...extra }, messages, usage: (o) => { calls[o?.breakdown ? 'summary' : 'plain']++; return { context: { tokens: 150000, window: 200000 } }; } });
      const handlers = load(mod);
      await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [] }));
      return calls;
    };
    expect(await count({})).toEqual(await count({ OMC_JEV_COMPACT_OWNER_TAIL: undefined }));
  });
});

describe('OWNER_TAIL: what counts as a message of the owner', () => {
  const rows = {
    owner: { role: 'user', text: 'Please fix the build.' },
    paste: { role: 'user', text: 'see <pasted_content id="1">log text</pasted_content> thanks' },
    stopHook: { role: 'user', text: 'Stop hook feedback: keep going' },
    meta: { role: 'user', text: 'words of a hook', isMeta: true },
    result: { role: 'user', text: 'words next to a result', toolResults: [{ tool_use_id: 'a', text: 'r' }] },
    reminder: { role: 'user', text: '<system-reminder>\nsomething\n</system-reminder>' },
    command: { role: 'user', text: '<command-name>/compact</command-name>' },
    trace: { role: 'user', text: '[compacted] Bash(ls) - result of 5 chars removed' },
    agent: { role: 'user', text: agentRow('w1', 'report') },
    note: { role: 'user', text: '<task-notification>done</task-notification>' },
    blank: { role: 'user', text: '   ' },
    assistant: { role: 'assistant', text: 'Hello' },
    cross: { role: 'user', text: CROSS('hi') },
  };
  const classes = async (extra) => { const cfg = await cfgOf({ ...ACTIVE_ENV, OMC_JEV_COMPACT_OWNER_TAIL: 'active', ...extra }); return Object.keys(rows).filter((k) => isOwnerTailRow(rows[k], cfg)); };

  it('the owner\'s words, also a paste, are the owner\'s; a row of a hook, the host, a result, a command, a trace, an agent, a notification or the assistant is not; another session only with `on`', async () => {
    expect(await classes({})).toEqual(['owner', 'paste']);
    expect(await classes({ OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'off' })).toEqual(['owner', 'paste']);
    expect(await classes({ OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'on' })).toEqual(['owner', 'paste', 'cross']);
  });

  it('while the blocks stage acts, a row that is only a moved block or the header of the trace files is not the owner\'s words (as in ownerRows); with the stage off it is', async () => {
    const moved = { role: 'user', text: '[block moved at compaction: 40 chars in b/ab12.txt]' };
    const header = { role: 'user', text: '[compaction trace files: /tmp/x/blocks]' };
    const withBlocks = await cfgOf({ ...ACTIVE_ENV, OMC_JEV_COMPACT_OWNER_TAIL: 'active', OMC_JEV_COMPACT_BLOCKS: 'active' });
    expect([moved, header].map((row) => isOwnerTailRow(row, withBlocks))).toEqual([false, false]);
    const without = await cfgOf({ ...ACTIVE_ENV, OMC_JEV_COMPACT_OWNER_TAIL: 'active' });
    expect([moved, header].map((row) => isOwnerTailRow(row, without))).toEqual([true, true]);
  });

  it('the boundary is the LAST such row, rows of any other kind after it do not move it; the cross-session boundary is a second tier only with `fallback`', async () => {
    const list = [rows.owner, rows.assistant, rows.stopHook, rows.agent, rows.cross, rows.assistant, rows.note];
    const tiers = async (extra) => ownerTailTiers(list, await cfgOf({ ...ACTIVE_ENV, OMC_JEV_COMPACT_OWNER_TAIL: 'active', ...extra }));
    expect(await tiers({})).toEqual([0, 4]);
    expect(await tiers({ OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'off' })).toEqual([0]);
    expect(await tiers({ OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'on' })).toEqual([4]);
    expect(ownerTailTiers([rows.assistant, rows.stopHook], await cfgOf(ON))).toEqual([]);
    expect(ownerTailTiers([rows.assistant, rows.cross, rows.assistant], await cfgOf(ON))).toEqual([1]);
  });

  it('the protected rows: the boundary row and every assistant row with text after it (the calls are not protected, a row with blank text is not either)', () => {
    const list = [rows.owner, { role: 'assistant', text: 'A1', toolUses: [{ tool_use_id: 't', tool: 'Bash', input: {} }] }, { role: 'user', text: '', toolResults: [{ tool_use_id: 't', text: 'r' }] }, { role: 'assistant', text: '  ' }, { role: 'assistant', text: 'A2' }];
    expect(ownerTailProtected(list, 0)).toEqual({ rows: [0, 1, 4], user: rows.owner.text, texts: ['A1', 'A2'] });
  });
});

describe('OWNER_TAIL: a subagent and a conversation with one owner row', () => {
  const shape = () => ending([assistantRow('Result of the subagent.')]); // the prompt of the parent is row 0, the only row with the owner's words
  const run = (env, event) => compactOnce(mod, shape(), { env: { ...ON, ...env } }, event);

  it('a subagent gets no protection by default (no boundary, the compaction of off); with the parameter its prompt is the owner\'s message and everything it wrote is protected', async () => {
    const dflt = compactRecord(await run({}, { agentId: 'sub-1' }));
    expect(dflt).toMatchObject({ owner_tail_applied: false, owner_tail: { from_idx: null, rows: 0, boundary: 'old', protected_rows: 0, overflow: false } });
    const on = compactRecord(await run({ OMC_JEV_COMPACT_OWNER_TAIL_AGENTS: 'active' }, { agentId: 'sub-1' }));
    expect(on).toMatchObject({ owner_tail_applied: true, owner_tail_tier: 0, owner_tail: { from_idx: 0, boundary: 'owner', protected_rows: 32, overflow: false } });
  });

  it('an automatic compaction of a subagent with the token cascade reads its window early and still ends with Jev: no exception, the messages of the same session without the owner tail', async () => {
    const usage = (o) => ({ context: { tokens: 150000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });
    const env = { ...ON, ...CASCADE };
    const event = { agentId: 'sub-1', trigger: 'auto' };
    const off = await compactOnce(mod, shape(), { env: { ...env, OMC_JEV_COMPACT_OWNER_TAIL: undefined }, usage }, event);
    expect(compactRecord(off)).toMatchObject({ result: 'jev' });
    for (const extra of [{}, { OMC_JEV_COMPACT_OWNER_TAIL_AGENTS: 'active' }]) {
      const r = await compactOnce(mod, shape(), { env: { ...env, ...extra }, usage }, event);
      const record = compactRecord(r);
      expect(record.result, JSON.stringify(record)).toBe('jev');
      expect(record).not.toHaveProperty('reason');
      expect(record).not.toHaveProperty('error');
      expect(record.owner_tail).toBeDefined();
      expect(r.seen).toHaveLength(0); // the summary of the host did not run
      expect(r.out.messages.length).toBeGreaterThan(1);
      if (!extra.OMC_JEV_COMPACT_OWNER_TAIL_AGENTS) expect(r.out.messages).toHaveLength(off.out.messages.length);
    }
  });

  it('the early window of a subagent follows the estimate of its API form with the thinking in it: the same session keeps its protection with the thinking and is over the bound without it', async () => {
    const usage = (o) => ({ context: { tokens: 150000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });
    const env = { ...ON, ...CASCADE, OMC_JEV_COMPACT_OWNER_TAIL_AGENTS: 'active' };
    const messages = () => ending([assistantRow(para('omega', 250000))], 30, { chars: 1500 });
    const plain = apiOf(messages());
    // 40000 characters of thinking and signature on the first assistant message: about 10000 tokens that the estimate adds, so that the window of the subagent (the estimate plus the host's buffer)
    // is wider by that and the bound under it with it. The protected text (the long answer) is over the bound of the narrower window and under the wider one.
    const thinking = plain.map((a, k) => (k === 1 ? { ...a, content: [{ type: 'thinking', thinking: 'T'.repeat(20000), signature: 'S'.repeat(20000) }, ...a.content] } : a));
    expect(thinking[1].role).toBe('assistant');
    const event = { agentId: 'sub-1', trigger: 'auto' };
    const without = compactRecord(await compactOnce(mod, messages(), { env, usage, api: plain }, event));
    const withIt = compactRecord(await compactOnce(mod, messages(), { env, usage, api: thinking }, event));
    expect(without).toMatchObject({ sig_chars_total: 0, owner_tail_applied: false, owner_tail: { overflow: true, boundary: 'old' } });
    expect(withIt).toMatchObject({ sig_chars_total: 40000, owner_tail_applied: true, owner_tail: { overflow: false, boundary: 'owner', protected_rows: 32 } });
    for (const record of [without, withIt]) expect(record.reason).not.toBe('exception');
  });

  it('the token accounting of a subagent (no host count, so an estimate) holds the thinking of its API form in tokens_before and in the target, and takes it off again in tokens_after', async () => {
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' }; // no cascade: the line of the record is the only reader of the thinking
    const messages = () => ending([assistantRow('Result of the subagent.')]);
    const plain = apiOf(messages());
    const chars = 20000 + 30000 + 700 + 311;
    const thinking = plain.map((a, k) => (k === 1 ? { ...a, content: [{ type: 'thinking', thinking: 'T'.repeat(20000), signature: 'S'.repeat(30000) }, ...a.content] } : k === 3 ? { ...a, content: [{ type: 'redacted_thinking', data: 'D'.repeat(700) }, { type: 'thinking', thinking: 'U'.repeat(311) }, ...a.content] } : a));
    const rates = (await cfgOf(env)).rates;
    const event = { agentId: 'sub-1', trigger: 'auto' };
    const without = await compactOnce(mod, messages(), { env, api: plain }, event);
    const withIt = await compactOnce(mod, messages(), { env, api: thinking }, event);
    const [a, b] = [compactRecord(without), compactRecord(withIt)];
    expect(a).toMatchObject({ result: 'jev', tokens_source: 'estimate', sig_chars_total: 0 });
    expect(b).toMatchObject({ result: 'jev', tokens_source: 'estimate', sig_chars_total: chars, sig_chars_mapped: chars, kept_from: 0 });
    // By hand: no prefix (the usage has no breakdown), the list of the API form (a block of thinking costs its overhead only) and the characters of the thinking at their rate.
    expect(a.tokens_before).toBe(Math.round(listTokens(plain, rates)));
    expect(b.tokens_before).toBe(Math.round(listTokens(thinking, rates) + RATE_SIG_OF_TEST * chars));
    expect(b.tokens_before - a.tokens_before).toBeGreaterThan(Math.round(RATE_SIG_OF_TEST * chars) - 2);
    expect(b.target_tokens).toBe(Math.floor(b.target * b.tokens_before));
    expect(b.target_tokens).toBeGreaterThan(a.target_tokens);
    // Every row is rebuilt without its thinking (kept_from 0): what is left is the same list in both sessions.
    // The characters of the thinking are taken off, the overhead of its blocks stays in the prediction (a block of thinking costs its overhead in the list): the difference is that overhead.
    expect(Math.abs(b.tokens_after - a.tokens_after - (listTokens(thinking, rates) - listTokens(plain, rates)))).toBeLessThanOrEqual(2);
    // And the prediction is the list of what came out, to a fraction of a percent.
    expect(Math.abs(a.tokens_after - listTokens(apiOf(without.out.messages), rates))).toBeLessThan(0.005 * a.tokens_after);
  });

  it('the main loop of the same shape is not protected (the whole conversation would be): the record shows from_idx 0 and the old boundary, also with the parameter', async () => {
    for (const env of [{}, { OMC_JEV_COMPACT_OWNER_TAIL_AGENTS: 'active' }]) {
      const r = compactRecord(await run(env));
      expect(r).toMatchObject({ owner_tail_applied: false, owner_tail: { from_idx: 0, boundary: 'old', overflow: false } });
      expect(r).not.toHaveProperty('owner_tail_tier');
    }
  });

  it('the main loop of a conversation with later owner rows is protected without the parameter, whatever the subagent setting', async () => {
    const r = compactRecord(await compactOnce(mod, withRows([]), { env: ON }));
    expect(r).toMatchObject({ owner_tail_applied: true, owner_tail: { boundary: 'owner', protected_rows: 2 } });
  });
});

describe('OWNER_TAIL: the stages that move text leave the protected rows alone', () => {
  // A message the user typed during a tool turn, in the envelope of the host.
  const steered = (words) => `<system-reminder>\nThe user sent a new message while you were working:\n${words}\n\nIMPORTANT: After completing your current task, you MUST address the user's message above. Do not ignore it.\n</system-reminder>`;
  const joined = (r) => r.out.messages.map((x) => x.text ?? '').join('\n');
  const kept = (r, text) => {
    expect(compactRecord(r)).toMatchObject({ result: 'jev', owner_tail_applied: true, owner_tail: { violations: 0 } });
    expect(joined(r)).toContain(text);
  };

  it('a pasted tag of the newest message of the owner is not moved, though a later row with results carries a message of the owner', async () => {
    const message = `Please check this.\n\n${tag(filler('alpha', 2500))}\n\nThanks for it.`;
    const messages = ending([
      ownerRow(message), { role: 'assistant', text: 'Reading.', toolUses: [{ tool_use_id: 'z1', tool: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', text: steered('and the log too'), toolResults: [{ tool_use_id: 'z1', text: 'listing', isError: false }] },
      assistantRow('Done.'),
    ]);
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active', OMC_JEV_COMPACT_PASTES: 'active' };
    expect(joined(await compactOnce(mod, messages, { env }))).not.toContain(message);
    const on = await compactOnce(mod, messages, { env: { ...env, OMC_JEV_COMPACT_OWNER_TAIL: 'active' } });
    kept(on, message);
    expect(on.calls.fetch.filter((c) => c.body.questions.pasted)).toHaveLength(0);
  });

  it('a long reply after the newest message of the owner is not moved, though messages typed during tool turns and later rows push the limit of the replies past it', async () => {
    const reply = para('kappa', 3000);
    const call = (id) => ({ role: 'assistant', text: 'Working.', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: 'ls' } }] });
    const result = (id) => ({ role: 'user', text: '', toolResults: [{ tool_use_id: id, text: 'listing', isError: false }] });
    const rows = [ownerRow('Please start.'), assistantRow('First.'), assistantRow(reply), assistantRow('Last of the first answer.')];
    for (let k = 1; k <= 6; k++) rows.push(call(`q${k}`), result(`q${k}`), { role: 'user', text: `Stop hook feedback: continue ${k}` }, assistantRow(`Continuing ${k}.`));
    const messages = ending(rows);
    // The API form also holds what the owner typed during the tool turns q1 to q3, which no row shows.
    const api = apiOf(messages);
    for (const id of ['q1', 'q2', 'q3']) {
      const at = api.findIndex((a) => a.content.some((b) => b.type === 'tool_result' && b.tool_use_id === id));
      api[at].content.push({ type: 'text', text: steered(`steer ${id}`) });
    }
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active', OMC_JEV_COMPACT_LONG_REPLIES: 'active' };
    const off = await compactOnce(mod, messages, { env, api });
    expect(compactRecord(off).replies.moved).toBe(1);
    const on = await compactOnce(mod, messages, { env: { ...env, OMC_JEV_COMPACT_OWNER_TAIL: 'active' }, api });
    kept(on, reply);
    expect(compactRecord(on).replies.moved).toBe(0);
  });
});

describe('OWNER_TAIL: the usage of every request, also of the decisions that were given up', () => {
  const high = (o, threshold = 167000) => ({ context: { tokens: 190000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: threshold } } : {}) } });
  // The write of the block files fails, so the plan stays over the bound after the questions were asked: the compaction is decided again for each boundary.
  // `paid(n)` says whether the answer to the n-th request carries a cost.
  const metered = (paid) => {
    let n = 0;
    return (body) => { n++; return okResponse({ ...JSON.parse(jev(body).text), usage: { input_tokens: 100 + n, output_tokens: 7, ...(paid(n) ? { cost_usd: 0.001 } : {}) }, model: 'jev-x' }); };
  };
  const scenario = (extra, paid = (n) => n === 1, threshold = 167000) => {
    const old = Array.from({ length: 24 }, (_, k) => para(`old${k}`, 3000)).join('\n\n');
    const rows = [ownerRow(old), assistantRow('Noted.'), ownerRow('Q small'), assistantRow(para('omega', 60000)), ownerRow(CROSS('done')), assistantRow(para('psi', 30000))];
    return { messages: ending(rows, 30, { chars: 4000 }), env: { ...ON, ...CASCADE, OMC_JEV_COMPACT_JEV_USAGE: '1', ...extra }, usage: (o) => high(o, threshold), respond: metered(paid), failWrite: (p) => p.startsWith(DIR) && p.endsWith('.txt') };
  };
  const run = (extra, paid) => {
    const { messages, ...options } = scenario(extra, paid);
    return compactOnce(mod, messages, options, { trigger: 'manual' });
  };
  // The same compaction through an event whose field `field` throws once, at its first read for which `when` holds: `decisions` counts the reads of the API form (one
  // per decision), `sent` the requests sent since the last of them.
  const runThrowing = async ({ messages, ...options }, field, when) => {
    const fake = fakeDollar({ messages, ...options });
    const read = fake.$.session.messages;
    let decisions = 0;
    let before = 0;
    let thrown = false;
    fake.$.session.messages = (opts) => { if (opts?.as === 'api') { decisions++; before = fake.calls.fetch.length; } return read(opts); };
    const values = { trigger: 'manual', messages, agentId: undefined, instructions: undefined };
    const get = () => {
      if (!thrown && when({ decisions, sent: fake.calls.fetch.length - before })) { thrown = true; throw new Error('boom'); }
      return values[field];
    };
    const event = Object.defineProperty({ ...values }, field, { get });
    await load(mod)['session.compact'](fake.$, event, async () => ({ messages: [] }));
    const record = compactRecord(fake);
    expect(record).toMatchObject({ result: 'fallback', reason: 'exception', error: 'boom' });
    return { record, ...fake };
  };
  const tokensOf = (entries) => entries.map((entry) => entry.input_tokens);
  const from101 = (count) => Array.from({ length: count }, (_, k) => 101 + k);

  it('the record has one entry per request sent, those of the given up decisions marked abandoned, and a cost seen only there makes the cost basis reported', async () => {
    const out = await run({});
    const record = compactRecord(out);
    expect(out.calls.fetch.filter((c) => c.body.state.results).length).toBeGreaterThan(1);
    expect(record.jev_usage).toHaveLength(out.calls.fetch.length);
    expect(new Set(record.jev_usage.map((entry) => entry.input_tokens)).size).toBe(out.calls.fetch.length);
    const given = record.jev_usage.filter((entry) => entry.abandoned === true);
    expect(given.length).toBeGreaterThan(0);
    expect(given.length).toBeLessThan(record.jev_usage.length);
    // The entries of the last decision stand first, parallel to jev_ms; those of the given up ones follow.
    expect(record.jev_usage.slice(0, record.jev_ms.length).some((entry) => entry.abandoned || entry.purpose)).toBe(false);
    expect(record.jev_usage.slice(-given.length)).toEqual(given);
    // The first request, of a given up decision, was the only one with a cost.
    expect(given.map((entry) => entry.input_tokens)).toContain(101);
    expect(record.cost_basis).toBe('reported');
  });

  it('the cost basis stays unknown without a cost, and is reported when only the last decision has one', async () => {
    const none = compactRecord(await run({}, () => false));
    expect(none.jev_usage.some((entry) => entry.abandoned)).toBe(true);
    expect(none.cost_basis).toBe('unknown');
    const sent = (await run({})).calls.fetch.length;
    const last = compactRecord(await run({}, (n) => n === sent));
    expect(last.jev_usage.filter((entry) => !entry.abandoned).map((entry) => entry.input_tokens)).toContain(100 + sent);
    expect(last.cost_basis).toBe('reported');
  });

  it('a last decision that sends no request (the request cap is used up) keeps the entries and the cost basis of the given up ones', async () => {
    for (const [paid, basis] of [[() => false, 'unknown'], [(n) => n === 1, 'reported']]) {
      const out = await run({ OMC_JEV_MAX_REQUESTS: '2' }, paid);
      const record = compactRecord(out);
      expect(record).toMatchObject({ result: 'fallback', reason: 'cap', cost_basis: basis });
      expect(out.calls.fetch).toHaveLength(2);
      expect(record.jev_usage.map((entry) => [entry.input_tokens, entry.abandoned])).toEqual([[101, true], [102, true]]);
    }
  });

  it('a repeated decision that throws before it sends a request keeps the entries and the cost basis of the given up one', async () => {
    for (const [paid, basis] of [[() => false, 'unknown'], [(n) => n === 1, 'reported']]) {
      // The field of the messages is read at the start of a decision, ahead of its requests.
      const { record, calls } = await runThrowing(scenario({}, paid), 'messages', ({ decisions, sent }) => decisions === 1 && sent > 0);
      expect(calls.fetch.length).toBeGreaterThan(0);
      expect(tokensOf(record.jev_usage)).toEqual(from101(calls.fetch.length));
      expect(record.jev_usage.every((entry) => entry.abandoned === true)).toBe(true);
      expect(record.cost_basis).toBe(basis);
      expect(record).not.toHaveProperty('jev_ms');
    }
  });

  // With the pastes stage on (and the stages switch off: with it on the pastes stage does not run), decide reads the agent id after the scoring requests went out and before it
  // waits for them (to start the question about pasted text): the throw comes with those requests in flight.
  const FULL = { OMC_JEV_COMPACT_FULL_INPUT: 'active', OMC_JEV_COMPACT_PASTES: 'active', OMC_JEV_COMPACT_JEV_STAGES: undefined };
  // With these switches the floor of the scenario is 128264 (the host's 190000 tokens less the removable results), above the bound of the threshold less FLOOR_MARGIN of
  // the window (167000 less 40000): the floor check then ends the decision before the scoring requests. The host's threshold is raised to 169000 (bound 129000) so the
  // floor passes; the threshold is an input of the host's usage, as in the other scenarios of this file.
  const FULL_THRESHOLD = 169000;

  it('a decision that throws after its scoring requests went out keeps their entries, first and parallel to jev_ms, the first decision and a repeated one', async () => {
    const sentBy = [];
    for (const decision of [1, 2]) {
      const throwAt = ({ decisions, sent }) => decisions === decision && sent > 0;
      const plain = await runThrowing(scenario(FULL, () => false, FULL_THRESHOLD), 'agentId', throwAt);
      const sent = plain.calls.fetch.length;
      sentBy.push(sent);
      expect(tokensOf(plain.record.jev_usage).sort((a, b) => a - b)).toEqual(from101(sent));
      expect(plain.record.cost_basis).toBe('unknown');
      const scoring = plain.record.jev_usage.filter((entry) => !entry.abandoned && !entry.purpose);
      expect(scoring.length).toBeGreaterThan(0);
      expect(plain.record.jev_ms).toHaveLength(scoring.length);
      expect(plain.record.jev_usage.slice(0, scoring.length)).toEqual(scoring);
      // The only cost is that of the last request, a scoring request of the decision that throws.
      const paid = await runThrowing(scenario(FULL, (n) => n === sent, FULL_THRESHOLD), 'agentId', throwAt);
      expect(paid.record.jev_usage.filter((entry) => !entry.abandoned && !entry.purpose).map((entry) => entry.input_tokens)).toContain(100 + sent);
      expect(paid.record.cost_basis).toBe('reported');
    }
    expect(sentBy[1]).toBeGreaterThan(sentBy[0]);
  });

  // Ninety results make three batches; the text of the oldest one, which is in the third batch, throws when it is read after two requests went out. The first of them
  // answers last.
  const betweenBatches = async (extra) => {
    let fake;
    let thrown = false;
    const base = [...conversation(90)];
    const [first] = base[2].toolResults;
    base[2] = { ...base[2], toolResults: [{ ...first, get text() { if (!thrown && fake?.calls.fetch.length >= 2) { thrown = true; throw new Error('boom'); } return first.text; } }] };
    const rows = frozen(base);
    const answered = [];
    const respond = (body, k) => new Promise((resolve) => setTimeout(() => {
      answered.push(k);
      resolve(okResponse({ ...JSON.parse(jev(body).text), usage: { input_tokens: 100 + k, output_tokens: 7, cost_usd: 0.001 }, model: 'jev-x' }));
    }, k === 1 ? 200 : 50));
    fake = fakeDollar({ env: { ...ACTIVE_ENV, ...extra }, messages: rows, respond });
    await load(mod)['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages: rows }), async () => ({ messages: [] }));
    const record = compactRecord(fake);
    expect(record).toMatchObject({ result: 'fallback', reason: 'exception', error: 'boom' });
    expect(fake.calls.fetch).toHaveLength(2);
    return { record, answered: [...answered] };
  };

  it('a throw while a later batch is built waits for the requests already sent and records what they answered, in the order sent', async () => {
    const { record, answered } = await betweenBatches({ OMC_JEV_COMPACT_JEV_USAGE: '1' });
    expect(answered).toEqual([2, 1]);
    expect(record.jev_usage).toEqual([101, 102].map((n) => ({ model: 'jev-x', input_tokens: n, output_tokens: 7, cost_usd: null })));
    expect(record.jev_ms).toHaveLength(2);
    expect(record.jev_ms[0]).toBeGreaterThanOrEqual(150);
    expect(record.jev_ms[1]).toBeLessThan(record.jev_ms[0]);
    expect(record.cost_basis).toBe('reported');
  });

  // Upstream: the entries, the model and the wait do not depend on the usage switch; only the tokens and the cost basis do.
  it('without the usage switch a throw keeps the entries with the model and no tokens, waits for the requests already sent, and adds no cost basis', async () => {
    const { record, answered } = await betweenBatches({});
    expect(answered).toEqual([2, 1]);
    expect(record.jev_usage).toEqual([101, 102].map(() => ({ model: 'jev-x', input_tokens: null, output_tokens: null, cost_usd: null })));
    expect(record.jev_ms).toHaveLength(2);
    expect(record).not.toHaveProperty('cost_basis');
  });

  it('without the usage switch the record keeps the entries with the model and no tokens when the compaction is decided again, and no cost basis', async () => {
    const record = compactRecord(await run({ OMC_JEV_COMPACT_JEV_USAGE: undefined }));
    expect(record).toHaveProperty('owner_tail');
    expect(record.jev_usage.length).toBeGreaterThan(0);
    for (const entry of record.jev_usage) expect(entry).toMatchObject({ model: 'jev-x', input_tokens: null, output_tokens: null, cost_usd: null });
    expect(record).not.toHaveProperty('cost_basis');
  });
});

describe('OWNER_TAIL: the invariant after the build', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const tmp = mkdtempSync(join(tmpdir(), 'jev-owner-tail-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  let count = 0;
  // A copy of the module whose build changes the protected answer (the invariant has no natural trigger: it is a guard against later changes of the stages).
  async function patched(change) {
    const dir = join(tmp, `m${++count}`);
    mkdirSync(join(dir, 'hooks'), { recursive: true });
    symlinkSync(join(root, 'scripts'), join(dir, 'scripts'));
    const text = readFileSync(join(root, 'hooks', 'jev-compaction.mjs'), 'utf8');
    const out = change(text);
    if (out === text) throw new Error('the patch of the module changed nothing');
    writeFileSync(join(dir, 'hooks', 'jev-compaction.mjs'), out);
    return import(pathToFileURL(join(dir, 'hooks', 'jev-compaction.mjs')).href);
  }
  const ROW = "const text = [m.text || '', ...traces].filter(Boolean).join('\\n');";
  const change = (text) => text.replace(ROW, ROW.replace(".join('\\n')", ".join('\\n').replace('FINAL ANSWER', 'CHANGED ANSWER')"));
  const rows = () => ending([ownerRow('Please finish.'), assistantRow('FINAL ANSWER is here.')]);

  it('unit: each protected element that is gone is named, the others are not; a delivered block after the owner\'s text and a trace after the answer are no change', () => {
    const prot = { rows: [0, 1, 2], user: 'Owner words', texts: ['first answer', 'second answer'] };
    const user = (text) => ({ role: 'user', text, toolUses: [], toolResults: [] });
    const asst = (text) => ({ role: 'assistant', text, toolUses: [] });
    expect(ownerTailViolations([user('Owner words'), asst('first answer'), asst('second answer')], prot)).toEqual([]);
    expect(ownerTailViolations([user('Owner words\n<system-reminder id="jev-1">delivered</system-reminder>'), asst('first answer\n[compacted] Bash(ls) - result removed'), asst('xx second answer')], prot)).toEqual([]);
    expect(ownerTailViolations([user('Owner'), asst('first answer'), asst('second answer')], prot)).toEqual(['owner_text']);
    expect(ownerTailViolations([user('Owner words'), asst('first answer')], prot)).toEqual(['assistant_text']);
    expect(ownerTailViolations([user('Owner words'), asst('second answer'), asst('first answer')], prot)).toEqual(['assistant_text']);
    expect(ownerTailViolations([asst('first answer second answer')], prot)).toEqual(['owner_text']);
    expect(ownerTailViolations([{ role: 'user', text: 'Owner words', toolResults: [{ tool_use_id: 't', text: 'r' }] }, asst('first answer'), asst('second answer')], prot)).toEqual(['owner_text']);
  });

  it('a protected text that came out changed leaves the conversation as it was: a skip with the text of the owner tail for the manual and plugin triggers, the summary of the host for an automatic one; the record says which element', async () => {
    const m = await patched(change);
    for (const trigger of ['manual', 'auto', 'plugin']) {
      const r = await compactOnce(m, rows(), { env: ON }, { trigger });
      // Upstream (`skip: e.trigger !== 'auto'`): an automatic compaction is not skipped, so the host's summary runs.
      if (trigger === 'auto') {
        expect(r.out, trigger).toEqual({ messages: [expect.objectContaining({ text: 'SUMMARY' })] });
        expect(r.seen, trigger).toHaveLength(1);
      } else {
        expect(r.out, trigger).toEqual({ skip: expect.stringContaining(OWNER_TAIL_SKIP) });
        expect(r.seen, trigger).toHaveLength(0);
      }
      expect(compactRecord(r), trigger).toMatchObject({ result: 'fallback', reason: 'owner_tail_changed', owner_tail_violations: ['assistant_text'], owner_tail: { violations: 1 } });
      expect(JSON.stringify(compactRecord(r))).not.toContain('FINAL ANSWER');
    }
  });

  it('with the switch off there is no check: the changed text goes out', async () => {
    const m = await patched(change);
    const r = await compactOnce(m, rows(), { env: STAGES });
    expect(r.out.messages.map((x) => x.text ?? '').join('\n')).toContain('CHANGED ANSWER');
    expect(compactRecord(r)).toMatchObject({ result: 'jev' });
  });

  it('no false positive: one API message with a text and a call for rows around a result and a delivered block, the protected text is still found in the joined group', async () => {
    const m = frozen([
      ...conversation(30).slice(0, -2),
      ownerRow('Please finish.'),
      { role: 'assistant', text: 'FINAL ANSWER part one.', toolUses: [{ tool_use_id: 'z1', tool: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'z1', text: `RESULT-Z ${'x'.repeat(3000)}`, isError: false }] },
      { role: 'assistant', text: 'FINAL ANSWER part two.', toolUses: [] },
    ]);
    const r = await compactOnce(mod, m, { env: ON });
    expect(compactRecord(r)).toMatchObject({ result: 'jev', owner_tail: { violations: 0, protected_rows: 3 } });
    expect(r.out.messages.map((x) => x.text ?? '').join('\n')).toContain('FINAL ANSWER part two.');
  });
});

describe('OWNER_TAIL: the own request and the host\'s small cut', () => {
  const env = { ...ON, OMC_JEV_COMPACT_AT_PERCENT: '60' };
  const highUsage = () => ({ context: { tokens: 130000, window: 200000 } });
  const turn = (handlers, fake) => handlers['turn.complete'](fake.$, { isAborted: false }, async () => 'ok');

  it('the own request that the host answers with the skip of the owner tail is logged with its own reason, not as a skip of another mod', async () => {
    const handlers = load(mod);
    const fake = fakeDollar({ env, messages: conversation(40, { chars: 4000 }), usage: highUsage, compactResult: { skip: `${OWNER_TAIL_SKIP} a protected text came out changed, nothing replaced` } });
    for (let k = 0; k < 7; k++) await turn(handlers, fake);
    expect(fake.calls.compact).toBe(2);
    expect(fake.records().find((x) => x.event === 'own_threshold')).toMatchObject({ result: 'rejected', reason: 'owner_tail_changed' });
    const other = fakeDollar({ env, messages: conversation(40, { chars: 4000 }), usage: highUsage, compactResult: { skip: 'vetoed by another mod' } });
    const h2 = load(mod);
    for (let k = 0; k < 7; k++) await turn(h2, other);
    expect(other.records().find((x) => x.event === 'own_threshold')).toMatchObject({ reason: 'host_skipped' });
  });

  it('a cut under HOST_MIN_CUT of a manual compaction goes to the host without the owner tail and is made by the module with it (the summary would take the text)', async () => {
    const run = (extra, trigger) => compactOnce(mod, withRows([], 30, { chars: 1900 }), { env: { ...STAGES, ...CASCADE, OMC_JEV_COMPACT_HOST_HANDOFF: '1', ...extra }, usage: () => ({ context: { tokens: 130000, window: 200000 } }) }, { trigger });
    for (const trigger of ['manual']) {
      const off = await run({}, trigger);
      expect(compactRecord(off), trigger).toMatchObject({ result: 'fallback', reason: 'cut_below_host_min' });
      const on = await run({ OMC_JEV_COMPACT_OWNER_TAIL: 'active' }, trigger);
      expect(compactRecord(on), trigger).toMatchObject({ result: 'jev', owner_tail_applied: true });
    }
  });
});

// --- HOST_ATTACHMENTS (A1, A2) ----------------------------------------------------------------------------------------------------------------------------------------------
const HA = { ...ACTIVE_ENV, OMC_JEV_COMPACT_HOST_ATTACHMENTS: '1' };
const INSTR = `<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions.\n\nContents of /x/CLAUDE.md: ${para('rule', 4000)}\n</system-reminder>`;
const SKILLS = `<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n- a: ${para('desc', 2000)}\n</system-reminder>`;
const INVOKED = `<system-reminder>\nThe following skills were invoked EARLIER in this session:\n\n### Skill: demo\n${para('body', 1500)}\n</system-reminder>`;
const ADVISOR = '<system-reminder>\n# Advisor Tool\nYou have access to an advisor.\n</system-reminder>';
const FRAME = (text) => `Another Claude session sent a message while you were working:\n<cross-session-message from="track-1">${text}</cross-session-message>`;
/** The API form of a conversation as the host writes it: consecutive user rows join, `extras` ({row: [texts]}) are attachments written after the text of that row. */
function apiWith(messages, extras = {}) {
  const api = [];
  messages.forEach((m, i) => {
    const content = m.role === 'assistant'
      ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...(m.toolUses || []).map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
      : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])];
    for (const t of extras[i] || []) content.push({ type: 'text', text: t });
    const last = api[api.length - 1];
    if (m.role === 'user' && last?.role === 'user') last.content.push(...content);
    else api.push({ role: m.role, content });
  });
  return api;
}

describe('HOST_ATTACHMENTS: the user rows of text lose their handle and the old attachments of the host do not come back', () => {
  // 0 user (the task), 1 assistant, 2 user, 3 assistant, 4 user, then 30 call/result pairs and a closed loop.
  const rows = () => withRows([assistantRow('First answer.'), ownerRow('Second question'), assistantRow('Second answer.'), ownerRow('Third question')], 30);
  const extras = { 0: [INSTR], 2: [SKILLS, INVOKED], 4: [] };
  const run = (env, options = {}, event = {}, build = rows) => { const messages = build(); return compactOnce(mod, messages, { env, api: options.api ?? apiWith(messages, options.extras ?? extras), ...options }, event); };
  const row = (r, text) => r.out.messages.find((m) => m.role === 'user' && typeof m.text === 'string' && m.text.startsWith(text));

  it('configuration: only 1 or true (any case) turns the switch on', async () => {
    const get = async (value) => (await cfgOf({ ...ACTIVE_ENV, ...(value === undefined ? {} : { OMC_JEV_COMPACT_HOST_ATTACHMENTS: value }) })).hostAttachments;
    expect(await get(undefined)).toBe(false);
    for (const v of ['1', 'true', 'TRUE', ' 1 ']) expect(await get(v), v).toBe(true);
    for (const v of ['0', '', 'active', 'on', 'yes', 'off']) expect(await get(v), v).toBe(false);
  });

  it('with the switch off the rows keep their handles and the record has no attachment fields (the value of the switch unset or not 1/true)', async () => {
    for (const value of [undefined, '0', 'active', '']) {
      const r = await run({ ...ACTIVE_ENV, ...(value === undefined ? {} : { OMC_JEV_COMPACT_HOST_ATTACHMENTS: value }) });
      expect(row(r, 'Task:').handle, String(value)).toBe('h0');
      expect(row(r, 'Second question').handle).toBe('h2');
      expect(compactRecord(r)).not.toHaveProperty('attachments_dropped');
      expect(compactRecord(r)).not.toHaveProperty('rebuilt_user');
    }
  });

  it('with the switch on every user row of text before the tail is built from its text without its handle (the words unchanged), the rows of the tail and the other rows are as they were', async () => {
    const r = await run(HA);
    expect(compactRecord(r)).toMatchObject({ result: 'jev', rebuilt_user: 3 }); // the three rows; the closing request is the newest message
    for (const text of ['Task:', 'Second question', 'Third question']) {
      expect(row(r, text), text).toBeDefined();
      expect(row(r, text).handle, text).toBeUndefined();
    }
    expect(row(r, 'Task: review the notes and count the lines.').text).toBe('Task: review the notes and count the lines.');
    // The closing request and the answer are the rows of the tail (a closed loop: nothing is kept after it, the request stays a row of text before it).
    const assistant = r.out.messages.find((m) => m.text === 'First answer.');
    expect(assistant.handle).toBeUndefined(); // an assistant row before the tail is rebuilt as always
  });

  it('the attachments the host wrote after the rows are counted as taken off, by kind, with what the host announces again', async () => {
    const r = await run(HA);
    const record = compactRecord(r);
    expect(record).toMatchObject({ attachments_dropped: 3, attachments_kinds: { instructions: 1, skill_listing: 1, invoked_skills: 1 }, attachments_skills: ['demo'], attachments_back: 0, advisor_blocks: 0 });
    expect(record.attachments_dropped_tokens).toBe(Math.round(0.43 * (INSTR.length + SKILLS.length + INVOKED.length)));
    expect(record.attachments_kinds_tokens.instructions).toBe(Math.round(0.43 * INSTR.length));
    // The host announces the instructions and the list again; the invoked skills are never announced again.
    expect(record.attachments_resent_tokens).toBe(Math.round(0.43 * (INSTR.length + SKILLS.length)));
  });

  it('the prediction counts what the attachments give back, less what the host announces again: tokens_after_pred falls by the difference', async () => {
    const env = { ...HA, OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' };
    const off = compactRecord(await run({ ...env, OMC_JEV_COMPACT_HOST_ATTACHMENTS: '0' }, {}, { trigger: 'manual' }));
    const on = compactRecord(await run(env, {}, { trigger: 'manual' }));
    const gone = on.attachments_dropped_tokens - on.attachments_resent_tokens;
    expect(gone).toBe(Math.round(0.43 * INVOKED.length));
    expect(on.tokens_after_pred).toBeLessThan(off.tokens_after_pred);
    expect(off.tokens_after_pred - on.tokens_after_pred).toBeGreaterThan(gone - 2);
    expect(off.tokens_after_pred - on.tokens_after_pred).toBeLessThan(gone + 2);
  });

  it('a row with an image or with [Image #N], a /goal record, a turn with an image or a row of the open loop keeps its handle (and its attachments come back)', async () => {
    const build = () => withRows([assistantRow('First answer.'), ownerRow('Look at [Image #1] please'), assistantRow('Seen.'), ownerRow('<command-name>/goal</command-name> finish all'), assistantRow('Goal set.'), ownerRow('Plain row')], 30);
    const messages = build();
    const r = await run(HA, { api: apiWith(messages, { 0: [INSTR], 2: [SKILLS], 4: [INVOKED], 6: [] }) }, {}, () => messages);
    expect(row(r, 'Look at').handle).toBe('h2');
    expect(row(r, '<command-name>/goal').handle).toBe('h4');
    expect(row(r, 'Plain row').handle).toBeUndefined();
    expect(row(r, 'Task:').handle).toBeUndefined();
    const record = compactRecord(r);
    expect(record).toMatchObject({ rebuilt_user: 2, attachments_dropped: 1, attachments_back: 2 });
    expect(record.attachments_back_tokens).toBe(Math.round(0.43 * (SKILLS.length + INVOKED.length)));
  });

  it('a row that opens the tail (from keepFrom on) keeps its handle: a user row of text inside the open loop is not rebuilt', async () => {
    const build = () => {
      // The last assistant message holds a call: the loop is open from it on, and the owner's line after its result stands in the tail.
      return [...conversation(30).slice(0, -2), { role: 'user', text: 'Please fix it.', toolUses: [] }].map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
    };
    const r = await run(HA, {}, {}, build);
    expect(row(r, 'Please fix it.')?.handle).toBeDefined();
    expect(compactRecord(r)).toMatchObject({ result: 'jev', rebuilt_user: 1 });
    expect(row(r, 'Task:').handle).toBeUndefined();
  });

  it('a message delivered after the text of a rebuilt row goes into the row in its envelope; with the switch off the row keeps its handle and the host brings it back', async () => {
    const messages = rows();
    const api = apiWith(messages, { 2: [INSTR, FRAME('Hello from the track.')] });
    const on = await run(HA, { api });
    expect(row(on, 'Second question').text).toContain('Hello from the track.');
    expect(row(on, 'Second question').text).toMatch(/^Second question\n<system-reminder id="jev-1">/);
    expect(compactRecord(on)).toMatchObject({ rebuilt_user: 3, queued_other: 1 });
    expect(compactRecord(on).attachments_kinds).toEqual({ instructions: 1 }); // the delivered message is no attachment
    const off = await run(ACTIVE_ENV, { api });
    expect(row(off, 'Second question').handle).toBe('h2');
    expect(row(off, 'Second question').text).not.toContain('Hello from the track.');
  });

  it('a /goal record in a turn keeps every row of that turn and hands an advisor reminder of the turn to the summary, whichever row is the last of the turn', async () => {
    const build = () => withRows([assistantRow('First answer.'), ownerRow('<command-name>/goal</command-name> finish all'), ownerRow('Plain after the goal')], 30);
    const messages = build();
    const plain = await run(HA, { api: apiWith(messages, {}) }, {}, () => messages);
    expect(row(plain, '<command-name>/goal').handle).toBe('h2');
    expect(row(plain, 'Plain after the goal').handle).toBe('h3');
    expect(row(plain, 'Task:').handle).toBeUndefined();
    const advisor = await run(HA, { api: apiWith(messages, { 3: [ADVISOR] }) }, {}, () => messages);
    expect(compactRecord(advisor)).toMatchObject({ result: 'fallback', reason: 'advisor_command' });
  });

  it('the envelopes a rebuilt row of text gets for its deliveries come on top of the prediction', async () => {
    const env = { ...HA, OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' };
    const messages = rows();
    const without = compactRecord(await run(env, { api: apiWith(messages, {}) }, { trigger: 'manual' }, () => messages));
    const withFrame = compactRecord(await run(env, { api: apiWith(messages, { 2: [FRAME('Hello from the track.')] }) }, { trigger: 'manual' }, () => messages));
    expect(withFrame.queued_other).toBe(1);
    const growth = withFrame.tokens_after_pred - without.tokens_after_pred;
    expect(growth).toBeGreaterThan(10);
    expect(growth).toBeLessThan(40);
  });

  it('an attachment the host folded into the content of a rebuilt result row is counted as taken off but not predicted twice: the prediction is the one without it', async () => {
    const env = { ...HA, OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' };
    const messages = rows();
    const plainApi = apiWith(messages, {});
    const folded = plainApi.map((a) => ({ ...a, content: a.content.map((b) => (b.type === 'tool_result' && b.tool_use_id === 't1' ? { ...b, content: `${b.content}\n\n${INVOKED}` } : b)) }));
    const without = compactRecord(await run(env, { api: plainApi }, { trigger: 'manual' }, () => messages));
    const withFold = compactRecord(await run(env, { api: folded }, { trigger: 'manual' }, () => messages));
    expect(withFold).toMatchObject({ attachments_dropped: 1, attachments_kinds: { invoked_skills: 1 } });
    expect(without.attachments_dropped).toBe(0);
    expect(withFold.tokens_after_pred).toBe(without.tokens_after_pred);
  });

  it('a block made only of envelopes of this module is no attachment; an escaped opener (&lt;system-reminder) is read as the row it shows', async () => {
    const messages = withRows([assistantRow('First answer.'), ownerRow('<system-reminder>\nmy pasted note\n</system-reminder>')], 30);
    const own = '<system-reminder id="jev-1">\nsome carried text\n</system-reminder id="jev-1">';
    const api = apiWith(messages, { 0: [own] });
    const escaped = api.map((a) => (a.role === 'user' && a.content.some((b) => b.text?.startsWith('<system-reminder>\nmy pasted')) ? { ...a, content: a.content.map((b) => (b.text?.startsWith('<system-reminder>\nmy pasted') ? { ...b, text: b.text.replace('<system-reminder>', '&lt;system-reminder>') } : b)) } : a));
    const r = await run(HA, { api: escaped }, {}, () => messages);
    // The row is found by its text through the escaped opener, so it is not counted as an attachment of the first turn (the text the rows show is no attachment).
    expect(compactRecord(r)).toMatchObject({ attachments_dropped: 0 });
    // The assistant message before the turn cannot be placed (its text shows no row), so the bounds of the turn come from the row found through the escaped opener: it is rebuilt.
    const lost = escaped.map((a) => (a.role === 'assistant' && a.content.some((b) => b.text === 'First answer.') ? { ...a, content: [{ type: 'text', text: 'Another text' }] } : a));
    const found = await run(HA, { api: lost }, {}, () => messages);
    expect(row(found, '<system-reminder>\nmy pasted').handle).toBeUndefined();
    expect(row(found, 'Task:').handle).toBeUndefined();
  });

  it('the advisor: a reminder in the turn of a row of text rebuilds that row (the host announces the advisor again from the setting); the record counts the reminders', async () => {
    const r = await run(HA, { extras: { 2: [ADVISOR] } });
    expect(compactRecord(r)).toMatchObject({ result: 'jev', advisor_blocks: 1, attachments_kinds: { advisor_tool: 1 } });
    expect(row(r, 'Second question').handle).toBeUndefined();
  });

  it('the advisor reminder in its three forms (the full instructions, the short sentence of an announcement, the removal) is one block each and rebuilds the row of its turn', async () => {
    const forms = [ADVISOR, '<system-reminder>\nThe advisor tool is available; the advisor instructions announced earlier apply.\n</system-reminder>', '<system-reminder>\nThe advisor tool is no longer available; disregard the earlier advisor instructions.\n</system-reminder>'];
    for (const form of forms) {
      const r = await run(HA, { extras: { 2: [form] } });
      expect(compactRecord(r), form).toMatchObject({ result: 'jev', advisor_blocks: 1 });
      expect(row(r, 'Second question').handle).toBeUndefined();
    }
    // A reminder that only looks like one (quoted inside text, no line break after the tag) is not counted.
    expect(compactRecord(await run(HA, { extras: { 2: ['<system-reminder># Advisor Tool</system-reminder>'] } }))).toMatchObject({ advisor_blocks: 0 });
  });

  it('every kind of attachment is told by the first line the host renders it with, and a list or a restored file is announced again or not as the kind says', async () => {
    const kinds = {
      instructions: 'Codebase and user instructions are shown below.\nx', instructions_reread: 'Instruction files were re-read after the change.', session_context: "As you answer the user's questions, you can use the following context:\nx",
      skill_listing: 'New skills discovered in /x:\n- a', agent_listing: 'New agent types are now available for the Agent tool:\n- a', deferred_tools: 'The following tools just became available:\n- a',
      mcp_instructions: '# MCP Server Instructions\n\n## a', environment: '# Environment\nYou have been invoked in', environment_update: '# Environment update\nx', model: 'You are powered by the model named M.',
      language: '# Language\nAlways respond in Polish.', date: "Today's date is 2026-11-25.", date_change: 'The date has changed. Today is 2026-11-26.', advisor_tool: '# Advisor Tool\nx', auto_mode: 'While auto mode is active, x',
      remote_session_change: 'From here on, do not add attribution lines x', invoked_skills: 'The following skills were invoked EARLIER in this session:\n\n### Skill: s\nx', file: 'Called the Read tool with the following input: {}',
      compact_file_reference: 'Note: /x/a.ts was read before the last conversation was summarized, but the contents are too large', hook_session_start: 'SessionStart:compact hook additional context: x', hook_context: 'UserPromptSubmit hook additional context: x',
      task_status: 'Background shell abc finished.', edited_file: 'Note: /x/a.ts changed on disk since you last read it', nested_memory: 'Contents of /x/CLAUDE.md:\nx', image_paths: 'The 2 attached images, in display order, are also saved at /x', host_reminder: "The task tools haven't been used recently.",
    };
    const reminders = Object.values(kinds).map((line) => `<system-reminder>\n${line}\n</system-reminder>`);
    const r = await run(HA, { extras: { 0: reminders } });
    const record = compactRecord(r);
    expect(Object.keys(record.attachments_kinds).sort()).toEqual(Object.keys(kinds).sort());
    expect(record.attachments_dropped).toBe(Object.keys(kinds).length);
    // Announced again: instructions, session context, environment, model, language, date, advisor, auto mode, remote session change (kind true), the three lists whose entries do not come back, the SessionStart hooks (always).
    const again = ['instructions', 'session_context', 'environment', 'model', 'language', 'date', 'advisor_tool', 'auto_mode', 'remote_session_change', 'skill_listing', 'agent_listing', 'deferred_tools', 'mcp_instructions', 'hook_session_start'];
    const chars = (kind) => `<system-reminder>\n${kinds[kind]}\n</system-reminder>`.length;
    expect(record.attachments_resent_tokens).toBe(Math.round(0.43 * again.reduce((n, kind) => n + chars(kind), 0)));
    expect(record.attachments_skills).toEqual(['s']);
  });

  it('the advisor: a carrier that cannot be rebuilt without a loss hands the compaction to the summary (image, /goal record, open loop, cut form)', async () => {
    const withImage = () => apiWith(rows(), { 2: [ADVISOR] }).map((a, k) => (k === 2 ? { ...a, content: [...a.content, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } : a));
    expect(compactRecord(await run(HA, { api: withImage() }))).toMatchObject({ result: 'fallback', reason: 'advisor_image' });
    const goalRows = () => withRows([assistantRow('First answer.'), ownerRow('<command-name>/goal</command-name> finish')], 30);
    const goalMessages = goalRows();
    expect(compactRecord(await run(HA, { api: apiWith(goalMessages, { 2: [ADVISOR] }) }, {}, () => goalMessages))).toMatchObject({ result: 'fallback', reason: 'advisor_command' });
    // The reminder stands in the turn of the open loop (after the last owner row, before keepFrom does not hold).
    const open = () => [...conversation(30).slice(0, -2), { role: 'user', text: 'Please fix it.', toolUses: [] }].map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
    const openMessages = open();
    expect(compactRecord(await run(HA, { api: apiWith(openMessages, { 61: [ADVISOR] }) }, {}, () => openMessages))).toMatchObject({ result: 'fallback', reason: 'advisor_in_tail' });
    // A form cut by the host: the conversation holds more rows than it can show.
    const longMessages = withRows([], 2100);
    const cut = apiWith(longMessages).slice(-2000);
    expect(compactRecord(await run(HA, { api: cut }, {}, () => longMessages))).toMatchObject({ result: 'fallback', reason: 'advisor_form_cut' });
  });

  it('with the switch off the advisor reminder blocks nothing and the module does what it did before', async () => {
    const r = await run(ACTIVE_ENV, { extras: { 2: [ADVISOR] } });
    expect(compactRecord(r)).toMatchObject({ result: 'jev' });
    expect(compactRecord(r)).not.toHaveProperty('advisor_blocks');
  });
});

describe('HOST_ATTACHMENTS: the reminders a result holds in its own text', () => {
  const reminder = (k) => `<system-reminder>\nNote ${k}\n</system-reminder>`;
  // `own` stands in the text of the result of t2, `shown` is what the API form shows for that result.
  const run = (own, shown) => {
    const rows = conversation(30);
    rows[4] = { ...rows[4], toolResults: [{ ...rows[4].toolResults[0], text: `RESULT-2 ${own.join('\n')}` }] };
    const messages = frozen(rows);
    const api = apiWith(messages).map((a) => ({ ...a, content: a.content.map((b) => (b.tool_use_id === 't2' && b.type === 'tool_result' ? { ...b, content: `RESULT-2 ${shown.join('\n')}` } : b)) }));
    return compactOnce(mod, messages, { env: HA, api });
  };

  it('as many of each are taken off as the text holds, in any order; every further one is an attachment', async () => {
    const own = [reminder(1), reminder(2), reminder(1)];
    expect(compactRecord(await run(own, [reminder(2), reminder(1), reminder(1)]))).toMatchObject({ result: 'jev', attachments_dropped: 0, attachments_back: 0 });
    expect(compactRecord(await run(own, [reminder(1), reminder(1), reminder(1), reminder(2), reminder(2), reminder(3)]))).toMatchObject({ result: 'jev', attachments_dropped: 3 });
  });

  // A search through a list of them is quadratic; in reverse order every search reads the whole list, whatever the engine saves on taking off the head of a list.
  it.each([
    ['a few notes repeated in the order of the text', (k) => k % 3, (list) => list],
    ['different notes in reverse order', (k) => k, (list) => [...list].reverse()],
  ])('tens of thousands of them are read in linear time, %s, and none counts as an attachment', async (_, note, ordered) => {
    const own = Array.from({ length: 64_000 }, (_, k) => reminder(note(k)));
    const t0 = performance.now();
    const r = await run(own, ordered(own));
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(compactRecord(r)).toMatchObject({ result: 'jev', attachments_dropped: 0, attachments_back: 0 });
  }, 120_000);
});

describe('HOST_ATTACHMENTS: a row the host flags isMeta', () => {
  // A row of a hook with no known prefix stands between the question of the user, with its answer, and the open loop.
  const QUESTION = 'Real question: fix the parser.';
  const NOTE = 'Keep going until the tests pass.';
  const flagged = () => ending([
    ownerRow(`${QUESTION}\n\n<pasted_content id="1">${para('log', 3000)}</pasted_content>\n\n${para('detail', 300)}`),
    assistantRow('FINAL ANSWER is here.'),
    { role: 'user', text: NOTE, isMeta: true },
    { role: 'assistant', text: 'Working.', toolUses: [{ tool_use_id: 'z1', tool: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', text: '', toolResults: [{ tool_use_id: 'z1', text: 'a.ts b.ts', isError: false }] },
  ]);
  const row = (r, text) => r.out.messages.find((m) => m.role === 'user' && typeof m.text === 'string' && m.text.startsWith(text));
  const run = (messages, env, extras) => compactOnce(mod, messages, { env, api: apiWith(messages, extras) });

  it('keeps its handle and its flag through two compactions, so the next one still protects the message of the user', async () => {
    const env = { ...HA, OMC_JEV_COMPACT_OWNER_TAIL: 'active' };
    const messages = flagged();
    const at = messages.findIndex((m) => m.text === NOTE);
    const first = await run(messages, env, { [at]: [INSTR] });
    expect(compactRecord(first)).toMatchObject({ result: 'jev', owner_tail: { boundary: 'owner', violations: 0 }, attachments_back: 1 });
    expect(row(first, NOTE)).toMatchObject({ handle: `h${at}`, isMeta: true });
    const again = Object.freeze(first.out.messages.map((m) => Object.freeze({ ...m })));
    const second = await run(again, env, {});
    expect(compactRecord(second)).toMatchObject({ result: 'jev', owner_tail: { boundary: 'owner', violations: 0, protected_rows: 3 } });
    expect(again[compactRecord(second).owner_tail.from_idx].text.startsWith(QUESTION)).toBe(true);
    expect(row(second, NOTE).isMeta).toBe(true);
  });

  it('is not the newest message of the user for the paste stage of the next compaction', async () => {
    const stages = { ...HA, OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active', OMC_JEV_COMPACT_PASTES: 'active', OMC_JEV_COMPACT_PASTE_MIN_CHARS: '400', OMC_JEV_COMPACT_PASTE_YES: '0.7' };
    const first = await run(flagged(), HA, {});
    const again = Object.freeze(first.out.messages.map((m) => Object.freeze({ ...m })));
    const second = await run(again, stages, {});
    // The paste of the newest message of the user stays, as that message does.
    expect(row(second, QUESTION).text).toContain('<pasted_content id="1">');
    expect(compactRecord(second).pastes).toMatchObject({ tags: 0 });
  });

  it('as the carrier of the advisor reminder it cannot be rebuilt: the compaction goes to the summary', async () => {
    const messages = flagged();
    const at = messages.findIndex((m) => m.text === NOTE);
    expect(compactRecord(await run(messages, HA, { [at]: [ADVISOR] }))).toMatchObject({ result: 'fallback', reason: 'advisor_meta_row' });
  });
});

describe('HOST_ATTACHMENTS: the newest message of the user', () => {
  const reminder = (line) => `<system-reminder>\n${line}\n</system-reminder>`;
  const FILE = reminder('Called the Read tool with the following input: {"file_path":"/x/a.ts"}');
  const HOOK = reminder('UserPromptSubmit hook additional context: use the project rules.');
  const DATE = reminder("Today's date is 2000-01-01.");
  const ASKED = 'Fix the bug in @src/a.ts please.';
  // The message the open loop works on stands before it; an older message of the user stands at row 0.
  const working = (...after) => ending([
    ownerRow(ASKED),
    ...after,
    { role: 'assistant', text: 'Working.', toolUses: [{ tool_use_id: 'z1', tool: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', text: '', toolResults: [{ tool_use_id: 'z1', text: 'a.ts b.ts', isError: false }] },
  ]);
  const NEWEST = 61;
  const run = (messages, env, extras) => compactOnce(mod, messages, { env, api: apiWith(messages, extras) });
  const row = (r, text) => r.out.messages.find((m) => m.role === 'user' && typeof m.text === 'string' && m.text.startsWith(text));
  const rate = (...texts) => Math.round(0.43 * texts.reduce((n, t) => n + t.length, 0));

  it.each([
    ['alone', {}],
    ['with the owner tail and the tail by the open loop', { OMC_JEV_COMPACT_OWNER_TAIL: 'active', OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active' }],
  ])('keeps its handle, so its files and hook contexts come back, %s; older rows lose theirs', async (_, extra) => {
    const r = await run(working(), { ...HA, ...extra }, { 0: [INVOKED], [NEWEST]: [FILE, HOOK] });
    expect(row(r, ASKED).handle).toBe(`h${NEWEST}`);
    expect(row(r, 'Task:').handle).toBeUndefined();
    expect(compactRecord(r)).toMatchObject({ result: 'jev', rebuilt_user: 1, attachments_kinds: { invoked_skills: 1 }, attachments_back: 2 });
    expect(compactRecord(r).attachments_back_tokens).toBe(rate(FILE, HOOK));
  });

  it('keeps the handles of the rows after it in its turn, the one the attachments are counted with among them', async () => {
    const monitor = '<ci-monitor-event>the build is red</ci-monitor-event>';
    const r = await run(working(ownerRow(monitor)), HA, { [NEWEST + 1]: [FILE] });
    expect(row(r, ASKED).handle).toBe(`h${NEWEST}`);
    expect(row(r, monitor).handle).toBe(`h${NEWEST + 1}`);
    expect(compactRecord(r)).toMatchObject({ attachments_dropped: 0, attachments_back: 1 });
  });

  it('rebuilds a row of text before it in the same turn like an older one', async () => {
    const early = 'Stop hook feedback: keep going';
    const messages = ending([ownerRow(early), ownerRow(ASKED), assistantRow('Done.')]);
    const r = await run(messages, HA, {});
    expect(row(r, early).handle).toBeUndefined();
    expect(row(r, ASKED).handle).toBe(`h${NEWEST + 1}`);
  });

  it('is the newest row with words of the user: a later row of a hook is rebuilt like an older one', async () => {
    const hook = 'Stop hook feedback: keep going';
    const messages = ending([ownerRow(ASKED), assistantRow('Done.'), ownerRow(hook), assistantRow('Going on.')]);
    const r = await run(messages, HA, { [NEWEST]: [FILE], [NEWEST + 2]: [HOOK] });
    expect(row(r, ASKED).handle).toBe(`h${NEWEST}`);
    expect(row(r, hook).handle).toBeUndefined();
    expect(compactRecord(r)).toMatchObject({ attachments_kinds: { hook_context: 1 }, attachments_back: 1 });
  });

  it('is rebuilt for the advisor reminder only when the host announces again every attachment of its turn', async () => {
    const lossless = await run(working(), HA, { [NEWEST]: [ADVISOR, DATE] });
    expect(compactRecord(lossless)).toMatchObject({ result: 'jev', advisor_blocks: 1, attachments_dropped: 2 });
    expect(row(lossless, ASKED).handle).toBeUndefined();
    const lossy = await run(working(), HA, { [NEWEST]: [ADVISOR, FILE] });
    expect(compactRecord(lossy)).toMatchObject({ result: 'fallback', reason: 'advisor_newest_row' });
  });

  it('keeps its handle also as the first row of its turn, behind an answer of text', async () => {
    const messages = ending([assistantRow('Here is the answer.'), ownerRow(ASKED), ...working().slice(NEWEST + 1)]);
    const r = await run(messages, HA, { [NEWEST + 1]: [FILE] });
    expect(row(r, ASKED).handle).toBe(`h${NEWEST + 1}`);
    expect(compactRecord(r)).toMatchObject({ result: 'jev', attachments_dropped: 0, attachments_back: 1 });
  });

  it('is rebuilt for the advisor reminder beside the context of a session start, which the host announces again', async () => {
    const START = reminder('SessionStart hook additional context: the project notes.');
    const r = await run(working(), HA, { [NEWEST]: [ADVISOR, START] });
    expect(compactRecord(r)).toMatchObject({ result: 'jev', advisor_blocks: 1, attachments_dropped: 2 });
    expect(row(r, ASKED).handle).toBeUndefined();
  });

  it('is not a later message of another session, also with the setting that lets one bound the owner tail', async () => {
    const other = CROSS('the other track is done');
    const messages = ending([ownerRow(ASKED), assistantRow('Done.'), ownerRow(other), assistantRow('Noted.')]);
    const r = await run(messages, { ...HA, OMC_JEV_COMPACT_OWNER_TAIL_CROSS_SESSION: 'on' }, { [NEWEST]: [FILE] });
    expect(row(r, ASKED).handle).toBe(`h${NEWEST}`);
    expect(row(r, other).handle).toBeUndefined();
    expect(compactRecord(r)).toMatchObject({ attachments_dropped: 0, attachments_back: 1 });
  });

  // Without the owner tail the blocks stage reaches the newest message: a moved paragraph rebuilds the row from its text.
  const LONG = `${ASKED}\n\n${para('alpha', 900)}\n\n${para('beta', 900)}`;
  const asking = (...after) => ending([ownerRow(LONG), ...after, ...working().slice(NEWEST + 1)]);
  const staged = { ...HA, OMC_JEV_COMPACT_JEV_STAGES: 'active', OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active' };

  it('is left alone by the blocks stage, with the rows after it in its turn, while the turn holds an attachment the host never announces again', async () => {
    const report = agentRow('worker', `${para('gamma', 900)}\n\n${para('delta', 900)}`);
    const r = await run(asking(ownerRow(report)), staged, { [NEWEST]: [FILE] });
    expect(row(r, ASKED)).toMatchObject({ handle: `h${NEWEST}`, text: LONG });
    expect(row(r, HEAD)).toMatchObject({ handle: `h${NEWEST + 1}`, text: report });
    expect(compactRecord(r)).toMatchObject({ result: 'jev', blocks: { moved: 0 }, attachments_back: 1 });
  });

  it.each([
    ['no attachment', []],
    ['only attachments the host announces again', [DATE]],
    ['the advisor reminder and nothing that would be lost', [ADVISOR, DATE]],
  ])('gives its blocks to the blocks stage as before when its turn holds %s', async (_, attached) => {
    const r = await run(asking(), staged, { [NEWEST]: attached });
    expect(row(r, ASKED).handle).toBeUndefined();
    expect(row(r, ASKED).text).not.toBe(LONG);
    expect(compactRecord(r).blocks.moved).toBeGreaterThan(0);
  });
});

describe('HOST_ATTACHMENTS: the names of used skills in the record, and linear time', () => {
  const rows = () => withRows([assistantRow('First answer.'), ownerRow('Second question'), assistantRow('Second answer.'), ownerRow('Third question')], 30);
  const run = (env, texts) => { const messages = rows(); return compactOnce(mod, messages, { env, api: apiWith(messages, { 2: texts }) }); };
  const reminder = (body) => `<system-reminder>\n${body}\n</system-reminder>`;
  const used = (...names) => reminder(`The following skills were invoked EARLIER in this session:\n\n${names.map((name) => `### Skill: ${name}\nbody`).join('\n\n')}`);
  const loaded = (directory) => `Base directory for this skill: ${directory}\n\nDo the steps.`;
  const namesOf = async (texts, env = HA) => compactRecord(await run(env, texts)).attachments_skills;

  it('masks a key in a name with both masks and cuts a long name', async () => {
    const key = ['gsk_', 'a1B2c3D4', 'e5F6g7H8', 'i9J0k1L2'].join('');
    const temporary = ['ASIA', 'QWER5TYU', 'IOP7ASDF'].join('');
    const worded = ['Zx9', 'qLm2', 'Pt7'].join(''); // only the mask of a series reads a value named in prose
    const names = await namesOf([used(`deploy ${key}`, `sync ${temporary}`, `login password is ${worded}`, 'n'.repeat(500)), loaded(`/x/skills/run-${key}`)]);
    expect(names).toHaveLength(5);
    expect(JSON.stringify(names)).not.toContain(key.slice(4));
    expect(JSON.stringify(names)).not.toContain(temporary.slice(4));
    expect(JSON.stringify(names)).not.toContain(worded);
    expect(names).toContain('n'.repeat(80));
    expect(names.some((name) => name.startsWith('deploy '))).toBe(true);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(80);
  });

  it('masks a name before it is cut, so a key that crosses the cut leaves no start of itself', async () => {
    const key = ['gsk_', 'a1B2c3D4', 'e5F6g7H8', 'i9J0k1L2'].join('');
    const names = await namesOf([used(`${'w '.repeat(35)}${key}`)]);
    expect(names).toHaveLength(1);
    expect(names[0]).not.toContain(key.slice(4, 8));
    expect(names[0].length).toBeLessThanOrEqual(80);
  });

  // The masks read a bounded start of a name. What is left of a secret that the end of that read cuts may be too short for them to know it.
  it('drops the word that the end of the bounded read cuts, from a name and from the directory of a skill', async () => {
    const key = ['gsk_', 'a1B2c3D4', 'e5F6g7H8', 'i9J0k1L2'].join('');
    const long = 'Q7w'.repeat(200).slice(0, 589); // one run that the mask shortens, so what follows it comes into the record
    for (const text of [used(`${long} ${key}`), loaded(`/x/skills/${long} ${key}`)]) expect(await namesOf([text])).toEqual(['***']);
  });

  it('keeps a word that ends where the bounded read ends, and reads one longer word up to the bound', async () => {
    const long = 'Q7w'.repeat(200).slice(0, 595);
    expect(await namesOf([used(`${long} tail more`)])).toEqual(['*** tail']); // 595 characters, a space and 'tail' make 600
    expect(await namesOf([used(`${long} tail`)])).toEqual(['*** tail']);
    // omc-lokalne: a single word longer than the read keeps its start, as upstream (jev-compaction-host-attachments.test.mjs, 'masks a key in a name
    // and cuts a long name': upstream reads the first 600 characters of a name, so its 5000-character name is recorded as 'n' x 80)
    expect(await namesOf([used('n'.repeat(601), 'demo')])).toEqual(['n'.repeat(80), 'demo']);
    expect(await namesOf([used('n'.repeat(600))])).toEqual(['n'.repeat(80)]);
  });

  it('leaves no half of a surrogate pair where a name is cut', async () => {
    const start = 'a'.repeat(79);
    expect(await namesOf([used(`${start}\u{1F600} end`)])).toEqual([`${start}\uFFFD`]);
    expect(await namesOf([used(`${start.slice(1)}\u{1F600} end`)])).toEqual([`${start.slice(1)}\u{1F600}`]);
  });

  it('leaves out a name or a skill directory that names a private path of the list or a secret path', async () => {
    const env = { ...HA, OMC_JEV_COMPACT_PRIVATE_PATHS: '/x/clients,vault-notes' };
    const texts = [
      used('demo', 'read vault-notes', 'open /home/u/.ssh/id_rsa'),
      loaded('/x/clients/acme/skills/billing'),
      loaded('C:\\x\\clients\\skills\\drive'),
      loaded('/x/Clients/skills/audit'),
      loaded('/x/skills/pdf'),
    ];
    expect(await namesOf(texts, env)).toEqual(['demo', 'pdf']);
    expect(await namesOf(texts)).toEqual(['demo', 'read vault-notes', 'billing', 'drive', 'audit', 'pdf']);
  });

  it('records the last part of a skill directory written with either slash, each name once, and at most 50 names', async () => {
    expect(await namesOf([loaded('C:\\Users\\someone\\.claude\\skills\\sheet\\'), loaded('/x/skills/slides//'), loaded('/y/skills/slides'), loaded('/')])).toEqual(['sheet', 'slides']);
    const many = Array.from({ length: 60 }, (_, k) => `skill-${k}`);
    expect(await namesOf([used(...many)])).toEqual(many.slice(0, 50));
    // A name that is left out takes no place among the 50.
    expect(await namesOf([used('open /home/u/.ssh/id_rsa', ...many)])).toEqual(many.slice(0, 50));
  });

  it('keeps a name of a used skill that holds a slash whole, on one line', async () => {
    expect(await namesOf([used('docs/pdf', 'two  \t words')])).toEqual(['docs/pdf', 'two words']);
  });

  it('reads a skill directory that is a long run of slashes in linear time', async () => {
    const t0 = performance.now();
    const names = await namesOf([loaded(`${'/'.repeat(100_000)}tail`)]);
    expect(performance.now() - t0).toBeLessThan(2500);
    expect(names).toEqual(['tail']);
  });

  // Every text of the API form is read for attachments, so an opener that no line closes may not cost the length of the text again.
  it.each([
    ['reminders', '<system-reminder>\n', 60_000],
    ['reminders of the advisor', '\n\n<system-reminder>\n# Advisor Tool\n', 30_000],
  ])('a block full of openers of %s without a closing line is read in linear time', async (_, opener, count) => {
    const junk = `Note.${opener.repeat(count)}`;
    const t0 = performance.now();
    const r = await run(HA, [junk]);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(compactRecord(r)).toMatchObject({ result: 'jev', advisor_blocks: 0, attachments_dropped: 1, attachments_kinds: { meta: 1 } });
  });
});

describe('HOST_ATTACHMENTS: the switch off is the module as it was (golden file) and OWNER_TAIL keeps the owner words of a rebuilt row', () => {
  for (const input of goldenInputs()) {
    it(`${input.name}: the same messages, record, requests and files as the golden file with the switch unset or not 1/true`, async () => {
      for (const value of [undefined, '', '0', 'off', 'active', 'on']) expect(await goldenRun(mod, input, value === undefined ? {} : { OMC_JEV_COMPACT_HOST_ATTACHMENTS: value }), `value ${JSON.stringify(value)}`).toEqual(GOLDEN[input.name]);
    });
  }
  it('the owner\'s row that the owner tail protects stays word for word when it is rebuilt too (its text opens the rebuilt row)', async () => {
    // The newest message of the user is rebuilt only for the advisor, when its turn holds nothing that would be lost.
    const messages = ending([ownerRow('Please finish it.'), assistantRow('FINAL ANSWER is here.')]);
    const at = messages.length - 2;
    const api = apiWith(messages, { 0: [INSTR], [at]: [ADVISOR] });
    const r = await compactOnce(mod, messages, { env: { ...HA, OMC_JEV_COMPACT_OWNER_TAIL: 'active' }, api });
    expect(compactRecord(r)).toMatchObject({ result: 'jev', owner_tail_applied: true, owner_tail: { violations: 0, from_idx: at }, rebuilt_user: 2 });
    expect(r.out.messages.find((m) => m.text?.startsWith('Please finish it.')).handle).toBeUndefined();
    expect(r.out.messages.some((m) => m.text?.includes('FINAL ANSWER is here.'))).toBe(true);
  });
});

describe('thinking in the API form with JEV_STAGES and HOST_ATTACHMENTS: the thinking comes off the predictions once, beside the attachments, the blocks and the floor of the blocks', () => {
  const RATE_SIG = 0.2575; // the rate of one character of thinking, a signature or redacted data
  const env = { ...HA, OMC_JEV_COMPACT_JEV_STAGES: 'active', ...CASCADE };
  const usage = (o) => ({ context: { tokens: 190000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });
  const paragraphs = Array.from({ length: 20 }, (_, k) => para(`word${k}`, 3000)).join('\n\n');
  const build = () => withRows([ownerRow(paragraphs), assistantRow('First answer.'), ownerRow('Second question'), assistantRow('Second answer.')], 30, { chars: 4000 });
  /** The API form with a block of thinking (its text and signature) on every assistant message: the characters it holds in all. */
  function withThinking(api) {
    let chars = 0;
    const out = api.map((a, k) => {
      if (a.role !== 'assistant') return a;
      const block = { type: 'thinking', thinking: 'T'.repeat(300 + k), signature: 'S'.repeat(700) };
      chars += block.thinking.length + block.signature.length;
      return { ...a, content: [block, ...a.content] };
    });
    return { api: out, chars };
  }
  const go = (api, event) => { const messages = build(); return compactOnce(mod, messages, { env, usage, api: api ?? apiWith(messages, { 0: [INSTR], 3: [SKILLS, INVOKED] }) }, event); };

  it('the record counts the characters of the thinking, and every prediction falls by the same amount (once) against the same session without thinking', async () => {
    const messages = build();
    const plain = apiWith(messages, { 0: [INSTR], 3: [SKILLS, INVOKED] });
    const { api, chars } = withThinking(plain);
    expect(chars).toBeGreaterThan(30000);
    const resultWithout = await go(plain);
    const resultWith = await go(api);
    const without = compactRecord(resultWithout);
    const withIt = compactRecord(resultWith);
    for (const record of [without, withIt]) {
      expect(record, JSON.stringify(record)).toMatchObject({ result: 'jev', kept_from: 0, blocks: { installed: true }, attachments_dropped: 3 });
      expect(record.floor_blocks_tokens).toBeGreaterThan(10000);
      expect(record.attachments_dropped_tokens).toBeGreaterThan(0);
    }
    expect(without).toMatchObject({ sig_chars_total: 0, sig_chars_mapped: 0 });
    expect(withIt).toMatchObject({ api_messages: true, sig_chars_total: chars, sig_chars_mapped: chars });
    const removed = RATE_SIG * chars;
    // The floor starts from the host's count (the same in both) less the trim, the blocks, the attachments and the thinking: each counted once, so the difference is the thinking alone.
    expect(Math.abs(without.floor_pred - withIt.floor_pred - removed)).toBeLessThanOrEqual(1);
    expect(without.floor_blocks_tokens).toBe(withIt.floor_blocks_tokens);
    expect(without.attachments_dropped_tokens).toBe(withIt.attachments_dropped_tokens);
    expect(Math.abs(without.tokens_after_pred - withIt.tokens_after_pred - removed)).toBeLessThanOrEqual(1);
    // The accounting of the record (the tokens before less what was installed and what the keep decisions took) is the other route to the same number.
    // A known difference of upstream's accounting (told to the track of the blocks stage): the prediction counts the header row of the traces (at the trace rate, per character), the
    // accounting of the record (tokens_after) does not, so the header is added to it here; once the two agree this becomes an exact comparison.
    const rates = (await cfgOf(env)).rates;
    const HEADER_TOKENS = rates.RATE_TRACE * mod.traceHeader(DIR).length;
    expect(Math.abs(withIt.tokens_after + HEADER_TOKENS - withIt.tokens_after_pred)).toBeLessThanOrEqual(2);
    expect(Math.abs(without.tokens_after + HEADER_TOKENS - without.tokens_after_pred)).toBeLessThanOrEqual(2);
    expect(without.tokens_before).toBe(withIt.tokens_before);
    // The absolute value by hand: the host's count (190000) less what the rows lose, which the lists tell (the API form without the thinking less the list of the messages that came out: a
    // block of thinking costs its overhead only, and the overhead stays in the module's prediction), less the characters of the thinking, plus the attachments the host announces again (counted
    // at the rate of a note in a list, where the record has them at the rate of an attachment).
    const lost = listTokens(plain, rates) - listTokens(apiOf(resultWithout.out.messages), rates);
    const announcedAgain = rates.RATE_NOTE * (INSTR.length + SKILLS.length);
    expect(listTokens(apiOf(resultWith.out.messages), rates)).toBe(listTokens(apiOf(resultWithout.out.messages), rates));
    const handWithout = 190000 - lost + announcedAgain;
    const handWith = handWithout - removed;
    for (const [record, hand] of [[without, handWithout], [withIt, handWith]]) {
      expect(Math.abs(record.tokens_after_pred - hand), `${record.tokens_after_pred} against ${Math.round(hand)}`).toBeLessThanOrEqual(60);
      expect(Math.abs(record.tokens_after + HEADER_TOKENS - record.tokens_after_pred)).toBeLessThan(1); // the header row (see above) is the one difference of the two routes
    }
  });
});

describe('OWNER_TAIL: the plans made outside the compaction (the pass that fills the verdicts, the estimate of the own threshold, the series)', () => {
  const BLK = [para('pi', 700, 'LV1'), para('tau', 700, 'LV3'), para('rho', 700)].join('\n\n');
  const base = { ...STAGES, ...CASCADE, OMC_JEV_COMPACT_AT_PERCENT: '50' };
  const turnEnd = (fake) => load(mod)['turn.complete'](fake.$, Object.freeze({}), async () => ({}));

  it('Jev is not asked about the blocks of a protected row (the pass before the own request), and the host is read as often as with the switch off', async () => {
    const go = async (extra) => {
      let reads = 0;
      const usage = (o) => { reads++; return { context: { tokens: 150000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } }; };
      const fake = fakeDollar({ env: { ...base, ...extra }, messages: withRows([ownerRow('Earlier question without blocks.')], 30, { chars: 4000, last: BLK }), usage });
      await turnEnd(fake);
      return { fake, reads };
    };
    const off = await go({});
    const on = await go({ OMC_JEV_COMPACT_OWNER_TAIL: 'active' });
    // The newest message of the owner holds three blocks: asked without the switch, protected with it.
    expect(off.fake.blockRequests().flatMap((c) => Object.keys(c.body.state.blocks))).toHaveLength(3);
    expect(off.fake.verdictFiles()).toHaveLength(3);
    expect(on.fake.blockRequests()).toHaveLength(0);
    expect(on.fake.verdictFiles()).toHaveLength(0);
    expect(on.fake.records().find((x) => x.event === 'verdicts_fill')).toMatchObject({ eligible: 0 });
    expect(on.fake.calls.compact).toBe(1);
    expect(on.reads).toBe(off.reads);
  });

  it('the estimate of the own threshold counts nothing from the blocks of a protected row: a session whose only large blocks stand in it is not asked to compact', async () => {
    const big = Array.from({ length: 16 }, (_, k) => para(`w${k}`, 3000)).join('\n\n');
    const usage = () => ({ context: { tokens: 75000, window: 100000 } });
    const go = async (extra) => {
      const fake = fakeDollar({ env: { ...base, OMC_JEV_COMPACT_OWN_THRESHOLD: '1', ...extra }, messages: withRows([], 30, { chars: 150, last: big }), usage });
      await turnEnd(fake);
      return fake;
    };
    expect((await go({})).calls.compact).toBe(1);
    expect((await go({ OMC_JEV_COMPACT_OWNER_TAIL: 'active' })).calls.compact).toBe(0);
  });

  it('a protected row is no place for a series: seriesContext fixes it and its traces give no item', async () => {
    const cfg = await cfgOf(ON);
    const traces = [1, 2, 3].map((n) => `[compacted] Read(file-${n}.txt) - result of ${1000 + n} chars removed`).join('\n');
    // A task, a text of the middle of a turn that holds a series (the first and the last assistant row of a turn are its direct reply), and a plain tail of ten rows.
    const rows = frozen([ownerRow('Task.'), assistantRow('First.'), assistantRow(`Findings.\n${traces}`), assistantRow('Last.'), ...Array.from({ length: 10 }, (_, k) => (k % 2 ? assistantRow(`tail ${k}`) : ownerRow(`tail ${k}`)))]);
    const series = (extra) => {
      const c = { ...cfg, ...extra };
      const ctx = mod.seriesContext(c, rows, apiOf(rows), rows.length);
      return { ctx, items: mod.seriesItems(c, rows, ctx, 'sess-1') };
    };
    const free = series({});
    expect(free.ctx.fixed.has(2)).toBe(false);
    expect(free.items).toHaveLength(1);
    const guarded = series({ ownerProtected: new Set([2]) });
    expect(guarded.ctx.fixed.has(2)).toBe(true);
    expect(guarded.items).toHaveLength(0);
  });
});
