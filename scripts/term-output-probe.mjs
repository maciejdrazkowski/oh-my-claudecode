#!/usr/bin/env node
/* global process, console */
/**
 * Probe for `omc term`: prints the key names of one `claude -p --output-format json` answer.
 *
 * It needs a logged-in Claude Code session and sends one short prompt. Run it from a shell where
 * Claude Code is logged in, and never with HOME pointed at a temporary directory. It prints key names
 * and model names only, never the answer, the session id or any token. The `omc term` segment reads
 * `usage` and `modelUsage` when they are present and falls back to `total_cost_usd` when they are not.
 */
import { spawn } from 'node:child_process';

const TIMEOUT_MS = 120_000;

function askClaude(argv) {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', argv, { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout }); });
  });
}

const keysOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : null);

const { code, stdout } = await askClaude(['-p', 'hi', '--output-format', 'json']);
let answer;
try {
  answer = JSON.parse(stdout);
} catch {
  answer = null;
}
if (!keysOf(answer)) {
  console.log(`not a JSON object (exit ${code}): the segment uses the total_cost_usd fallback`);
  process.exit(1);
}
const models = keysOf(answer.modelUsage);
console.log(JSON.stringify({
  exit: code,
  topLevelKeys: keysOf(answer),
  usageKeys: keysOf(answer.usage),
  modelNames: models,
  modelUsageKeys: models && models.length > 0 ? keysOf(answer.modelUsage[models[0]]) : null,
}, null, 2));
