/* global setTimeout, clearTimeout */
/**
 * Local tests of the shared mask on a series of traces (the series check of hooks/jev-compaction.mjs): neither the question to Jev nor the file of a series may hold what the shared
 * mask (scripts/lib/jev-mask.mjs) hides in the series as it stands, in the forms listed here; the whole body of every request is read. A path of the module's own files stays in
 * the file word for word only when its files can be read; the statistics name a tool the shared mask hides under a neutral name. Every value is invented and put together at run
 * time. No network; files are a map in memory.
 */

import { describe, expect, it } from 'vitest';

import { archiveSegment, mergeSeries, readConfig, register, seriesContext, seriesRuns } from '../../hooks/jev-compaction.mjs';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';

const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_BLOCKS: 'active' };
const PASTES = '/home/u/.omc/state/jev/compaction-pastes/';
const SESSION = 'sess-series-mask';

const join = (...parts) => parts.join('');
const BODY = join('Zq8Tr', '4Lm2Xp');
const BODY20_TAIL = join('Kd7cVn', '3Hs');
const trace = (command) => `[compacted] Bash(${command}) - result of 20 chars removed`;
const call = (n) => `[compacted] Read(file-${n}.txt) - result of ${1000 + n} chars removed`;
const inJson = (command) => `{"cmd":${JSON.stringify(command)}}`;

// [name, the command of the trace, the invented secret part of it]
const FORMS = [
  ['a quoted DB_PASSWORD inside a JSON string', inJson(`export DB_PASSWORD="${BODY}"`), BODY],
  ['a quoted DB_PASSWORD with a parenthesis inside a JSON string', inJson(`export DB_PASSWORD="ab(cd)${BODY}"`), BODY],
  ['a field name as the value of another field', `curl -H secret: x-api-key: ${BODY}`, BODY],
  ['a quoted value with a parenthesis inside a JSON string', inJson(`API_KEY="ab(cd)${BODY}"`), BODY],
  // Here the file replaces the whole line, so the question is where the value could show.
  ['a field name as the value of another field, in a line the file replaces whole', `echo secret key value ${join('Qw7e8', 'R9t0y')} && curl -H secret: x-api-key: ${BODY}`, BODY],
  // omc-lokalne: 20 characters behind the prefix: the shared mask (upstream threshold of gsk_ and xai- is 20 outside a series) hides them
  ['a gsk_ token', `curl ${join('gs', 'k_', BODY, BODY20_TAIL)}`, BODY],
  ['an xai- token', `curl ${join('xa', 'i-', BODY, BODY20_TAIL)}`, BODY],
  ['a temporary AWS key id', `aws configure set id ${join('AS', 'IA', 'QZ7RT4LM2XPB9KWD')}`, 'QZ7RT4LM2XPB9KWD'],
];
// omc-lokalne: 11 characters behind the prefix, as in 5.8.9. The series masks gsk_ and xai- from 8 characters; the shared mask (upstream threshold 20)
// does not, so these cases are checked for the question and the file only.
const SERIES_FORMS = [
  ['a short gsk_ token', `curl ${join('gs', 'k_', BODY)}`, BODY],
  ['a short xai- token',`curl ${join('xa', 'i-', BODY)}`, BODY],
];
const seriesOf = (command) => `${trace(command)}\n${call(1)}\n${call(2)}`;
const CONTROL = `${call(11)}\n${call(12)}\n${call(13)}`;
// A value both masks hide in the same way.
const BOTH = `${trace(`export API_TOKEN=${BODY}`)}\n${call(21)}`;

const HEX32 = join('7f3a9c1e5b2d4a60', '8e4c1f9b3d7a2c58');
const pasted = (directory) => `[compacted] Read(${PASTES}${directory}/${'0123456789abcdef'.repeat(2)}.txt) - result of 20 chars removed`;
const archived = (name) => `[compacted] Read(x) - result of 20 chars removed; full call and result: /home/u/.omc/state/jev/compaction-archive/s/${name}.txt`;
const named = (tool) => `[compacted] ${tool}(x) - result of 20 chars removed`;
// [name, the first line of the series, the invented secret part of it]: a secret as the name of a tool, or inside a path shaped like a file of the module.
const NAMES = [
  ['a KEY=value as a tool name', named(`API_KEY=${BODY}`), BODY],
  ['a prefixed token around 32 hex digits as a tool name', named(join('s', 'k-', HEX32)), HEX32],
  ['an underscore prefix around 32 hex digits as a tool name', named(join('gh', 'p_', HEX32)), HEX32],
  ['40 hex digits as a tool name', named(`${HEX32}a91f04bd`), HEX32],
  ['a prefixed token as the tool part of an MCP name', named(`mcp__server__${join('s', 'k-', HEX32)}`), HEX32],
  ['a long mixed string with two underscores as a tool name', named(join(BODY, 'Kd7c', '__', BODY, 'Vn3Hs5Jy6')), join(BODY, 'Vn3Hs5Jy6')],
  ['a token as the session directory of a paste path', pasted(join('gh', 'p_', BODY)), BODY],
  ['a prefixed token around 32 hex digits as the session directory of a paste path', pasted(join('s', 'k-', HEX32)), HEX32],
  ['40 hex digits as the session directory of a paste path', pasted(`${HEX32}a91f04bd`), HEX32],
  ['a gsk_ token of 20 characters as the name of an archive file', archived(join('gs', 'k_', BODY, BODY20_TAIL)), BODY], // omc-lokalne: 20 characters, as the shared mask takes them
  ['a prefixed token around 32 hex digits as the name of an archive file', archived(join('s', 'k-', HEX32)), HEX32],
];

// Host ids and names of their shape: each is hidden by the shared mask on its line, none is a file or a tool of the module.
const UUID = join('7f3a9c1e-5b2d-4a60-', '8e4c-1f9b3d7a2c58');
const ALNUM = join('01Zq8Tr4Lm2XpB9KwD7c', 'Vn3Hs5Jy6Gt1Rf0PaQeW');
const LONG_TOOLU = join('toolu_', ALNUM);
const VRTX = join('toolu_vrtx_', ALNUM.slice(0, 24));
NAMES.push(
  ['32 hex digits as the session directory of a paste path', pasted(HEX32), HEX32],
  ['a UUID as the session directory of a paste path', pasted(UUID), UUID],
  ['a long toolu id as the session directory of a paste path', pasted(VRTX), VRTX],
  ['a toolu id longer than a host id as the session directory of a paste path', pasted(LONG_TOOLU), LONG_TOOLU],
  ['a toolu id longer than a host id as the name of an archive file', archived(LONG_TOOLU), LONG_TOOLU],
  ['32 hex digits as a tool name', named(HEX32), HEX32],
  ['a UUID as a tool name', named(UUID), UUID],
  ['a long toolu id as a tool name', named(VRTX), VRTX],
  ['a toolu id longer than a host id as a tool name', named(LONG_TOOLU), LONG_TOOLU],
  ['32 hex digits as the tool part of an MCP name', named(`mcp__srv__${HEX32}`), HEX32],
  ['32 hex digits as the server part of an MCP name', named(`mcp__${HEX32}__read`), HEX32],
  ['a UUID as the tool part of an MCP name', named(`mcp__srv__${UUID}`), UUID],
  ['a prefixed token cut by two underscores in an MCP name', named(join('mcp__srv__s', 'k-proj-Zq8Tr4', '__', ALNUM.slice(8, 38))), ALNUM.slice(8, 38)],
  ['a long toolu id as a part of an MCP name', named(`mcp__srv__${LONG_TOOLU}`), LONG_TOOLU],
  ['32 hex digits behind a toolu id in an MCP name', named(`mcp__toolu_${ALNUM.slice(0, 32)}__${HEX32}`), HEX32],
  ['a long mixed string cut by two underscores inside an MCP name', named(join('mcp__server__Zq8Tr4Lm2XpB9KwD', '__7cVn3Hs5Jy6Gt1Rf0Pa')), join('7cVn3Hs5Jy6Gt1', 'Rf0Pa')],
);

// omc-lokalne: the same short gsk_ token as the name of an archive file: the series masks it, the shared mask does not (see NAMES).
const SERIES_NAMES = [
  ['a short gsk_ token as the name of an archive file', archived(join('gs', 'k_', BODY)), BODY],
];

// Paths of files the module writes. [name, the path in the trace, the files it names]
const ARCHIVE = '/home/u/.omc/state/jev/compaction-archive/';
const LONG_ID = `toolu_bdrk_${ALNUM}.extra.part`;
const SHORT_DIR = archiveSegment('sess.probe.with.dots');
const one = (path) => [path, [path]];
const OWN = [
  ['a notification in the archive of a session named by a UUID', ...one(`${ARCHIVE}${UUID}/notification-0123456789abcdef.txt`)],
  ['a long id shortened by the archive', ...one(`${ARCHIVE}${UUID}/${archiveSegment(LONG_ID)}.txt`)],
  ['a toolu id in a session directory shortened by the archive', ...one(`${ARCHIVE}${SHORT_DIR}/toolu_01Zq8Tr4Lm2XpB9KwD7cVn3H.txt`)],
  ['a shortened id in a shortened session directory', ...one(`${ARCHIVE}${SHORT_DIR}/${archiveSegment(LONG_ID)}.txt`)],
  ['a paste file of a session named by a UUID', ...one(`${PASTES}${UUID}/${HEX32}.txt`)],
  ['the list of a merged line', `${ARCHIVE}${UUID}/ (toolu_01Zq8Tr4Lm2XpB9KwD7cVn3H.txt, ${HEX32}.txt)`, [`${ARCHIVE}${UUID}/toolu_01Zq8Tr4Lm2XpB9KwD7cVn3H.txt`, `${ARCHIVE}${UUID}/${HEX32}.txt`]],
  ['a block file named by its letter', `b/${HEX32}.txt`, [`${PASTES}${SESSION}/${HEX32}.txt`]],
];
const ownLine = (path) => `[compacted] Read(x) - result of 20 chars removed; full call and result: ${path}`;
const SEEDED = 'seeded';
const seriesWith = (line) => `${line}\n${call(1)}\n${call(2)}`;

const clock = { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; } };

function fakeFs(seed = [], broken = []) {
  const store = new Map(seed.map((p) => [p, SEEDED]));
  const fs = {
    read: async (p) => { if (broken.includes(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(p); },
    exists: async (p) => store.has(p),
    stat: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { kind: 'file', size: store.get(p).length, mtimeMs: Date.now(), isLink: false }; },
    write: async (p, text) => { store.set(p, text); },
    list: async (p) => [...store.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length).split('/')[0]),
  };
  return { store, fs, files: () => [...store.entries()].filter(([p, text]) => p.startsWith(PASTES) && text !== SEEDED).map(([, text]) => text) };
}

const user = (text) => ({ role: 'user', text, toolUses: [] });
const assistant = (text) => ({ role: 'assistant', text, toolUses: [] });
const frozen = (list) => list.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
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

/** Merges every series of the texts (one assistant row each) and returns the files, the new rows and the counts. */
async function merge(texts, seed = [], broken = []) {
  const cfg = await readConfig({ env: { get: async (name) => ACTIVE_ENV[name] }, settings: { read: async () => undefined }, clock });
  const messages = [user('Task: look at the notes and report.')];
  texts.forEach((t, i) => messages.push(user(`please go on with step ${i}`), assistant(`Looking at step ${i}.`), assistant(t), assistant(`Step ${i} is done.`)));
  for (let k = 0; k < 10; k++) messages.push(k % 2 ? assistant(`tail ${k}`) : user(`tail ${k}`));
  const rows = frozen(messages);
  const fake = fakeFs(seed, broken);
  const record = {};
  const keys = new Set(texts.flatMap((t) => seriesRuns(t).map((r) => r.text)));
  const edited = await mergeSeries({ clock, fs: fake.fs }, cfg, record, rows, seriesContext(cfg, rows, apiOf(rows), rows.length), keys, SESSION, Date.now() + 3_600_000);
  return { record, edited, files: fake.files() };
}

/** A whole compaction with the token cascade; the double of Jev rates every series lowest and keeps every request body. */
async function compact(extra) {
  const m = [user('Task: look at the notes and report.')];
  for (let i = 1; i <= 40; i++) {
    m.push({ role: 'assistant', text: `Step ${i} note ${`detail${i} `.repeat(100)}${extra[i] ? `\n\n${extra[i]}` : ''}`, toolUses: [{ tool_use_id: `t${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} ${'x'.repeat(5000)}`, isError: false }] });
  }
  m.push(user('Good, now sum up the results.'), assistant('Summary: done.'));
  const messages = frozen(m);
  const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '60' };
  const fake = fakeFs();
  const bodies = [];
  const asked = [];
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
          if (item?.kind === 'trace_series') asked.push(item.text);
          answers[q] = { type: 'score', score: item ? (item.kind === 'trace_series' ? 0 : 3) : body.state.blocks ? 3 : 0.6, confidence: 0.9 };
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
  return { asked, bodies, files: fake.files(), text: (out?.messages ?? []).map((x) => x.text ?? '').join('\n') };
}

describe('the shared mask on a series of traces', () => {
  it.each(FORMS)('the shared mask hides the secret part in the series as it stands: %s', (_, command, secret) => {
    expect(seriesOf(command)).toContain(secret);
    expect(maskSecrets(seriesOf(command))).not.toContain(secret);
  });

  it.each([...FORMS, ...SERIES_FORMS])('the file of a series holds no secret part and the series beside it merges: %s', async (_, command, secret) => {
    const held = seriesOf(command);
    const { edited, files, record } = await merge([held, CONTROL]);
    expect(files.join('')).not.toContain(secret);
    expect(files).toContain(`${CONTROL}\n`);
    expect([...edited.values()].join('')).toContain('[compacted] traces merged: 3 calls');
    expect(record.series).toMatchObject({ unchecked: 0, timed_out: 0 });
    expect(record.series.series + record.series.secret).toBe(2);
  });

  it.each([...FORMS, ...SERIES_FORMS])('the question to Jev holds no secret part and the series beside it is asked about and merged: %s', async (_, command, secret) => {
    const run = await compact({ 3: seriesOf(command), 5: CONTROL });
    expect(run.asked.some((text) => text.includes('file-11.txt'))).toBe(true);
    expect(run.bodies.join('\n')).not.toContain(secret);
    expect(run.files).toContain(`${CONTROL}\n`);
    expect(run.files.join('')).not.toContain(secret);
    expect(run.text).not.toContain(call(11));
  });

  it.each(NAMES)('the shared mask hides the secret part of a name or a path as it stands: %s', (_, line, secret) => {
    expect(seriesWith(line)).toContain(secret);
    expect(maskSecrets(seriesWith(line))).not.toContain(secret);
  });

  it.each([...NAMES, ...SERIES_NAMES])('no request and no file holds the secret part of a name or a path: %s', async (_, line, secret) => {
    const run = await compact({ 3: seriesWith(line), 5: CONTROL });
    expect(run.bodies.join('\n')).toContain('file-11.txt');
    expect(run.bodies.join('\n')).not.toContain(secret);
    expect(run.files).toContain(`${CONTROL}\n`);
    expect(run.files.join('')).not.toContain(secret);
  });

  it('a tool name the shared mask hides is counted under a neutral name in the statistics, other names stay', async () => {
    const names = ['Read', HEX32, `mcp__${UUID}__list`, 'mcp__claude_ai_Google_Calendar__list_events', 'a'.repeat(201)];
    const run = await compact({ 3: names.map(named).join('\n') });
    const stats = run.bodies.flatMap((body) => Object.values(JSON.parse(body).state.items ?? {})).filter((item) => item.kind === 'trace_series').map((item) => item.series.tools);
    expect(stats).toEqual([{ Read: 1, masked_tool: 3, 'mcp__claude_ai_Google_Calendar__list_events': 1 }]);
  });

  it.each(OWN)('the file of a series keeps an own path word for word when its files are there: %s', async (_, path, there) => {
    const { files, record } = await merge([seriesWith(ownLine(path))], there);
    expect(record.series).toMatchObject({ series: 1, secret: 0, written: 1 });
    expect(files).toEqual([expect.stringContaining(`${ownLine(path)}\n`)]);
  });

  it.each(OWN)('without its files a path of that shape is masked like the text around it: %s', async (_, path) => {
    expect(maskSecrets(ownLine(path))).not.toBe(ownLine(path));
    const { files, record } = await merge([seriesWith(ownLine(path))]);
    expect(record.series).toMatchObject({ series: 1, secret: 0, written: 1 });
    expect(files).toHaveLength(1);
    expect(files[0]).not.toContain(path);
    expect(files[0]).toContain(call(2));
  });

  it.each(OWN)('a path whose file cannot be read is masked: %s', async (_, path, there) => {
    const { files } = await merge([seriesWith(ownLine(path))], there, there.slice(-1));
    expect(files).toHaveLength(1);
    expect(files[0]).not.toContain(path);
  });

  it('the list of a merged line stays only when every file of it is there', async () => {
    const [, path, there] = OWN.find(([name]) => name === 'the list of a merged line');
    for (const some of [there.slice(0, 1), there.slice(1)]) {
      const { files } = await merge([seriesWith(ownLine(path))], some);
      expect(files).toHaveLength(1);
      expect(files[0]).not.toContain(HEX32);
    }
  });

  it('a series whose secret both masks hide in the same way still merges, masked', async () => {
    const { files, record } = await merge([BOTH]);
    expect(record.series).toMatchObject({ series: 1, secret: 0, written: 1 });
    expect(files).toHaveLength(1);
    expect(files[0]).toContain('API_TOKEN=***');
    expect(files[0]).not.toContain(BODY);
  });

});
