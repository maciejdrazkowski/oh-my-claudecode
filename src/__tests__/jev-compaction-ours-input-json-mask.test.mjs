/* global setTimeout, clearTimeout */
/**
 * Regression test of the input of a tool call that has no named field (an MCP tool, an unknown tool): the input is read as JSON and masked as a whole, so a secret under a key
 * (`password`, `api_key`) is hidden although its key and its value are two strings of the input. Checked on what the module sends to Jev, on the trace it leaves in the
 * conversation and on the files it writes. Every value is invented and put together at run time. No network; files are a map in memory.
 */

import { describe, expect, it } from 'vitest';

import { register } from '../../hooks/jev-compaction.mjs';

const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_BLOCKS: 'active' };
const SESSION = 'sess-input-json-mask';

const join = (...parts) => parts.join('');
const PART = 'Zq8Tr4Lm2XpB9KwD7cVn3Hs5Jy6Gt1Rf0PaQeW';
// An invented body of an API key, as long as a real one (95 characters after the prefix).
const KEY_BODY = join(PART, PART, PART).slice(0, 95);
const KEY = join('sk-ant-api03-', KEY_BODY);

const clock = { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; } };
const user = (text) => ({ role: 'user', text, toolUses: [] });
const assistant = (text) => ({ role: 'assistant', text, toolUses: [] });
const frozen = (list) => list.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
const CALL = (tool, input) => ({ tool, input });

function apiOf(messages) {
  const api = [];
  for (const m of messages) {
    const content = m.role === 'assistant'
      ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
      : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])];
    if (m.role === 'user' && api[api.length - 1]?.role === 'user') api[api.length - 1].content.push(...content); else api.push({ role: m.role, content });
  }
  return api;
}

function fakeFs() {
  const store = new Map();
  const fs = {
    read: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(p); },
    exists: async (p) => store.has(p),
    stat: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { kind: 'file', size: store.get(p).length, mtimeMs: Date.now(), isLink: false }; },
    write: async (p, text) => { store.set(p, text); },
    list: async (p) => [...store.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length).split('/')[0]),
  };
  return { fs, files: () => [...store.values()] };
}

/**
 * A whole compaction; step `n` of `special` is the call given there, every other step is a Bash call. The double of Jev keeps every request body.
 * Only the calls of the last traced steps (31 to 38 here) keep a trace line in the text; the results of the older steps go whole without one, so the
 * special call sits at step 35, inside that range.
 */
async function compact(special) {
  const m = [user('Task: look at the notes and report.')];
  for (let i = 1; i <= 40; i++) {
    const { tool, input } = special[i] ?? CALL('Bash', { command: `cat notes-${i}.txt` });
    m.push({ role: 'assistant', text: `Step ${i} note ${`detail${i} `.repeat(100)}`, toolUses: [{ tool_use_id: `t${i}`, tool, input }] });
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} ${'x'.repeat(5000)}`, isError: false }] });
  }
  m.push(user('Good, now sum up the results.'), assistant('Summary: done.'));
  const messages = frozen(m);
  const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '60' };
  const fake = fakeFs();
  const bodies = [];
  const $ = {
    clock: { ...clock, sleep: async () => { throw new Error('the module must not use $.clock.sleep'); } },
    env: { get: async (name) => env[name] },
    settings: { read: async () => undefined },
    fs: fake.fs,
    http: {
      fetch: async (url, init) => {
        bodies.push(init.body);
        const body = JSON.parse(init.body);
        const answers = {};
        for (const q of Object.keys(body.questions)) {
          const item = body.state.items?.[q];
          answers[q] = { type: 'score', score: item ? 3 : body.state.blocks ? 3 : 0.6, confidence: 0.9 };
        }
        return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers }) };
      },
    },
    session: {
      id: async () => SESSION,
      usage: async (o) => ({ context: { tokens: 190000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } }),
      messages: async (o) => (o?.as === 'api' ? apiOf(messages) : messages),
      compact: async () => ({}),
    },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  const out = await handlers['session.compact']($, Object.freeze({ trigger: 'auto', messages }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
  return { bodies, files: fake.files(), text: (out?.messages ?? []).map((x) => x.text ?? '').join('\n') };
}

/** Everything the module sends to Jev, writes to its files and leaves in the conversation. */
const everything = (run) => [run.text, ...run.bodies, ...run.files].join('\n');

describe('the input of a tool call without a named field is masked as a whole', () => {
  it('a password in the input of an MCP call stays out of the trace, the requests to Jev and the files', async () => {
    const run = await compact({ 35: CALL('mcp__server__login', { password: 'hunter2' }) });
    // The trace of the call is there, so the check below reads a real trace and not an empty output.
    expect(everything(run)).toContain('mcp__server__login(');
    expect(everything(run)).not.toContain('hunter2');
  });

  it('a key of a nested input stays out of the trace, the requests to Jev and the files', async () => {
    const run = await compact({ 35: CALL('mcp__server__config', { config: { api_key: KEY } }) });
    expect(everything(run)).toContain('mcp__server__config(');
    expect(everything(run)).not.toContain(KEY_BODY);
  });

  it('an input without a secret keeps its text visible in the trace', async () => {
    const run = await compact({ 35: CALL('mcp__server__read', { path: 'src/a.ts' }) });
    expect(everything(run)).toContain('mcp__server__read({"path":"src/a.ts"})');
  });
});
