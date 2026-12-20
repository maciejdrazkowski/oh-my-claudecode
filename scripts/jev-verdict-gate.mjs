#!/usr/bin/env node
// omc-lokalne: SubagentStop verdict gate. Behind a switch that is off by default: only OMC_JEV_VERDICT_GATE=1 enables it; any other value
// or no value leaves the hook inert (exit code 0, empty output).
//
// When enabled, for agents whose type is in OMC_JEV_VERDICT_GATE_TYPES (comma separated; default: "recenzent", the only
// agent type whose definition ends the final report with a WERDYKT field; code-reviewer, verifier and critic would be blocked on every
// stop, add them only after the share of unambiguous verdicts is measured; the namespace prefix is ignored) the hook reads the agent's last message and looks for the verdict field
// anywhere in it. An unambiguous verdict is exactly one non-empty WERDYKT field. Recognised forms (field name uppercase, lines inside
// code fences are ignored):
//   WERDYKT: text          plain
//   **WERDYKT:** text      bold (also **WERDYKT**: text and **WERDYKT: text**), optionally behind a list bullet or a quote mark
//   ## WERDYKT             a heading (1-6 #, optional trailing colon) whose text is the next non-empty line
// No field, an empty field, or several fields with different (or some empty) text is "no verdict": the stop is blocked ONCE with a short
// request for the field. The second stop of the same turn (stop_hook_active) passes. Every evaluation of a listed type appends a row to
// <OMC_JEV_LOG_DIR or ~/.omc/state/jev>/verdict-gate.jsonl. Any read or write error fails open: the stop is never held by this hook's
// own faults. The verdict text itself is never logged, only its state.
import { appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdin } from './lib/stdin.mjs';

const DEFAULT_TYPES = ['recenzent'];
const PASS = JSON.stringify({ continue: true, suppressOutput: true });
const BLOCK_REASON = 'Your final report has no unambiguous verdict. Reply once more with the same report and exactly one non-empty verdict field, a line starting with "WERDYKT:" (a bold **WERDYKT:** or a "## WERDYKT" heading with the text on the next line also count).';

const bareType = (t) => String(t).trim().split(':').pop().toLowerCase();

export function gatedTypes(env = process.env) {
  const raw = env.OMC_JEV_VERDICT_GATE_TYPES;
  return (raw === undefined ? DEFAULT_TYPES : raw.split(',')).map(bareType).filter(Boolean);
}

const clean = (s) => s.replace(/\*+/g, ' ').replace(/\s+/g, ' ').trim();
const FIELD = /^\s*(?:[-*>]\s+)?\**WERDYKT\**\s*:\s*(.*)$/;
const HEADING = /^\s*#{1,6}\s*WERDYKT\s*:?\s*$/;

/** Collects the WERDYKT field values of a message (normalised text, '' for an empty field). */
export function findVerdictFields(message) {
  const lines = String(message).split(/\r?\n/);
  const fields = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { fenced = !fenced; continue; }
    if (fenced) continue;
    const inline = FIELD.exec(lines[i]);
    if (inline) { fields.push(clean(inline[1])); continue; }
    if (HEADING.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const next = j < lines.length && !/^\s*#/.test(lines[j]) ? clean(lines[j]) : '';
      fields.push(next);
    }
  }
  return fields;
}

/** { ok, reason }: ok when there is at least one field, none is empty and all carry the same text. */
export function judgeVerdict(message) {
  const fields = findVerdictFields(message);
  if (fields.length === 0) return { ok: false, reason: 'missing', fields: 0 };
  if (fields.some((f) => !f)) return { ok: false, reason: 'empty', fields: fields.length };
  if (new Set(fields.map((f) => f.toLowerCase())).size > 1) return { ok: false, reason: 'conflict', fields: fields.length };
  return { ok: true, reason: 'ok', fields: fields.length };
}

function writeRow(row, env) {
  try {
    const dir = env.OMC_JEV_LOG_DIR || join(homedir(), '.omc', 'state', 'jev');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'verdict-gate.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), point: 'verdict-gate', ...row })}\n`);
  } catch { /* fail-open: a log fault never holds the stop */ }
}

/** Pure decision: returns the hook output string (or '' when inert) and the row to log (or null). */
export function decide(data, env = process.env) {
  if (env.OMC_JEV_VERDICT_GATE !== '1') return { output: '', row: null };
  if (!data || typeof data !== 'object' || typeof data.last_assistant_message !== 'string' || typeof data.agent_type !== 'string') return { output: PASS, row: null };
  if (!gatedTypes(env).includes(bareType(data.agent_type))) return { output: PASS, row: null };
  const verdict = judgeVerdict(data.last_assistant_message);
  const id = { session_id: typeof data.session_id === 'string' ? data.session_id : '', agent_id: typeof data.agent_id === 'string' ? data.agent_id : '', agent_type: data.agent_type };
  if (verdict.ok) return { output: PASS, row: { ...id, event: 'verdict-present', outcome: 'passed', fields: verdict.fields } };
  if (data.stop_hook_active === true) {
    return { output: PASS, row: { ...id, event: 'verdict-absent', outcome: 'released-after-block', reason: verdict.reason, fields: verdict.fields } };
  }
  return { output: JSON.stringify({ decision: 'block', reason: BLOCK_REASON }), row: { ...id, event: 'verdict-absent', outcome: 'blocked', reason: verdict.reason, fields: verdict.fields } };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let output = '';
  try {
    if (process.env.OMC_JEV_VERDICT_GATE === '1') {
      const result = decide(JSON.parse(await readStdin()), process.env);
      output = result.output;
      if (result.row) writeRow(result.row, process.env);
    }
  } catch { output = process.env.OMC_JEV_VERDICT_GATE === '1' ? PASS : ''; }
  if (output) console.log(output);
}
