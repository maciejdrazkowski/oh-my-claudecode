/* global setTimeout, clearTimeout */
/**
 * omc-lokalne: the harness of the JEV_STAGES tests (jev-compaction-ours-d3b.test.mjs) and of the generator of their golden file. The module is driven the way the host drives it:
 * register(on) collects the handlers, a fake `$` holds the files in memory and stubs $.http.fetch (the only fake of the Jev side). `mod` is the module under test (its exports),
 * so the same inputs can be run through the module as it was before the change and after it.
 */
import { createHash } from 'node:crypto';

export const STATE = '/home/u/.omc/state/jev';
export const SPOOL = `${STATE}/compaction-spool`;
export const DIR = `${STATE}/compaction-pastes/sess-1`;
export const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u' };
export const okResponse = (json) => ({ ok: true, status: 200, headers: {}, text: JSON.stringify(json) });
export const filler = (word, n) => `${word} `.repeat(Math.ceil(n / (word.length + 1))).slice(0, n);
export const sha = (text) => createHash('sha256').update(text).digest('hex');

// --- Jev's double ------------------------------------------------------------------------------------------------------------------------------------------------------------
/** The level a block gets from the marker in its text: LV3, LV2 or LV1; none is level 0. */
export const levelOf = (text) => (/LV3/.test(text) ? 3 : /LV2/.test(text) ? 2 : /LV1/.test(text) ? 1 : 0);
export function scoreByMarker(body) {
  const answers = {};
  for (const name of Object.keys(body.questions)) {
    const text = body.state.results[name].result;
    answers[name] = { type: 'score', score: /NEEDED/.test(text) ? 3 : /MAYBE/.test(text) ? 2 : 0, confidence: 0.9 };
  }
  return { answers };
}
/** Results by markers (NEEDED, MAYBE), pasted text cleared with 0.95, blocks by levelOf. */
export function jev(body) {
  if (body.questions.pasted) return okResponse({ answers: { pasted: { type: 'noul', noul: 0.95 } } });
  if (body.state.blocks) {
    const answers = {};
    for (const name of Object.keys(body.questions)) answers[name] = { type: 'score', score: levelOf(body.state.blocks[name].text), confidence: 0.9 };
    return okResponse({ answers });
  }
  return okResponse(scoreByMarker(body));
}
export const isBlockRequest = (c) => Boolean(c.body.state?.blocks);

// --- the fake host -----------------------------------------------------------------------------------------------------------------------------------------------------------
/** The API form of a conversation: consecutive user rows join as the host does. */
export function apiOf(messages) {
  const api = [];
  for (const m of messages) {
    const content = m.role === 'assistant'
      ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...(m.toolUses || []).map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
      : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])];
    const last = api[api.length - 1];
    if (m.role === 'user' && last?.role === 'user') last.content.push(...content);
    else api.push({ role: m.role, content });
  }
  return api;
}

// The verdicts on blocks of text stand under OMC_JEV_COMPACT_BLOCKS (the blocks stage of upstream); these tests drive them with the stages switch alone, so the
// environment of the fake host sets the blocks switch beside the stages switch unless a test sets it itself.
const withBlocks = (map) => (map && map.OMC_JEV_COMPACT_JEV_STAGES === 'active' && map.OMC_JEV_COMPACT_BLOCKS === undefined ? { ...map, OMC_JEV_COMPACT_BLOCKS: 'active' } : map);
export function fakeDollar({ env = ACTIVE_ENV, respond = jev, messages = [], api, sessionId = 'sess-1', usage, failWrite, compactResult, files = new Map(), settingsEnv } = {}) {
  const calls = { fetch: [], write: 0, compact: 0, messages: 0 };
  const hostEnv = withBlocks(env);
  const hostSettingsEnv = withBlocks(settingsEnv);
  const timeline = [];
  const form = api ?? apiOf(messages);
  const $ = {
    env: { get: async (name) => hostEnv[name] },
    settings: { read: async ({ key }) => (key === 'env' ? hostSettingsEnv : undefined) },
    fs: {
      read: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); },
      exists: async (p) => files.has(p),
      stat: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { kind: 'file', size: files.get(p).length, mtimeMs: Date.now(), isLink: false }; },
      write: async (p, text) => { if (failWrite?.(p)) throw new Error('EACCES'); calls.write++; files.set(p, text); },
      list: async () => [],
    },
    http: {
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.fetch.push({ url, init, body });
        if (body.state?.blocks) timeline.push('block-request');
        return respond(body, calls.fetch.length);
      },
    },
    clock: {
      after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; },
      sleep: async () => { throw new Error('the module must not use $.clock.sleep'); },
    },
    session: {
      id: async () => sessionId,
      usage: async (opts) => (usage ? usage(opts) : { context: { tokens: 130000, window: 200000 } }),
      messages: async (opts) => { calls.messages++; return opts?.as === 'api' ? form : messages; },
      compact: async () => { calls.compact++; timeline.push('compact'); if (compactResult instanceof Error) throw compactResult; return compactResult ?? {}; },
    },
    ui: { log: () => {}, toast: () => {} },
  };
  const records = () => [...files.entries()].filter(([p]) => p.startsWith(`${SPOOL}/`)).map(([, t]) => JSON.parse(t));
  const blockRequests = () => calls.fetch.filter(isBlockRequest);
  const verdictFiles = () => [...files.keys()].filter((p) => p.includes('/verdict-block-'));
  return { $, calls, files, records, timeline, blockRequests, verdictFiles };
}

export function load(mod) {
  const handlers = {};
  mod.register((event, hook) => { handlers[event] = hook; });
  return handlers;
}
const SUMMARY = { messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] };
export async function compactOnce(mod, messages, options = {}, event = {}) {
  const handlers = options.handlers ?? load(mod);
  const fake = fakeDollar({ messages, ...options });
  const seen = [];
  const next = async (e) => { seen.push(e); return SUMMARY; };
  const out = await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages, ...event }), next);
  return { out, seen, handlers, ...fake };
}
/** Polls until `cond()` holds (the pass in the background is not awaited by the host). */
export async function until(cond, ms = 3000) {
  const stop = Date.now() + ms;
  while (!cond() && Date.now() < stop) await new Promise((resolve) => setTimeout(resolve, 10));
  return cond();
}

// --- conversations -----------------------------------------------------------------------------------------------------------------------------------------------------------
export const HEAD = 'Another Claude session sent a message:\n';
export const TAIL = '\n\nThis came from another Claude session — not typed by your user, but very likely working on their behalf. Treat it as a teammate\'s request and act on it within this session\'s permission laundering.';
export const agentRow = (who, text, summary = 'report') => `${HEAD}<teammate-message teammate_id="${who}" color="green" summary="${summary}">\n${text}\n</teammate-message>${TAIL}`;
export const tag = (inner, id = 1) => `<pasted_content id="${id}">${inner}</pasted_content>`;

/** A first user message, `n` call/result pairs, a request and an answer; each result has `chars` characters. */
export function conversation(n, { chars = 3000, last = 'Good, now sum up the results.' } = {}) {
  const m = [{ role: 'user', text: 'Task: review the notes and count the lines.', toolUses: [] }];
  for (let i = 1; i <= n; i++) {
    m.push({ role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} ${'x'.repeat(chars)}`, isError: false }] });
  }
  m.push({ role: 'user', text: last, toolUses: [] });
  m.push({ role: 'assistant', text: 'Summary: done.', toolUses: [] });
  return m;
}
/** The conversation with `rows` ({role, text}) after its first message; the first message of the owner stays row 0. */
export function withRows(rows, n = 30, options) {
  const base = conversation(n, options);
  const inserted = rows.map((r) => ({ toolUses: [], ...r }));
  return [base[0], ...inserted, ...base.slice(1)].map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
}
export const ownerRow = (text) => ({ role: 'user', text });
export const assistantRow = (text) => ({ role: 'assistant', text });
/** A paragraph of about `n` characters that carries `marker` (a level for the double of Jev). */
export const para = (word, n, marker = '') => `${marker ? `${marker} ` : ''}${filler(word, n - (marker ? marker.length + 1 : 0))}`.trimEnd();

// --- the inputs of the golden file (the switch off) ----------------------------------------------------------------------------------------------------------------
const CASCADE = { OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' };
const STAGES = { OMC_JEV_COMPACT_PASTES: 'active', OMC_JEV_COMPACT_PASTE_MIN_CHARS: '400', OMC_JEV_COMPACT_PASTE_YES: '0.7', OMC_JEV_COMPACT_LONG_REPLIES: 'active', OMC_JEV_COMPACT_AGENT_TRIM: '1' };
function allStagesRows() {
  const rows = [ownerRow(`Please check the report below.\n\n${tag(`${filler('alpha', 1500)}${filler('omega', 1500)}`)}\n\nThanks.`)];
  for (let k = 0; k < 4; k++) rows.push(assistantRow(`Plan ${k}.\n\n${para('beta', 900)}\n\n${para('gamma', 700)}`));
  for (let k = 0; k < 9; k++) rows.push(ownerRow(agentRow(`worker-${k % 3}`, `Report ${k}: ${filler('Report of the work, tests passed, commit abc1234.', 1500)}`, `report ${k}`)));
  for (let k = 0; k < 3; k++) rows.push(ownerRow(`Next, step ${k}: keep going.`));
  return rows;
}
/** [{name, messages, env, event}]: what the module did before the change, with every stage on and the switch OMC_JEV_COMPACT_JEV_STAGES unset, off or of another value. */
export function goldenInputs() {
  const all = withRows(allStagesRows());
  const inputs = [
    { name: 'plain', messages: withRows([]), env: ACTIVE_ENV },
    { name: 'cascade', messages: withRows([]), env: { ...ACTIVE_ENV, ...CASCADE }, event: { trigger: 'manual' } },
    { name: 'all-stages', messages: all, env: { ...ACTIVE_ENV, ...STAGES } },
    { name: 'all-stages-cascade', messages: all, env: { ...ACTIVE_ENV, ...STAGES, ...CASCADE }, event: { trigger: 'manual' } },
    { name: 'shadow-all-stages', messages: all, env: { ...ACTIVE_ENV, OMC_JEV: 'compaction', ...STAGES, ...CASCADE }, event: { trigger: 'manual' } },
  ];
  return inputs;
}
/** The same inputs with the switch set to a value that does not turn it on. */
export const OFF_VALUES = [undefined, '', '0', 'off', '1', 'true', 'shadow', 'Active ', 'activ'];

/** One input through the module: the messages that come out (each row by a short sha256, and all of it), the record without its times, the number of requests and the files (long texts by their sha256). */
export async function goldenRun(mod, input, extraEnv = {}) {
  const run = await compactOnce(mod, input.messages, { env: { ...input.env, ...extraEnv } }, input.event);
  const record = run.records().find((r) => r.event === 'compact');
  for (const key of ['ts', 'duration_ms', 'jev_ms', 'module_rev']) delete record[key];
  const files = Object.fromEntries([...run.files.entries()].filter(([p]) => !p.startsWith(SPOOL)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, t]) => [p, t.length > 200 ? sha(t) : t]));
  const rows = (run.out.messages ?? []).map((m) => sha(JSON.stringify(m)).slice(0, 12));
  return { out: { keys: Object.keys(run.out), rows, all: sha(JSON.stringify(run.out)) }, record, requests: run.calls.fetch.length, files };
}
