/* global setTimeout, clearTimeout */
/**
 * The three mask gaps found on 2026-11-28 with invented keys on the live layer:
 * (a) a key name on one line and its value on the next line reaches the request bodies of the compaction point
 *     and the file the module writes;
 * (b) maskListText leaves key strings that follow an underscore visible;
 * (c) gsk_/xai- keys that follow an underscore with 12 further characters stay readable in the shared mask
 *     (maskSecrets) and in the copies: the shell check journal and the task list mask.
 * Every value here is invented and composed from parts, so the file holds no string that looks like a key.
 */
import { describe, expect, it } from 'vitest';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { archiveMaskedLong, cleanForJevLong, maskResidualLines } from '../../scripts/lib/jev-series-mask.mjs';
import { maskListText } from '../../scripts/lib/jev-task-list.mjs';
import { maskJevState } from '../../scripts/lib/jev-state-mask.mjs';
import { maskSecrets as shellMaskSecrets } from '../../scripts/lib/shell-checks.mjs';

const j = (...parts) => parts.join('');
// Invented values (none of them is a real key):
const PW = j('hunt', 'er2zz9Q');
const GSK12 = j('Zy9Xw8Vu7', 'Ts6');
const XAI12 = j('Ab1Cd2Ef3', 'Gh4');
const AKIA16 = j('QWERTYUI', 'OP123456');
const ASIA16 = j('ZXCVBNM', 'ASD987654');
const GSK20 = j('Zy9Xw8Vu7Ts6', 'Rq5Po4Nm3Lk2Ji1Hg0Fe');
const XAI20 = j('Ab1Cd2Ef3Gh4', 'Ij5Kl6Mn7Op8Qr9St0Uv');

// --- effect harness: the compaction point with a fake $ (in-memory files, a fetch that collects bodies) ---
// The module as a namespace: the base of the range exports no sentInputJson, and the tests that need it are red there while the others run.
import * as compaction from '../../hooks/jev-compaction.mjs';
const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_BLOCKS: 'active' };
const SESSION = 'sess-mask-gaps';
const clock = { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; } };
function fakeFs() {
  const store = new Map();
  return {
    store,
    fs: {
      read: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(p); },
      exists: async (p) => store.has(p),
      stat: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { kind: 'file', size: store.get(p).length, mtimeMs: Date.now(), isLink: false }; },
      write: async (p, text) => { store.set(p, String(text)); },
      list: async (p) => [...store.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length).split('/')[0]),
    },
    files: () => [...store.values()],
  };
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
// extra: the text that step i of the assistant holds; call20: [tool, input, result] of the call of step 20 (else a Bash call that reads a file).
// opts: first and last (the words of the owner), calls ({ step: [tool, input, result] } of another step), env (more variables), answer (`drop`: every question is
// answered with 0, so that the calls are cut to trace lines).
async function runCompact(extra, call20, { first, last, calls = {}, env: more = {}, answer } = {}) {
  const m = [user(first ?? 'Task: look at the notes and report.')];
  for (let i = 1; i <= 40; i++) {
    const call = i === 20 && call20 ? call20 : calls[i];
    m.push({ role: 'assistant', text: `Step ${i} note ${`detail${i} `.repeat(100)}${extra[i] ? `\n\n${extra[i]}` : ''}`, toolUses: [{ tool_use_id: `t${i}`, tool: call?.[0] ?? 'Bash', input: call?.[1] ?? { command: `cat notes-${i}.txt` } }] });
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: call?.[2] ?? `RESULT-${i} ${'x'.repeat(5000)}`, isError: false }] });
  }
  m.push(user(last ?? 'Good, now sum up the results.'), assistant('Summary: done.'));
  const messages = frozen(m);
  const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '60', ...more };
  const fake = fakeFs();
  const bodies = [];
  const $ = {
    clock: { ...clock, sleep: async () => { throw new Error('no sleep'); } },
    env: { get: async (n) => env[n] },
    settings: { read: async () => undefined },
    fs: fake.fs,
    http: {
      fetch: async (url, init) => {
        bodies.push(init.body);
        const body = JSON.parse(init.body);
        const answers = {};
        for (const q of Object.keys(body.questions)) {
          const item = body.state.items?.[q];
          answers[q] = { type: 'score', score: answer === 'drop' ? 0 : item ? (item.kind === 'trace_series' ? 0 : 3) : body.state.blocks ? 3 : 0.6, confidence: 0.9 };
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
  compaction.register((event, hook) => { handlers[event] = hook; });
  const rebuilt = await handlers['session.compact']($, Object.freeze({ trigger: 'auto', messages }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
  return { bodies, files: fake.files(), rebuilt: JSON.stringify(rebuilt) };
}

describe('gap (a): a value split over two lines', () => {
  const call = (n) => `[compacted] Read(file-${n}.txt) - result of ${1000 + n} chars removed`;
  // [name, the text a trace series or command holds, the value that must not leave]
  const forms = {
    probe: () => `[compacted] Bash(echo API_TOKEN:) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n${call(2)}`,
    direct: () => `export API_TOKEN:\n${PW}`,
    indented: () => `export API_TOKEN:\n  ${PW}`,
    quoted: () => `export API_TOKEN: ${'\n'}  "${PW}"`,
    emptyline: () => `export API_TOKEN:\n\n${PW}`,
    crlf: () => `export API_TOKEN:\r\n${PW}\r\n`,
    eq: () => `export API_TOKEN=\n${PW}`,
    // The review: the name in a spelling other than upper case, which the same-line rules read too (lower2 was hidden on the base too).
    lower3: () => `[compacted] Bash(echo api_token:) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n${call(2)}`,
    lower2: () => `[compacted] Bash(echo api_key: | cat) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed`,
    mixed3: () => `[compacted] Bash(echo Api_Token:) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n${call(2)}`,
    dotted3: () => `[compacted] Bash(echo api.token:) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n${call(2)}`,
    localUpper3: () => `[compacted] Bash(echo HASŁO:) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n${call(2)}`,
    localLower3: () => `[compacted] Bash(echo hasło:) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n${call(2)}`,
    // The review: an ordinary word with a digit before the value on the line after the name.
    distract3: () => `[compacted] Bash(cd dir2 && echo API_TOKEN:) - result of 20 chars removed\n[compacted] Bash(cd dir2 && echo ${PW}) - result of 21 chars removed\n${call(2)}`,
    lowerDistract3: () => `[compacted] Bash(cd dir2 && echo api_token:) - result of 20 chars removed\n[compacted] Bash(cd dir2 && echo ${PW}) - result of 21 chars removed\n${call(2)}`,
  };
  for (const [name, build] of Object.entries(forms)) {
    it(`value stays out of the request bodies and files (${name})`, async () => {
      const { bodies, files } = await runCompact({ 3: build() });
      const sent = bodies.join('\n');
      expect(sent.includes(PW)).toBe(false);
      expect(sent.includes(JSON.stringify(PW).slice(1, -1)).valueOf()).toBe(false);
      expect(files.join('\n').includes(PW)).toBe(false);
    }, 20000);
  }
});

describe('gap (b)+(c): key shapes after an underscore', () => {
  // The four shapes of the layer: a provider key behind `_` (`env_<key>`), where `\b` sees no start.
  const fake = {
    xai: `env_xai-${XAI12}Zq7Wm2Nv`,
    gsk: `env_gsk_${GSK12}Lp4Hs9Df`,
    akia: `env_AKIA${AKIA16}`,
    asia: `env_ASIA${ASIA16}`,
  };
  const tails = { xai: 'Ab1Cd2Ef3Gh4', gsk: 'Zy9Xw8Vu7Ts6', akia: 'QWERTYUIOP12', asia: 'ZXCVBNMASD98' };
  const masks = { shared: maskSecrets, series: (t) => cleanForJevLong(t), file: (t) => maskResidualLines(archiveMaskedLong(t) ?? ''), list: maskListText, shell: shellMaskSecrets };
  it('maskListText hides all four shapes (0 of 4 visible)', () => {
    let visible = 0;
    for (const [k, v] of Object.entries(fake)) {
      if (maskListText(`token ${v} end`).includes(tails[k])) visible += 1;
    }
    expect(visible).toBe(0);
  });
  it('the shared mask, the series and file masks and the shell copy hide all four (stay hidden)', () => {
    const deep = ['shared', 'series', 'file', 'shell'];
    for (const fnName of deep) {
      const f = masks[fnName];
      for (const [k, v] of Object.entries(fake)) {
        expect(`${fnName}/${k}: ${f(`token ${v} end`)}`).not.toContain(tails[k]);
      }
    }
  });
  // omc-lokalne: a gsk_ key of 12 characters behind `_` stays readable here: the upstream threshold of gsk_ is 20 (the split-values test pins 19 kept)
  it('12-character xai- keys behind an underscore: hidden in the shared mask, the shell copy and the task list', () => {
    const envXai = `env_xai-${XAI12}`;
    for (const f of [maskSecrets, shellMaskSecrets, maskListText]) {
      expect(f(`token ${envXai} end`)).not.toContain(XAI12);
    }
  });
  it('20-character keys behind an underscore stay hidden in every mask that hides them today (stay green)', () => {
    const envGsk = `env_gsk_${GSK20}`;
    const envXai = `env_xai-${XAI20}`;
    const ex2 = `env_ASIA${ASIA16}`;
    for (const f of [maskSecrets, shellMaskSecrets, masks.series, masks.file]) {
      expect(f(`token ${envGsk} end`)).not.toContain('Zy9Xw8Vu7Ts6');
      expect(f(`token ${envXai} end`)).not.toContain('Ab1Cd2Ef3Gh4');
      expect(f(`token ${ex2} end`)).not.toContain('ZXCVBNMASD98');
    }
  });
});

describe('plain names stay readable (M7 plain cases)', () => {
  // Pairs (name, mask) that were unchanged on the base stay unchanged; a pair that changes is listed with its reason.
  // plain1 and plain3 are already changed by series/file on the base (pinned there); MY_gsk_abcdefghijklmnop
  // is a key shape behind an underscore: hiding it is the rule of gap (c), not a false positive.
  const plains = [
    'build_gsk_config_compatible.py',
    'my_xai-integration-tests/run.sh',
    'kakiaqxifvigblpfw_old',
    'src/lib/gsk_helpers/index.ts',
    'THE_ASIA_PACIFIC_REGION_CODES',
  ];
  const masks = { shared: maskSecrets, series: (t) => cleanForJevLong(t), file: (t) => maskResidualLines(archiveMaskedLong(t) !== undefined ? archiveMaskedLong(t) : ''), list: maskListText, shell: shellMaskSecrets };
  // What each mask left unchanged on the base (measured, see the Summary): series/file already changed plain1 and
  // plain3 there before, which the acceptance allows as long as they stay as they were.
  const unchanged = {
    shared: plains,
    series: [plains[2], plains[3], plains[4]],
    file: [plains[2], plains[3], plains[4]],
    list: plains,
    shell: plains,
  };
  for (const [fnName, f] of Object.entries(masks)) {
    it(`${fnName} leaves the names it left unchanged on the base unchanged`, () => {
      for (const t of unchanged[fnName]) expect(f(t)).toBe(t);
    });
  }
  it('a key-like name behind an underscore (MY_xai- + 16 letters) is hidden by gap (c), not a false positive', () => {
    const t = 'MY_xai-abcdefghijklmnop';
    expect(maskSecrets(t)).not.toBe(t);
    expect(maskListText(t)).not.toBe(t);
    expect(shellMaskSecrets(t)).not.toBe(t);
    expect(cleanForJevLong(t)).not.toBe(t);
  });
});

describe('review 3.1: a name in lower case, in mixed case, with a dot or in a local language', () => {
  // The spellings of the keyword that the same-line rules read, in every copy of the split rule.
  const spellings = ['API_TOKEN', 'api_token', 'Api_Token', 'api.token', 'clientsecret', 'secret_key', 'HASŁO', 'hasło', 'Hasło', 'haslo', 'klucz', 'SEKRET'];
  // The shape of the report: a trace line whose name ends in its separator and goes on with text that is no value, the value alone on the next line.
  // (A bare `name:\nvalue` is hidden by the same-line rules on the base already, so it proves nothing here.)
  const trace = (name, sep) => `[compacted] Bash(echo ${name}${sep}) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n[compacted] Read(file-2.txt) - result of 1002 chars removed`;
  // The five masks that read a copy of the rule.
  const copies = {
    shared: maskSecrets,
    shell: shellMaskSecrets,
    'series question': (t) => cleanForJevLong(t),
    'series file': (t) => maskResidualLines(archiveMaskedLong(t) ?? ''),
    state: (t) => maskJevState({ note: t }).note,
  };
  for (const [copy, mask] of Object.entries(copies)) {
    it(`${copy}: the value under every spelling of the name stays hidden`, () => {
      const visible = [];
      for (const name of spellings) for (const sep of [':', '=']) if (mask(trace(name, sep)).includes(PW)) visible.push(`${name}${sep}`);
      expect(visible).toEqual([]);
    });
  }
  it('the names of the other languages of the shared mask: the shared mask, the shell copy and the state mask', () => {
    for (const mask of [maskSecrets, shellMaskSecrets, copies.state]) {
      for (const name of ['passwort', 'Kennwort', 'CONTRASEÑA', 'contrasena', 'moje_hasło']) expect(mask(trace(name, '=')).includes(PW), name).toBe(false);
    }
  });
  it('an ordinary lowercase name and the text around a name stay readable', () => {
    // No secret keyword in the name, or a local name that is not the last word of it: the next line is not read.
    const readable = ['api_version:\n  value1234x', 'hostname:\n  db1.example.com', 'sekretarka:\n  Jan123 Kowalski', 'kluczowe:\n  zmiana1 i zmiana2', 'hasłownik:\n  slowo123'];
    for (const [copy, mask] of Object.entries(copies)) for (const text of readable) expect({ copy, out: mask(text) }).toEqual({ copy, out: text });
    // The name and what stands before it stay; only the value goes.
    for (const mask of [maskSecrets, shellMaskSecrets]) expect(mask('export api_token:\n  abc12345')).toBe('export api_token:\n  ***');
  });
});

describe('review 3.3: an ordinary word with a digit before the value on the line after the name', () => {
  const texts = {
    upper: `export API_TOKEN:\ncd dir2 && echo ${PW}\n`,
    lower: `export api_token:\ncd dir2 && echo ${PW}\n`,
    trace: `[compacted] Bash(cd dir2 && echo API_TOKEN:) - result of 20 chars removed\n[compacted] Bash(cd dir2 && echo ${PW}) - result of 21 chars removed\n[compacted] Read(file-2.txt) - result of 1002 chars removed`,
  };
  const copies = {
    shared: maskSecrets,
    shell: shellMaskSecrets,
    'series question': (t) => cleanForJevLong(t),
    'series file': (t) => maskResidualLines(archiveMaskedLong(t) ?? ''),
    state: (t) => maskJevState({ note: t }).note,
  };
  for (const [copy, mask] of Object.entries(copies)) {
    it(`${copy}: every run of the line with a letter and a digit is masked, not only the first`, () => {
      for (const [name, text] of Object.entries(texts)) expect(mask(text).includes(PW), name).toBe(false);
    });
  }
  it('the words of the line that hold no digit stay', () => {
    // (The same-line `*KEY=` rule reads across the line break and takes the first word `cd` for a value, as it did before this change.)
    for (const mask of [maskSecrets, shellMaskSecrets]) expect(mask(texts.upper)).toBe('export API_TOKEN:\n*** *** && echo ***\n');
  });
});

describe('review 3.2: a tool input of two lines, as the module sends it (serialized, so a line break is `\\n`)', () => {
  // [name, the tool, its input]. The call of step 20 is scored: its input goes to Jev as JSON.stringify writes it. After the separator of the
  // name line comes text that is no value for the same-line rules (`)`, `|`, spaces after `\r\n`), so they mask that text, and the value
  // on the next line stays: they read the `\n` of a serialized text as whitespace only where a value follows it directly.
  const trace = (name) => `[compacted] Bash(echo ${name}:) - result of 20 chars removed\n[compacted] Bash(${PW}) - result of 21 chars removed\n[compacted] Read(file-2.txt) - result of 1002 chars removed`;
  const calls = {
    traceUpper: ['Bash', { command: trace('API_TOKEN') }],
    traceLower: ['Bash', { command: trace('api_token') }],
    distract: ['Bash', { command: `cd dir2 && echo api_token:\ncd dir2 && echo ${PW}` }],
    pipe: ['Bash', { command: `echo API_TOKEN: | cat\n${PW}` }],
    yamlUpper: ['Write', { file_path: 'a.yaml', content: `API_KEY: |\n  ${PW}\nname: demo\n` }],
    yamlLower: ['Write', { file_path: 'a.yaml', content: `api_key: |\n  ${PW}\nname: demo\n` }],
    crlf: ['Bash', { command: `echo api_token:\r\n  ${PW}\r\n` }],
  };
  // A value that follows the serialized line break directly: hidden by the same-line rules before this change too.
  const direct = {
    upper: ['Bash', { command: `echo API_TOKEN:\n${PW}` }],
    lower: ['Bash', { command: `echo api_token:\n${PW}` }],
    indented: ['Write', { file_path: 'a.yaml', content: `API_KEY:\n  ${PW}\nname: demo\n` }],
    crlf: ['Bash', { command: `echo api_token:\r\n${PW}\r\n` }],
  };
  const check = async (name, [tool, input]) => {
    const { bodies, files } = await runCompact({ 20: `Note of the call ${name}.` }, [tool, input, 'RESULT r1 ok']);
    const sent = bodies.join('\n');
    // The call was sent (its name is in a body); the value under the name was not.
    expect(/api_token|API_TOKEN|api_key|API_KEY/.test(sent)).toBe(true);
    expect(sent.includes(PW)).toBe(false);
    expect(files.join('\n').includes(PW)).toBe(false);
  };
  for (const [name, call] of Object.entries(direct)) it(`a value right after the serialized line break stays hidden (${name})`, () => check(name, call), 20000);
  for (const [name, [tool, input]] of Object.entries(calls)) {
    it(`the value stays out of the request bodies and files (${name})`, () => check(name, [tool, input]), 20000);
  }
});

describe('review 6.1: text that reaches a mask as JSON text, so its line break is written `\\n`', () => {
  // [name, the serialized line break]. A tab is no line break: the same text with a real tab is read the same way by the same-line rules.
  const breaks = { n: '\\n', nn: '\\\\n', rn: '\\r\\n', cr: '\\r', u: '\\u000a', ud: '\\u000d' };
  // [name, the text around the name and the value]: the name ends its line, the value stands on the next one.
  const shapes = {
    distract: (br, v) => `cd dir2 && echo api_token:${br}cd dir2 && echo ${v}`,
    trace: (br, v) => `[compacted] Bash(echo api_token:) - result of 20 chars removed${br}[compacted] Bash(${v}) - result of 21 chars removed`,
    json: (br, v) => `{"command":"cd dir2 && echo api_token:${br}cd dir2 && echo ${v}"}`,
    yaml: (br, v) => `{"content":"API_KEY: |${br}  ${v}${br}name: demo"}`,
  };
  const copies = {
    shared: maskSecrets,
    shell: shellMaskSecrets,
    'series question': (t) => cleanForJevLong(t),
    'series file': (t) => maskResidualLines(archiveMaskedLong(t) ?? ''),
    state: (t) => maskJevState({ note: t }).note,
  };
  for (const [copy, mask] of Object.entries(copies)) {
    it(`${copy}: the value under a serialized line break stays hidden`, () => {
      const visible = [];
      for (const [breakName, br] of Object.entries(breaks)) for (const [shape, build] of Object.entries(shapes)) if (mask(build(br, PW)).includes(PW)) visible.push(`${shape}-${breakName}`);
      expect(visible).toEqual([]);
    });
  }
  // The module: a tool result and the words of the owner that hold JSON text.
  const serialized = {
    distract: j('{"command":"cd dir2 && echo api_token:', '\\n', 'cd dir2 && echo ', PW, '"'),
    trace: j('{"command":"[compacted] Bash(echo api_token:) - result of 20 chars removed', '\\n', '[compacted] Bash(', PW, ') - result of 21 chars removed"}'),
  };
  for (const [name, text] of Object.entries(serialized)) {
    it(`the value in a tool result that holds JSON text stays out of the request bodies (${name})`, async () => {
      const { bodies } = await runCompact({}, ['Bash', { command: 'cat notes-20.txt' }, text]);
      expect(bodies.join('\n').includes('api_token')).toBe(true); // the result was asked for
      expect(bodies.join('\n').includes(PW)).toBe(false);
    }, 20000);
    for (const where of ['first', 'last']) {
      it(`the value in the ${where} message of the owner that holds JSON text stays out of the request bodies (${name})`, async () => {
        const { bodies } = await runCompact({}, undefined, { [where]: text });
        expect(bodies.join('\n').includes('api_token')).toBe(true); // the words of the owner were sent
        expect(bodies.join('\n').includes(PW)).toBe(false);
      }, 20000);
    }
  }
});

describe('review 6.2: a command of two lines, made one line before the mask', () => {
  // The call of steps 19 and 20; every question is answered with 0, so that the calls are cut to trace lines. A trace line is built from the summary of the input,
  // and the summary was made one line before the mask read it: the value on the second line of the command stayed in the trace.
  const calls = {
    pipe: ['Bash', { command: `echo api_token: |${'\n'}${PW}` }],
    pipeUpper: ['Bash', { command: `echo API_TOKEN: |${'\n'}${PW}` }],
    distract: ['Bash', { command: `cd dir2 && echo api_token:${'\n'}cd dir2 && echo ${PW}` }],
    distractUpper: ['Bash', { command: `cd dir2 && echo API_TOKEN:${'\n'}cd dir2 && echo ${PW}` }],
    json: ['mcp__x__run', { cmd: `cd dir2 && echo api_token:${'\n'}cd dir2 && echo ${PW}` }],
  };
  // The trace lines of the rebuilt conversation as the harness returns it (a trace ends with `chars removed`).
  const tracesOf = (rebuilt) => [...rebuilt.matchAll(/\[compacted\][^\n]*?chars removed/g)].map((m) => m[0]);
  for (const [name, call] of Object.entries(calls)) {
    it(`the value stays out of the trace line of the rebuilt conversation (${name})`, async () => {
      const { bodies, files, rebuilt } = await runCompact({}, undefined, { calls: { 19: [...call, 'RESULT a ok'], 20: [...call, 'RESULT b ok'] }, answer: 'drop' });
      const traces = tracesOf(rebuilt);
      expect(traces.filter((t) => /api_token|API_TOKEN/.test(t)).length).toBeGreaterThanOrEqual(2); // both calls were cut to a trace line
      expect(traces.some((t) => t.includes(PW))).toBe(false);
      expect(bodies.join('\n').includes(PW)).toBe(false);
      expect(files.join('\n').includes(PW)).toBe(false);
    }, 20000);
  }
});

describe('review 6.3: the checkpoint file (OMC_JEV_CHECKPOINT=active)', () => {
  // The checkpoint holds the last request of the owner and the last call, each made one line before the mask read it, so the value on the second line of the text stayed.
  const checkpoint = { OMC_JEV_CHECKPOINT: 'active' };
  const trace = (name, value) => `[compacted] Bash(echo ${name}:) - result of 20 chars removed${'\n'}[compacted] Bash(${value}) - result of 21 chars removed${'\n'}[compacted] Read(file-2.txt) - result of 1002 chars removed`;
  const requests = {
    lower: trace('api_token', PW),
    distract: `cd dir2 && echo API_TOKEN:${'\n'}cd dir2 && echo ${PW}`,
    lowerDistract: `cd dir2 && echo api_token:${'\n'}cd dir2 && echo ${PW}`,
    pipe: `echo api_token: |${'\n'}${PW}`,
  };
  const commands = {
    pipe: `echo api_token: |${'\n'}${PW}`,
    pipeUpper: `echo API_TOKEN: |${'\n'}${PW}`,
    distract: `cd dir2 && echo api_token:${'\n'}cd dir2 && echo ${PW}`,
    distractUpper: `cd dir2 && echo API_TOKEN:${'\n'}cd dir2 && echo ${PW}`,
  };
  const check = async (opts) => {
    const { files } = await runCompact({}, undefined, { ...opts, env: checkpoint });
    const written = files.filter((f) => f.includes('"trigger": "jev"'));
    expect(written.length).toBe(1); // the checkpoint was written
    expect(written[0].includes(PW)).toBe(false);
    expect(files.join('\n').includes(PW)).toBe(false);
  };
  for (const [name, text] of Object.entries(requests)) it(`the value stays out of the last request of the owner (${name})`, () => check({ last: text }), 20000);
  for (const [name, command] of Object.entries(commands)) {
    it(`the value stays out of the last call (${name})`, () => check({ calls: { 40: ['Bash', { command }, 'RESULT b ok'] } }), 20000);
  }
});

describe('review 6.4: a value without a digit or without an ASCII letter', () => {
  // The value on the line after the name: letters only, digits only, three characters, digits and hyphens, letters and a dot, letters that are not ASCII.
  const values = { letters: j('qwrtz', 'plmkobjd'), digits: j('8264', '15379'), short3: j('a', '7x'), dash: j('4826', '-', '1537'), dot: j('alph', 'a.beta'), nonascii: j('żół', 'ćęł') };
  const shapes = {
    yaml: (v) => `API_KEY: |${'\n'}  ${v}${'\n'}name: demo`,
    trace: (v) => `[compacted] Bash(echo api_token:) - result of 20 chars removed${'\n'}[compacted] Bash(${v}) - result of 21 chars removed`,
    distract: (v) => `cd dir2 && echo API_TOKEN:${'\n'}cd dir2 && echo ${v}`,
    pipe: (v) => `echo api_token: |${'\n'}${v}`,
  };
  const copies = {
    shared: maskSecrets,
    shell: shellMaskSecrets,
    'series question': (t) => cleanForJevLong(t),
    'series file': (t) => maskResidualLines(archiveMaskedLong(t) ?? ''),
    state: (t) => maskJevState({ note: t }).note,
  };
  for (const [copy, mask] of Object.entries(copies)) {
    it(`${copy}: the value stays hidden whatever characters it holds`, () => {
      const visible = [];
      for (const [vn, v] of Object.entries(values)) for (const [sn, build] of Object.entries(shapes)) if (mask(build(v)).includes(v)) visible.push(`${sn}-${vn}`);
      expect(visible).toEqual([]);
    });
  }
  it('the rule of the shared mask on its own result: the first run and the last run of the line go, the runs between them need a letter and a digit', () => {
    // (The copies are compared with the shared mask elsewhere; this pins the shared mask itself, so that the same change in every copy turns a test red.)
    expect(maskSecrets('export API_TOKEN=\n  hunter')).toBe('export API_TOKEN=\n  ***');
    expect(maskSecrets('cd dir2 && echo api_token:\ncd dir2 && echo hunter')).toBe('cd dir2 && echo api_token:\n*** *** && echo ***');
    // A trace line: the last run (`removed`) goes too, as splitValueLineMasked of scripts/lib/jev-mask.mjs (v5.25.0) masks the first and the last run of the line.
    // The port also masks the command in the parentheses (`hunter`), which upstream leaves visible.
    expect(maskSecrets('[compacted] Bash(echo api_token:) - result of 20 chars removed\n[compacted] Bash(hunter) - result of 21 chars removed')).toBe('[compacted] Bash(echo api_token:*** - result of 20 chars removed\n*** Bash(***) - result of 21 chars ***');
    // A closing bracket or a comma behind a quote is no run of the value.
    expect(maskSecrets('{"hasło":\\n"hunter"}')).toBe('{"hasło":\\n"***"}');
    expect(maskSecrets('tokenizer: |\nprint(logging.INFO2, msg)')).toBe('tokenizer: |\n***(*** ***)');
    // A run between them stays when it has no digit (`again`) or no letter (`1234`).
    expect(maskSecrets('cd dir2 && echo api_token:\necho hunter 1234 again | cat')).toBe('cd dir2 && echo api_token:\n*** hunter 1234 again | ***');
  });
});

describe('review 6.5: the task list mask and a value split over two lines', () => {
  // maskListText had no split rule: the shapes of review 3.1 and 3.3 kept the value on the line after the name.
  const trace = (name) => `[compacted] Bash(echo ${name}:) - result of 20 chars removed${'\n'}[compacted] Bash(${PW}) - result of 21 chars removed${'\n'}[compacted] Read(file-2.txt) - result of 1002 chars removed`;
  const spellings = ['API_TOKEN', 'api_token', 'Api_Token', 'api.token', 'HASŁO', 'hasło', 'klucz', 'passwort', 'kennwort'];
  it('the value on the line after the name stays hidden in the task list', () => {
    const visible = [];
    for (const name of spellings) {
      if (maskListText(trace(name)).includes(PW)) visible.push(`trace ${name}`);
      if (maskListText(`export ${name}=${'\n'}  ${PW}`).includes(PW)) visible.push(`export ${name}`);
    }
    if (maskListText(`cd dir2 && echo api_token:${'\n'}cd dir2 && echo ${PW}`).includes(PW)) visible.push('distract');
    expect(visible).toEqual([]);
  });
  it('the rule of the task list mask on its own result: the line after the name loses its first and last run and the runs with a letter and a digit', () => {
    // The first and the last run of a trace line go, as splitValueLineMasked of scripts/lib/jev-mask.mjs (v5.25.0) masks them.
    expect(maskListText(trace('api_token')).split('\n')[1]).toBe('*** Bash(***) - result of 21 chars ***');
    expect(maskListText(`cd dir2 && echo api_token:${'\n'}cd dir2 && echo ${PW}`)).toBe(`cd dir2 && echo api_token:${'\n'}*** *** && echo ***`);
    expect(maskListText(`export api_token=${'\n'}  ${PW}`)).toBe(`export api_token=${'\n'}  ***`);
    for (const text of ['build_gsk_config_compatible.py', 'add the login2 step', 'read notes-3.md and report2']) expect(maskListText(text)).toBe(text);
  });
});

describe('review 6.6: the series masks and the names kennwort, contraseña, passwort', () => {
  // The module of a series keeps a copy of the rules, and its four lists of names read hasło, klucz and sekret only.
  const names = ['Kennwort', 'kennwort', 'KENNWORT', 'contraseña', 'CONTRASEÑA', 'contrasena', 'Passwort'];
  const trace = (name) => `[compacted] Bash(echo ${name}:) - result of 20 chars removed${'\n'}[compacted] Bash(${PW}) - result of 21 chars removed`;
  const series = { 'series question': (t) => cleanForJevLong(t), 'series file': (t) => maskResidualLines(archiveMaskedLong(t) ?? '') };
  for (const [copy, mask] of Object.entries(series)) {
    it(`${copy}: the value under these names stays hidden, on the name line and on the next one`, () => {
      const visible = [];
      for (const name of names) {
        if (mask(`${name}: ${PW}`).includes(PW)) visible.push(`pair ${name}`);
        if (mask(trace(name)).includes(PW)) visible.push(`trace ${name}`);
      }
      expect(visible).toEqual([]);
    });
  }
});

describe('review 6.7: the other token prefixes behind an underscore', () => {
  // Behind `_` a gsk_ or xai- key of 12 characters was hidden; a key of 12 characters behind another prefix of the rules stayed readable.
  const body = j('Zy9Xw8Vu7', 'Ts6');
  const prefixes = [j('s', 'k-'), j('sk-a', 'nt-'), j('gh', 'p_'), j('github_p', 'at_'), j('glp', 'at-'), j('xox', 'b-'), j('sk_li', 've_'), j('rk_te', 'st_'), j('h', 'f_'), j('np', 'm_')];
  const masks = {
    shared: maskSecrets,
    shell: shellMaskSecrets,
    list: maskListText,
    'series question': (t) => cleanForJevLong(t),
    'series file': (t) => maskResidualLines(archiveMaskedLong(t) ?? ''),
    state: (t) => maskJevState({ note: t }).note,
  };
  for (const [copy, mask] of Object.entries(masks)) {
    it(`${copy}: a key of 12 characters behind another prefix stays hidden behind an underscore`, () => {
      const visible = [];
      for (const prefix of prefixes) for (const lead of ['lib_', 'MY_', 'x_']) if (mask(`${lead}${prefix}${body} end`).includes(body)) visible.push(`${lead}${prefix}`);
      expect(visible).toEqual([]);
    });
  }
  // omc-lokalne: `my_sk-<12 or more characters>` is read as a key by the upstream sk- rule behind `_` (split-values test: env_sk-<12> is masked),
  // so the ordinary name here is short (5.8.9 had `my_sk-antropic-agent-notes.md`, which that rule now masks).
  it('an ordinary name that is no such key shape stays as it was', () => {
    for (const mask of [maskSecrets, shellMaskSecrets, maskListText, masks['series question'], masks.state]) {
      for (const text of ['run_tasks_gsk.sh and xai_client-v2.ts', 'task_sklearn_feature_importance.py', 'my_sk-notes.md', 'docs_github_workflow_steps.md', 'lib_hf_peft_utils_v2.py', 'pip_sklearn_export_v2.py']) {
        expect({ text, out: mask(text) }).toEqual({ text, out: text });
      }
    }
  });
});

describe('review 6.9: blank lines, other line breaks, a value cut by a separator', () => {
  // [name, the text, the parts of the value that must not stay visible]
  const qx = j('qx', '7b');
  const zm = j('zm9', 'kd2');
  const trace = (command) => `[compacted] Bash(echo api_token:) - result of 20 chars removed${'\n'}[compacted] Bash(${command}) - result of 21 chars removed`;
  const texts = [
    ['two blank lines', `API_KEY: |${'\n'}${'\n'}${'\n'}  ${PW}`, [PW]],
    ['two blank lines, a trace', `[compacted] Bash(echo api_token:) - result of 20 chars removed${'\n'}${'\n'}${'\n'}[compacted] Bash(${PW}) - result of 21 chars removed`, [PW]],
    ['U+2028 as the line break', `cd dir2 && echo api_token:\u2028cd dir2 && echo ${PW}`, [PW]],
    ['U+2029 as the line break', `cd dir2 && echo api_token:\u2029cd dir2 && echo ${PW}`, [PW]],
    ['U+0085 as the line break', `cd dir2 && echo api_token:\u0085cd dir2 && echo ${PW}`, [PW]],
    ['U+2028 in JSON text', j('{"command":"cd dir2 && echo api_token:', '\\u2028', 'cd dir2 && echo ', PW, '"}'), [PW]],
    ['cut by a parenthesis', `export API_TOKEN=${'\n'}  ${qx}(${zm}`, [qx, zm]],
    ['cut by a comma', `export API_TOKEN=${'\n'}  ${qx},${zm}`, [qx, zm]],
    // omc-lokalne: the value cut by `: ` (as in 5.8.9). The shared copy skips a `name: value` line in its split rule (upstream split-values pins the
    // `Content-Type:` header kept), and its other rules still hide the value; the series and the task list copies read the line as its value.
    ['cut by a colon', `export API_TOKEN=${'\n'}  ${qx}: ${zm}`, [qx, zm]],
    ['cut by an ampersand', `export API_TOKEN=${'\n'}  ${qx}&${zm}`, [qx, zm]],
    ['cut by an ampersand, no digit in the second part', `export API_TOKEN=${'\n'}  ${qx}&zmkd`, [qx, 'zmkd']],
    ['cut by a parenthesis, in a trace line', trace(`${qx}(${zm}`), [qx, zm]],
    ['cut by a comma, in a trace line', trace(`${qx},${zm}`), [qx, zm]],
  ];
  const copies = {
    shared: maskSecrets,
    shell: shellMaskSecrets,
    'series question': (t) => cleanForJevLong(t),
    'series file': (t) => maskResidualLines(archiveMaskedLong(t) ?? ''),
    state: (t) => maskJevState({ note: t }).note,
    list: maskListText,
  };
  for (const [copy, mask] of Object.entries(copies)) {
    it(`${copy}: the value stays hidden`, () => {
      const visible = [];
      for (const [name, text, parts] of texts) if (parts.some((part) => mask(text).includes(part))) visible.push(name);
      expect(visible).toEqual([]);
    });
  }
});

describe('review 6.10: the state mask and a header name with text after the separator', () => {
  // The rule of the headers masks the rest of the line after `x-api-key:` (here `) - result of ...`), so the line looked like a field with a value and the
  // split rule, which ran after it, did not read the value on the next line. The split rule reads the text first now.
  const trace = (name) => `[compacted] Bash(echo ${name}:) - result of 20 chars removed${'\n'}[compacted] Bash(${PW}) - result of 21 chars removed`;
  it('the value on the line after a header name stays hidden in the state mask', () => {
    const state = [];
    for (const name of ['x-api-key', 'X-Api-Key', 'X-API-KEY', 'private-key', 'x-auth-token']) state.push({ name, visible: maskJevState({ note: trace(name) }).note.includes(PW) });
    expect(state).toEqual(['x-api-key', 'X-Api-Key', 'X-API-KEY', 'private-key', 'x-auth-token'].map((name) => ({ name, visible: false })));
  });
  it('a header with its value on the same line is masked as before', () => {
    expect(maskJevState({ note: 'x-api-key: hunter2zz' }).note).toBe('x-api-key: ***');
    expect(maskJevState({ note: 'Cookie: a=b; Path=/' }).note).toBe('Cookie: ***');
  });
});

describe('review 6.12: the order of the two steps on the input of a call', () => {
  // A line that names a private path and ends in a name with its separator, the value on the next line. With the lines omitted first the line of the name was
  // gone before the mask read the text, and the value stayed. (The mutation that swaps the two steps survived the tests of the base: review 7.2.)
  const privatePaths = ['/home/u/.secrets'];
  const command = `cat /home/u/.secrets/api_token:${'\n'}${PW}`;
  it('the value is masked while the line of its name is still there, then the line is omitted', () => {
    const { sentInputJson } = compaction; // not exported on the base of the range
    const out = JSON.parse(sentInputJson({ command }, privatePaths));
    expect(out.command.includes(PW)).toBe(false);
    expect(out.command).toContain('[line omitted: secret path]');
    expect(JSON.parse(sentInputJson({ command }, [])).command.includes(PW)).toBe(false);
  });
});

describe('review 7.2 and 7.3: what the mutations of this range found', () => {
  // Each copy on its own result, so that the same change in every copy turns a test red (a comparison of the copies alone does not).
  const copies = { shared: maskSecrets, shell: shellMaskSecrets, 'series question': (t) => cleanForJevLong(t), list: maskListText };
  it('a run between the first and the last needs four characters too: three of a letter and a digit stay', () => {
    const text = `cd dir2 && echo api_token:${'\n'}echo ab1 cd2 ef3 | cat`;
    const out = `cd dir2 && echo api_token:${'\n'}*** ab1 cd2 ef3 | ***`;
    for (const [copy, mask] of Object.entries(copies)) expect({ copy, out: mask(text) }).toEqual({ copy, out });
  });
  it('the value on the line after the name goes, whatever it holds: one line, a command, two blank lines', () => {
    const texts = [
      [`export api_token=${'\n'}  hunter`, `export api_token=${'\n'}  ***`],
      [`cd dir2 && echo api_token:${'\n'}cd dir2 && echo hunter`, `cd dir2 && echo api_token:${'\n'}*** *** && echo ***`],
      [`API_KEY: |${'\n'}${'\n'}${'\n'}  hunter`, `API_KEY: |${'\n'}${'\n'}${'\n'}  ***`],
    ];
    for (const [copy, mask] of Object.entries(copies)) {
      for (const [text, out] of texts) expect({ copy, text, out: mask(text) }).toEqual({ copy, text, out: copy === 'list' && text.startsWith('API_KEY') ? `API_KEY: ***${'\n'}${'\n'}${'\n'}  ***` : out });
    }
  });
});
