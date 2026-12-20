/* global setTimeout, clearTimeout, performance */
/**
 * Tests for hooks/jev-compaction.mjs, the Claude Code hooks module of the named-only Jev point
 * `compaction`.
 *
 * The module is driven the way the host drives it: register(on) collects the handlers, each test
 * calls them with a fake `$` (in-memory files, a stubbed $.http.fetch transport, a session) and a
 * `next` that stands for the built-in summary. The transport stub is the only fake of the Jev side.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { boundExcerpts, classifyFailure, readConfig, wellFormedBody, DEFAULT_EXCERPT_CHARS, mediumThreshold, omitSecretLines, pairingOk, parseMaxRpm, pointMode, QUESTION_CRITERIA, QUESTION_INSTRUCTIONS, register, retryAfterFromBody, retryAfterMs, sharedFailureClass, tailRedacted, pasteMode, pasteTags, ownerMarkerPatterns, ownerMarked, replyRuns, replyTrace, directReplyRows } from '../../hooks/jev-compaction.mjs';
import { breakerSettings, classifyFailure as sharedClassifyFailure, parseMaxRpm as sharedParseMaxRpm, readBreaker, recordFailure, reserveRequest, retryAfterFromBody as sharedRetryAfterFromBody, thresholdFor } from '../../scripts/lib/jev-breaker.mjs';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { admitRequest } from '../../scripts/lib/jev-breaker.mjs';
import { parseJevEnv, resolveExcerptChars, serializeQuestions } from '../../scripts/jev-resolve.mjs';
import { boundExcerpts as tsBoundExcerpts, excerptCharsFor, parseJevConfig } from '../hooks/jev/config.ts';
import { JUDGMENT_POINTS } from '../hooks/jev/points.ts';

const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
const STATE = '/home/u/.omc/state/jev';
const SPOOL = `${STATE}/compaction-spool`;

const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u' };

/** Score answers: 3 for results whose text holds NEEDED, 2 for MAYBE, 0 for the rest. */
function scoreByMarker(body) {
  const answers = {};
  for (const name of Object.keys(body.questions)) {
    const text = body.state.results[name].result;
    answers[name] = { type: 'score', score: /NEEDED/.test(text) ? 3 : /MAYBE/.test(text) ? 2 : 0, confidence: 0.9 };
  }
  return { answers };
}

function okResponse(json) {
  return { ok: true, status: 200, headers: {}, text: JSON.stringify(json) };
}

function fakeDollar({ env = ACTIVE_ENV, settingsEnv, respond = (body) => okResponse(scoreByMarker(body)), clockAfter, usage, messages = [], compactResult, writeThrows = false, diskPrefix, flakyBreakerRead = false, stallBreakerRead = false, stallRpmRead = false, rpmReadGate, rpmReadGates = {}, fsDelayMs = 0, brokenBreakerRead = false, breakerWriteDelayMs = 0, lockReadDelayMs = 0, sessionId = 'sess-1', stallModuleRead = false } = {}) {
  const files = new Map();
  const mtimes = new Map();
  let flaked = false;
  let gated = false;
  let rpmReads = 0;
  const calls = { fetch: [], write: 0, toast: [], log: 0, compact: 0, usage: 0, messages: 0, settings: 0 };
  const $ = {
    env: { get: async (name) => env[name] },
    settings: { read: async ({ key }) => { calls.settings++; return key === 'env' ? settingsEnv : undefined; } },
    fs: {
      read: async (p) => {
        if (fsDelayMs) await new Promise((resolve) => setTimeout(resolve, fsDelayMs));
        if (stallModuleRead && p.endsWith('/hooks/jev-compaction.mjs')) return new Promise(() => {});
        if (lockReadDelayMs && p.endsWith('/breaker.json.lock')) await new Promise((resolve) => setTimeout(resolve, lockReadDelayMs));
        if (flakyBreakerRead && !flaked && p.endsWith('/breaker.json')) { flaked = true; throw new Error('EPERM'); }
        if (brokenBreakerRead && p.endsWith('/breaker.json')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        if (stallBreakerRead && p.endsWith('/breaker.json')) return new Promise(() => {});
        if (stallRpmRead && /\/rpm-\d+$/.test(p)) return new Promise(() => {});
        if (rpmReadGate && !gated && /\/rpm-\d+$/.test(p)) { gated = true; await rpmReadGate; }
        if (/\/rpm-\d+$/.test(p)) { rpmReads += 1; if (rpmReadGates[rpmReads]) await rpmReadGates[rpmReads]; }
        if (diskPrefix && p.startsWith(diskPrefix)) return readFileSync(p, 'utf8'); if (!files.has(p)) throw new Error('ENOENT'); return files.get(p);
      },
      exists: async (p) => (diskPrefix && p.startsWith(diskPrefix) ? existsSync(p) : files.has(p)),
      stat: async (p) => {
        if (diskPrefix && p.startsWith(diskPrefix)) { const st = statSync(p); return { kind: st.isDirectory() ? 'dir' : 'file', size: st.size, mtimeMs: st.mtimeMs, isLink: false }; }
        if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return { kind: 'file', size: files.get(p).length, mtimeMs: mtimes.get(p), isLink: false };
      },
      write: async (p, text) => {
        if (fsDelayMs) await new Promise((resolve) => setTimeout(resolve, fsDelayMs));
        if (breakerWriteDelayMs && p.endsWith('/breaker.json')) await new Promise((resolve) => setTimeout(resolve, breakerWriteDelayMs));
        if (diskPrefix && p.startsWith(diskPrefix)) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); return; }
        calls.write++; if (writeThrows) throw new Error('EACCES'); files.set(p, text); mtimes.set(p, Date.now());
      },
      list: async () => [],
    },
    http: {
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.fetch.push({ url, init, body });
        return respond(body, calls.fetch.length);
      },
    },
    clock: {
      after: (ms, fn) => { const t = setTimeout(fn, clockAfter !== undefined && ms >= 5000 ? clockAfter : ms); return { cancel: () => clearTimeout(t) }; },
      sleep: async () => { throw new Error('the module must not use $.clock.sleep'); },
    },
    session: {
      id: async () => sessionId,
      usage: async (opts) => { calls.usage++; return usage ? usage(opts) : { context: { tokens: 1000, window: 200000 } }; },
      messages: async () => { calls.messages++; return messages; },
      compact: async () => { calls.compact++; if (compactResult instanceof Error) throw compactResult; return compactResult ?? {}; },
    },
    ui: { log: () => { calls.log++; }, toast: (text) => { calls.toast.push(text); } },
  };
  const records = () => [...files.entries()].filter(([p]) => p.startsWith(`${SPOOL}/`)).map(([, t]) => JSON.parse(t));
  return { $, calls, files, records };
}

function load() {
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  return handlers;
}

const SUMMARY = { messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] };
function summaryNext() {
  const seen = [];
  const next = async (e) => { seen.push(e); return SUMMARY; };
  next.seen = seen;
  return next;
}

/** A conversation: a first user message, `n` call/result pairs, then a request and an answer. */
function conversation(n, { chars = 2000, needed = [], maybe = [], tool = () => 'Bash', input = (i) => ({ command: `cat notes-${i}.txt` }), result, last = 'Good, now sum up the NEEDED results.' } = {}) {
  const m = [{ role: 'user', text: 'Task: review the notes and count the lines.', toolUses: [] }];
  for (let i = 1; i <= n; i++) {
    m.push({ role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: tool(i), input: input(i) }] });
    const text = result ? result(i) : `RESULT-${i} ${needed.includes(i) ? 'NEEDED ' : maybe.includes(i) ? 'MAYBE ' : ''}${'x'.repeat(chars)}`;
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text, isError: false }] });
  }
  m.push({ role: 'user', text: last, toolUses: [] });
  m.push({ role: 'assistant', text: 'Summary: done.', toolUses: [] });
  return m.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
}

const chars = (messages) => messages.reduce((s, m) => s + (m.text || '').length
  + (m.toolUses || []).reduce((a, u) => a + u.tool.length + JSON.stringify(u.input ?? {}).length, 0)
  + (m.toolResults || []).reduce((a, r) => a + (r.text || '').length, 0), 0);
const resultOf = (messages, id) => messages.flatMap((m) => m.toolResults || []).find((r) => r.tool_use_id === id);
const sentResults = (calls) => calls.fetch.flatMap((c) => Object.values(c.body.state.results));

async function compactOnce(messages, options = {}, event = {}) {
  const handlers = options.handlers ?? load();
  const fake = fakeDollar(options);
  const next = summaryNext();
  const e = Object.freeze({ trigger: 'auto', messages, ...event });
  const out = await handlers['session.compact'](fake.$, e, next);
  return { out, next, e, handlers, ...fake };
}


const bytesOf = (body) => new TextEncoder().encode(JSON.stringify(body)).length;
const ENV = (extra) => ({ ...ACTIVE_ENV, ...extra });

describe('omc-lokalne D3: TAIL_BY_LOOP', () => {
  it('off: the last rows are not candidates; active: the open loop alone is the tail', async () => {
    const messages = conversation(30);
    const off = await compactOnce(messages, { env: ENV({}) });
    const on = await compactOnce(messages, { env: ENV({ OMC_JEV_COMPACT_TAIL_BY_LOOP: 'active' }) });
    const askedOff = Object.keys(off.calls.fetch[0].body.state.results).length;
    const askedOn = Object.keys(on.calls.fetch[0].body.state.results).length;
    expect(askedOn).toBeGreaterThan(askedOff);
    expect(askedOn).toBe(30);
  });
});

describe('omc-lokalne D3: FULL_INPUT', () => {
  it('off: results are cut to head and tail; active: longer text goes, the body stays within the window', async () => {
    const messages = conversation(10, { chars: 20000 });
    const off = await compactOnce(messages, { env: ENV({}) });
    const on = await compactOnce(messages, { env: ENV({ OMC_JEV_COMPACT_FULL_INPUT: 'active' }) });
    const lenOff = Math.max(...Object.values(off.calls.fetch[0].body.state.results).map((r) => r.result.length));
    const lenOn = Math.max(...Object.values(on.calls.fetch[0].body.state.results).map((r) => r.result.length));
    expect(lenOff).toBeLessThan(1700);
    expect(lenOn).toBeGreaterThan(lenOff);
    for (const c of on.calls.fetch) expect(bytesOf(c.body)).toBeLessThanOrEqual(40000);
  });
  it('a full batch of 40 big results still fits the window', async () => {
    const messages = conversation(45, { chars: 30000 });
    const on = await compactOnce(messages, { env: ENV({ OMC_JEV_COMPACT_FULL_INPUT: 'active' }) });
    expect(on.calls.fetch.length).toBeGreaterThan(0);
    for (const c of on.calls.fetch) expect(bytesOf(c.body)).toBeLessThanOrEqual(40000);
  });
  it('the owner words are not cut to 4000 characters with the switch on', async () => {
    const messages = conversation(10, { chars: 3000 });
    messages[0] = Object.freeze({ ...messages[0], text: 'First owner message. ' + 'a'.repeat(5000) });
    const on = await compactOnce(messages, { env: ENV({ OMC_JEV_COMPACT_FULL_INPUT: 'active' }) });
    const task = on.calls.fetch[0].body.state.task;
    expect(task.join('').length).toBeGreaterThan(4000);
  });
});

describe('omc-lokalne D3: checkpoint', () => {
  it('writes a checkpoint-jev file with the current work, masked, only with OMC_JEV_CHECKPOINT=active', async () => {
    const messages = conversation(30);
    const withSecret = [...messages];
    withSecret[withSecret.length - 2] = Object.freeze({ ...withSecret[withSecret.length - 2], text: 'Please edit /repo/a.ts, password: hunter2secret' });
    const off = await compactOnce(withSecret, { env: ENV({}) });
    expect([...off.files.keys()].some((p) => p.includes('checkpoint-jev-'))).toBe(false);
    const on = await compactOnce(withSecret, { env: ENV({ OMC_JEV_CHECKPOINT: 'active' }) });
    const path = [...on.files.keys()].find((p) => p.includes('checkpoint-jev-'));
    expect(path).toBeTruthy();
    expect(path.startsWith(`${STATE}/checkpoint-jev-`)).toBe(true);
    const cp = JSON.parse(on.files.get(path));
    expect(cp.trigger).toBe('jev');
    expect(cp.current_work.last_user_message).toContain('Please edit');
    expect(JSON.stringify(cp)).not.toContain('hunter2secret');
  });
});

describe('omc-lokalne D3: checkpoint recent files', () => {
  it('keeps the five most recent distinct files of the file tools, newest first', async () => {
    const messages = conversation(8, { tool: () => 'Read', input: (i) => ({ file_path: `/repo/file-${i}.ts` }) });
    const on = await compactOnce(messages, { env: ENV({ OMC_JEV_CHECKPOINT: 'active' }) });
    const path = [...on.files.keys()].find((p) => p.includes('checkpoint-jev-'));
    const cp = JSON.parse(on.files.get(path));
    expect(cp.current_work.recent_files).toEqual([8, 7, 6, 5, 4].map((i) => `/repo/file-${i}.ts`));
  });
});

describe('omc-lokalne D3: JEV_USAGE', () => {
  it('records usage and model of every scoring request only with the switch on (the other requests: the JEV_USAGE tests of the stages file)', async () => {
    const respond = (body) => okResponse({ ...scoreByMarker(body), usage: { input_tokens: 11, output_tokens: 3 }, model: 'jev-x' });
    const messages = conversation(30);
    const off = await compactOnce(messages, { env: ENV({}), respond });
    expect(off.records()[0].jev_usage).toBeUndefined();
    const on = await compactOnce(messages, { env: ENV({ OMC_JEV_COMPACT_JEV_USAGE: '1' }), respond });
    const rec = on.records().find((r) => r.event === 'compact');
    expect(rec.jev_usage[0]).toEqual({ model: 'jev-x', input_tokens: 11, output_tokens: 3, cost_usd: null });
    expect(rec.cost_basis).toBe('unknown');
  });
});
