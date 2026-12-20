import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { afterSessionStart, archiveDays, recordCompactionState, registryBudgets, registryByWindowOn, registryPath, renderRegistry, restoreJevCheckpoint, sweepArchive } from '../../scripts/lib/jev-compaction-state.mjs';
import { createCompactCheckpoint } from '../hooks/pre-compact/index.ts';

const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'd3-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe('registry by window', () => {
  it('switch is exact 1', () => {
    expect(registryByWindowOn({ OMC_JEV_COMPACT_REGISTRY_BY_WINDOW: '1' })).toBe(true);
    expect(registryByWindowOn({ OMC_JEV_COMPACT_REGISTRY_BY_WINDOW: 'true' })).toBe(false);
    expect(registryByWindowOn({})).toBe(false);
  });
  it('budgets scale with the window and fall back for an unusable one', () => {
    expect(registryBudgets(400000)).toEqual({ chars: 1500, files: 20, git: 5, tasks: 15 });
    expect(registryBudgets(800000)).toEqual({ chars: 3000, files: 40, git: 10, tasks: 30 });
    expect(registryBudgets(undefined)).toEqual({ chars: 1500, files: 20, git: 5, tasks: 15 });
    expect(registryBudgets(5)).toEqual({ chars: 1500, files: 20, git: 5, tasks: 15 });
  });
  it('a bigger window lists more changed files', () => {
    const state = tmp();
    const env = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'k', OMC_JEV_LOG_DIR: state, OMC_JEV_COMPACT_REGISTRY_BY_WINDOW: '1' };
    for (let i = 0; i < 60; i++) recordCompactionState('post', { session_id: 's1', tool_name: 'Edit', tool_input: { file_path: `/r/f${i}.ts` } }, env);
    const small = renderRegistry('s1', undefined, env, undefined, registryBudgets(400000));
    const big = renderRegistry('s1', undefined, env, undefined, registryBudgets(1600000));
    expect((small.match(/f\d+\.ts/g) || []).length).toBe(20);
    expect((big.match(/f\d+\.ts/g) || []).length).toBeGreaterThan(20);
  });
});

describe('registry by window: task texts', () => {
  // Made-up values, put together here: the first is a key shape of the shared mask, the other two are known only to the mask of a series.
  const KEY = ['gsk_', 'a1B2c3D4', 'e5F6g7H8', 'i9J0k1L2'].join('');
  const PHRASE_VALUE = ['Xy7Qw9', 'Lm2Zp4'].join('');
  const SECRETS = [`rotate ${KEY}`, `the password is ${PHRASE_VALUE}`, 'read /home/u/.ssh/id_rsa first'];
  const HIDDEN = [KEY.slice(-16), PHRASE_VALUE, '.ssh/id_rsa'];
  const setup = (value) => ({ OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'k', OMC_JEV_LOG_DIR: tmp(), OMC_JEV_COMPACT_REGISTRY_BY_WINDOW: value });
  const post = (env, tool_name, tool_input, extra = {}) => recordCompactionState('post', { session_id: 's1', tool_name, tool_input, ...extra }, env);
  const eventsOf = (env) => readFileSync(registryPath('s1', undefined, env), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const textsOf = (events) => events.flatMap((e) => (e.t === 'tasks' ? e.v.map((x) => x.text) : [e.text]));
  const postAll = (env) => {
    // The values stand among the first 15 tasks, which are written without the switch too, and further on, where only the longer list reaches.
    const list = Array.from({ length: 40 }, (_, k) => ({ content: k % 20 >= 10 && k % 20 < 13 ? SECRETS[(k % 20) - 10] : `task ${k}`, activeForm: 'x', status: 'pending' }));
    post(env, 'TodoWrite', { todos: [{ activeForm: `Rotating ${KEY}`, status: 'in_progress' }] });
    post(env, 'mcp__x__update_plan', { items: [{ content: SECRETS[0], status: 'pending' }, { content: SECRETS[1], status: 'pending' }] });
    post(env, 'TaskCreate', { subject: SECRETS[1] }, { tool_response: { task: { id: '1' } } });
    post(env, 'TaskCreate', { description: SECRETS[2] }, { tool_response: { task: { id: '2' } } });
    post(env, 'TaskUpdate', { taskId: '1', status: 'in_progress', subject: `update ${KEY}` });
    post(env, 'TodoWrite', { todos: list });
  };

  it('masks the text of every task before it is written while the switch is on, so no longer list brings a secret to the file or the context', () => {
    const env = setup('1');
    postAll(env);
    const written = readFileSync(registryPath('s1', undefined, env), 'utf8');
    const spool = join(env.OMC_JEV_LOG_DIR, 'compaction-spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, 's1--1.json'), JSON.stringify({ ts: new Date().toISOString(), point: 'compaction', event: 'compact', session_id: 's1', agent_id: null, result: 'fallback', window: 1_000_000 }));
    const shown = afterSessionStart({ session_id: 's1', source: 'compact' }, {}, env).context;
    expect(shown.match(/\[pending\]/g)).toHaveLength(38);
    for (const value of HIDDEN) for (const text of [written, shown]) expect(text).not.toContain(value);
    const texts = textsOf(eventsOf(env));
    expect(texts).toHaveLength(1 + 2 + 3 + 40);
    expect(texts).toContain('task 0');
    expect(texts).toContain('[line omitted: secret path]');
    for (const start of ['rotate ', 'Rotating ', 'the password is ', 'update ']) expect(texts.some((t) => t.startsWith(start)), start).toBe(true);
  });

  it('reads a bounded start of a long task text for the masks and cuts it to 150 characters', () => {
    const env = setup('1');
    post(env, 'TaskCreate', { subject: `${' '.repeat(590)}head${' '.repeat(20)}tail` });
    post(env, 'TaskCreate', { subject: 'word '.repeat(100) });
    const [bounded, cut] = textsOf(eventsOf(env));
    expect(bounded).toBe('head');
    expect(cut).toHaveLength(150);
  });

  it('drops a word the end of the bounded start cuts, since what is left of a secret may be too short for the masks', () => {
    const env = setup('1');
    for (const spaces of [571, 575, 579]) post(env, 'TaskCreate', { subject: `${' '.repeat(spaces)}head ${KEY}` });
    post(env, 'TaskCreate', { subject: 'x'.repeat(700) }); // a word that starts inside the shown length stays, cut like any long text
    const texts = textsOf(eventsOf(env));
    expect(texts.slice(0, 3)).toEqual(['head', 'head', 'head']);
    expect(texts[3]).toBe(`${'x'.repeat(149)}…`);
  });

  it('keeps a last word that ends inside the bounded start or right at its end', () => {
    const env = setup('1');
    for (const subject of [`${' '.repeat(200)}last`, `${' '.repeat(596)}last next`]) post(env, 'TaskCreate', { subject });
    expect(textsOf(eventsOf(env))).toEqual(['last', 'last']);
  });

  it('writes the task texts as they stand without the switch', () => {
    for (const value of [undefined, '', 'off', 'true']) {
      const env = setup(value);
      postAll(env);
      post(env, 'TaskCreate', { subject: `${' '.repeat(590)}head${' '.repeat(20)}tail` });
      const events = eventsOf(env);
      expect(textsOf(events.slice(0, 5)), String(value)).toEqual([`Rotating ${KEY}`, SECRETS[0], SECRETS[1], SECRETS[1], SECRETS[2], `update ${KEY}`]);
      expect(events[5].v.map((x) => x.text).slice(10, 13), String(value)).toEqual(SECRETS);
      expect(events.at(-1).text).toBe('head tail');
    }
  });
});

describe('archive retention', () => {
  it('removes old session directories, keeps the current one and links', () => {
    const state = tmp();
    const root = join(state, 'compaction-archive');
    mkdirSync(join(root, 'old1'), { recursive: true });
    mkdirSync(join(root, 'cur'), { recursive: true });
    mkdirSync(join(root, 'young'), { recursive: true });
    writeFileSync(join(root, 'old1', 'a.txt'), 'x');
    writeFileSync(join(root, 'cur', 'a.txt'), 'x');
    writeFileSync(join(root, 'young', 'a.txt'), 'x');
    const old = new Date(Date.now() - 20 * 86400000);
    utimesSync(join(root, 'old1', 'a.txt'), old, old);
    utimesSync(join(root, 'old1'), old, old);
    utimesSync(join(root, 'cur', 'a.txt'), old, old);
    utimesSync(join(root, 'cur'), old, old);
    const env = { OMC_JEV_LOG_DIR: state };
    expect(archiveDays(env)).toBe(14);
    const out = sweepArchive('cur', Date.now(), env);
    expect(out.removed_dirs).toBe(1);
    expect(existsSync(join(root, 'old1'))).toBe(false);
    expect(existsSync(join(root, 'cur'))).toBe(true);
    expect(existsSync(join(root, 'young'))).toBe(true);
    expect(sweepArchive('cur', Date.now(), { ...env, OMC_JEV_ARCHIVE_DAYS: '0' })).toBeUndefined();
    expect(sweepArchive(undefined, Date.now(), env)).toBeUndefined();
  });
});

describe('Jev checkpoint restore', () => {
  it('moves the checkpoint into the checkpoints dir, restores it once, with the current work block', async () => {
    const state = tmp();
    const omcRoot = tmp();
    const sid = 'sess-1';
    const env = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'k', OMC_JEV_LOG_DIR: state, OMC_JEV_CHECKPOINT: 'active' };
    const created = new Date().toISOString();
    writeFileSync(join(state, `checkpoint-jev-${created.replace(/[:.]/g, '-')}.json`), JSON.stringify({
      created_at: created, session_id: sid, trigger: 'jev', active_modes: {}, todo_summary: { pending: 0, in_progress: 0, completed: 0 }, wisdom_exported: false,
      background_jobs: { active: [], recent: [], stats: null },
      current_work: { last_user_message: 'Fix the parser', last_tool_call: { tool: 'Edit', where: '/r/p.ts' }, recent_files: ['/r/p.ts'] },
    }));
    const text = restoreJevCheckpoint(sid, env, omcRoot);
    expect(text).toContain('Current work at compaction time');
    expect(text).toContain('Fix the parser');
    expect(restoreJevCheckpoint(sid, env, omcRoot)).toBeNull();
    expect(readdirSync(join(omcRoot, 'state', 'checkpoints')).length).toBe(1);
    expect(readdirSync(state).filter((n) => n.startsWith('checkpoint-jev-'))).toEqual([]);
  });
  it('afterSessionStart restores it after a Jev compaction only with the switch on', () => {
    const state = tmp();
    const omcRoot = tmp();
    const sid = 'sess-2';
    const spool = join(state, 'compaction-spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, `${sid}--1.json`), JSON.stringify({ ts: new Date().toISOString(), point: 'compaction', event: 'compact', session_id: sid, agent_id: null, result: 'jev', window: 400000 }));
    const created = new Date().toISOString();
    writeFileSync(join(state, 'checkpoint-jev-x.json'), JSON.stringify({ created_at: created, session_id: sid, trigger: 'jev', active_modes: {}, todo_summary: { pending: 0, in_progress: 0, completed: 0 }, wisdom_exported: false, current_work: { last_user_message: 'Go on' } }));
    const base = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'k', OMC_JEV_LOG_DIR: state };
    const off = afterSessionStart({ session_id: sid, source: 'compact' }, { logDir: state, omcRoot }, base);
    expect(off.context).toBeUndefined();
    writeFileSync(join(spool, `${sid}--2.json`), JSON.stringify({ ts: new Date().toISOString(), point: 'compaction', event: 'compact', session_id: sid, agent_id: null, result: 'jev', window: 400000 }));
    const on = afterSessionStart({ session_id: sid, source: 'compact' }, { logDir: state, omcRoot }, { ...base, OMC_JEV_CHECKPOINT: 'active' });
    expect(on.context).toContain('Go on');
  });
});

describe('pre-compact current work', () => {
  it('collects the current work from the transcript only when asked, masks secrets', async () => {
    const dir = tmp();
    const transcript = join(dir, 't.jsonl');
    const rows = [
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Edit parser, token=abcdef1234567890SECRET please' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/r/parser.ts' } }] } },
    ];
    writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const plain = await createCompactCheckpoint(dir, 'auto', 's1');
    expect(plain.current_work).toBeUndefined();
    const withWork = await createCompactCheckpoint(dir, 'auto', 's1', { transcriptPath: transcript, currentWorkActive: true });
    expect(withWork.current_work.last_tool_call.tool).toBe('Edit');
    expect(withWork.current_work.recent_files).toEqual(['/r/parser.ts']);
    expect(JSON.stringify(withWork.current_work)).not.toContain('abcdef1234567890SECRET');
  });
});
