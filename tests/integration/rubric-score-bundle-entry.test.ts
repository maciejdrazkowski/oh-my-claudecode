// Build mode only: `npm run build` writes bridge/cli.cjs. The bundled CLI imports refine.ts, which imports scripts/rubric-score.mjs at load.
// When the bundle is the entry script, the rubric module's entry guard must stay false: otherwise the rubric CLI runs on the omc arguments.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const bundle = join(root, 'bridge', 'cli.cjs');

describe.runIf(existsSync(bundle))('bundled CLI does not run the rubric CLI', () => {
  it('prints nothing from rubric-score when the bundle is the entry script', () => {
    const result = spawnSync(process.execPath, [bundle, '--help'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('rubric-score');
    expect(result.stdout).not.toContain('rubric-score');
  });
});

// The bundle's phone gate reads standard input when the bundle loads. Unless it stays silent there, `--text-stdin` finds the input empty.
describe.runIf(existsSync(bundle))('bundled CLI reads the text of team api from standard input', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('passes the text on standard input to send-message, with no empty-input error', () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-bundle-team-text-')));
    dirs.push(dir);
    const env = {
      ...process.env,
      HOME: join(dir, 'home'),
      USERPROFILE: join(dir, 'home'),
      CLAUDE_CONFIG_DIR: join(dir, 'claude'),
      OMC_STATE_DIR: '',
    };
    delete env.OMC_TEAM_WORKER;
    delete env.OMX_TEAM_WORKER;
    const result = spawnSync(
      process.execPath,
      [
        bundle,
        'team',
        'api',
        'send-message',
        '--input',
        JSON.stringify({ team_name: 'demo', from_worker: 'worker-1', to_worker: 'leader-fixed' }),
        '--text-stdin',
        'body',
        '--json',
      ],
      { cwd: dir, encoding: 'utf8', input: 'hello\n', env, timeout: 120_000 },
    );
    expect(result.error).toBeUndefined();
    expect(`${result.stdout}${result.stderr}`).not.toContain('standard input is empty');
    expect(result.stdout).toContain('"operation":"send-message"');
  }, 120_000);
});
