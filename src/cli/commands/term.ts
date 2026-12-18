/**
 * `omc term`: named Claude Code sessions driven from the shell.
 *
 * The shell handlers follow the shape of goose's terminal integration
 * (crates/goose-cli/src/commands/term.rs, Apache-2.0): `@omc` and `@o` send text, `--default` answers
 * commands the shell cannot resolve, and the prompt shows a segment written by the last run.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HISTORY_LINES = 20;

/** A bad argument: exit 2. Any other failure exits 1. */
class TermUsageError extends Error {}

/** The fields of `claude -p --output-format json` that omc term reads. */
export interface TermAnswer {
  result: string;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
  total_cost_usd?: number;
}

function termDir(): string {
  return join(getGlobalOmcStateRoot(), 'term');
}

export function resolveSessionName(given: string | undefined): string {
  const name = given ?? process.env.OMC_TERM_SESSION ?? '';
  if (!NAME_PATTERN.test(name)) {
    throw new TermUsageError(
      `session name "${name}" must start with a letter or digit and use only letters, digits, ".", "_" or "-" (at most 64 characters); pass --name or run "omc term init"`,
    );
  }
  return name;
}

function readSessions(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} does not hold a JSON object`);
  }
  return parsed as Record<string, string>;
}

/** The last lines of the shell history, without the zsh extended-history prefix. */
function shellHistory(): string {
  const candidates = [process.env.HISTFILE, join(homedir(), '.zsh_history'), join(homedir(), '.bash_history')];
  const file = candidates.find((candidate): candidate is string => !!candidate && existsSync(candidate));
  if (!file) return '';
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.replace(/^: \d+:\d+;/, '').trim())
    .filter((line) => line.length > 0)
    .slice(-HISTORY_LINES)
    .join('\n');
}

function promptText(text: string, includeHistory: boolean): string {
  if (!includeHistory) return text;
  const history = shellHistory();
  return history ? `${text}\n\nRecent shell commands:\n${history}` : text;
}

function askClaude(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`claude exited with code ${code}`));
    });
  });
}

function parseAnswer(stdout: string): TermAnswer {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as { result?: unknown }).result !== 'string') {
    throw new Error('claude did not answer with a JSON object that has a result');
  }
  return parsed as TermAnswer;
}

/**
 * Sends the text to the named session: the first run for a name starts a session with a new UUID,
 * later runs resume that UUID. The name-to-UUID map is written only after a successful answer.
 */
export async function termRun(options: { name?: string; includeHistory?: boolean }, text: string): Promise<void> {
  const name = resolveSessionName(options.name);
  if (text.trim().length === 0) {
    throw new TermUsageError('give the text to send, for example: omc term run -- "why?"');
  }
  if (options.includeHistory) {
    process.stderr.write('omc term: shell history is sent to the model provider\n');
  }
  const file = join(termDir(), 'sessions.json');
  const sessions = readSessions(file);
  const known = Object.prototype.hasOwnProperty.call(sessions, name) ? sessions[name] : undefined;
  const prompt = promptText(text, options.includeHistory === true);
  const uuid = known ?? randomUUID();
  const args = known
    ? ['-p', prompt, '--resume', uuid, '--output-format', 'json']
    : ['-p', prompt, '--session-id', uuid, '--name', name, '--output-format', 'json'];
  const answer = parseAnswer(await askClaude(args));
  if (!known) {
    sessions[name] = uuid;
    mkdirSync(termDir(), { recursive: true });
    atomicWriteJsonSync(file, sessions);
  }
  process.stdout.write(`${answer.result}\n`);
}

async function runAction(task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`omc term: ${message}\n`);
    process.exitCode = error instanceof TermUsageError ? 2 : 1;
  }
}

export function registerTermCommand(program: Command): void {
  const term = program.command('term').description('Named Claude Code sessions driven from the shell');
  term
    .command('run')
    .description('Send text to a named Claude Code session and print the answer')
    .option('--name <name>', 'session name (default: OMC_TERM_SESSION)')
    .option('--include-history', 'also send the recent shell commands (they go to the model provider)')
    .argument('[text...]', 'text to send')
    .action(async (words: string[], options: { name?: string; includeHistory?: boolean }) => {
      await runAction(() => termRun(options, words.join(' ')));
    });
}
