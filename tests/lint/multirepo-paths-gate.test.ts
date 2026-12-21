/**
 * The multi-repo path gate (scripts/ci/check-multirepo-paths.mjs) on a fixture: a raw .omc join in the browser
 * profiles module is allowed only inside browserDataDir, so any other raw .omc join in that file is reported.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const gate = join(repoRoot, 'scripts', 'ci', 'check-multirepo-paths.mjs');
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

describe('check-multirepo-paths gate on scripts/lib/browser-profiles.mjs', () => {
  it('reports a raw .omc join outside browserDataDir and allows the one inside it', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-gate-'));
    fixtures.push(root);
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'lib', 'browser-profiles.mjs'), [
      "import { join } from 'node:path';",
      'export function browserDataDir(profileName, home) {',
      "  return join(home, '.omc', 'browser', profileName);",
      '}',
      'export function workspaceStateOf(workspace) {',
      "  return join(workspace, '.omc', 'state');",
      '}',
      '',
    ].join('\n'));

    const result = spawnSync(process.execPath, [gate, '--root', root], { encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('1 raw .omc construction');
    expect(result.stderr).toContain("join(workspace, '.omc', 'state')");
    expect(result.stderr).not.toContain("join(home, '.omc', 'browser'");
  });

  it('passes on the repository', () => {
    const result = spawnSync(process.execPath, [gate], { encoding: 'utf8', cwd: repoRoot });
    expect(result.status).toBe(0);
  });
});
