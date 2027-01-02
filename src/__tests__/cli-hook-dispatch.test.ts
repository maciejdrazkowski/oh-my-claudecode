import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Runs the compiled CLI entry (job test builds dist/ with `npx tsc` first).
const CLI = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
// The CLI bundle that `npm run build` writes; CI builds it before the test shards run.
const BUNDLE = fileURLToPath(new URL('../../bridge/cli.cjs', import.meta.url));

function runHook(hookArg: string, extraEnv: Record<string, string | undefined>) {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
  }
  return spawnSync(process.execPath, [CLI, hookArg], {
    input: '{}',
    encoding: 'utf8',
    env: env as NodeJS.ProcessEnv,
    timeout: 20000,
  });
}

describe('--hook=<type> dispatch in the CLI entry', () => {
  it('answers once with the hook output when OMC_CLI_SKIP_PARSE is set', () => {
    const result = runHook('--hook=stop-continuation', { OMC_CLI_SKIP_PARSE: '1', CLAUDECODE: undefined });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['{"continue":true}']);
  });

  it('answers once inside a Claude Code session without OMC_CLI_SKIP_PARSE', () => {
    const result = runHook('--hook=stop-continuation', { CLAUDECODE: '1', OMC_CLI_SKIP_PARSE: undefined });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['{"continue":true}']);
    expect(result.stderr).not.toContain('Nested launches are not supported');
  });

  it('exits 1 with a message when the hook type is empty', () => {
    const result = runHook('--hook=', { OMC_CLI_SKIP_PARSE: '1', CLAUDECODE: undefined });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing hook type');
  });
});

// A Ralph loop whose reviewer verification is pending: the Stop hook answers with the reviewer's prompt.
function writePendingReviewer(project: string, sessionId: string): void {
  const dir = join(project, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, session_id: sessionId, project_path: project, started_at: now, last_checked_at: now, iteration: 1, max_iterations: 100, prompt: 'finish' }));
  writeFileSync(join(dir, 'ralph-verification-state.json'), JSON.stringify({ pending: true, completion_claim: 'done', verification_attempts: 0, max_verification_attempts: 3, requested_at: now, critic_mode: 'architect', request_id: 'req-1', original_task: 'finish' }));
}

describe.runIf(existsSync(BUNDLE))('--hook=persistent-mode in the bundled CLI', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('reads session_id and cwd from standard input and answers with the reviewer prompt', () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-bundle-hook-')));
    dirs.push(dir);
    const home = join(dir, 'home');
    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    const sessionId = 'bundle-hook-reviewer';
    writePendingReviewer(project, sessionId);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(dir, 'claude'), OMC_STATE_DIR: '' };
    delete env.CLAUDECODE;
    delete env.CLAUDE_PID;
    delete env.OMC_TEAM_WORKER;
    delete env.DISABLE_OMC;
    delete env.OMC_SKIP_HOOKS;
    const result = spawnSync(process.execPath, [BUNDLE, '--hook=persistent-mode'], {
      cwd: project,
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: sessionId, cwd: project, stop_hook_active: true }),
      encoding: 'utf8',
      env,
      timeout: 120_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim()) as { continue: boolean; message?: string };
    expect(output.continue).toBe(false);
    expect(output.message?.startsWith('<ralph-verification>')).toBe(true);
  }, 120_000);
});
